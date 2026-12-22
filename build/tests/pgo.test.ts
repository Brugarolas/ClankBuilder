import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, appendFile, stat, rename, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectBuilder, { type ToolchainName } from '../main-builder.ts';
import { detectToolchain } from '../src/toolchains.ts';
import { collectFiles, trainingFiles, findProfdata } from '../src/pgo.ts';
import { runProcess } from '../src/process.ts';
import { parseCli } from '../cli.ts';
import { prepareBinaryPackage } from '../release.ts';

const gcc: ToolchainName = process.platform === 'win32' ? 'mingw' : 'gcc';
const clang: ToolchainName = process.platform === 'win32' ? 'clang-mingw' : 'clang';
function available(name: ToolchainName): boolean {
  try { detectToolchain(name); return true; } catch { return false; }
}

async function fixture(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'clank pgo spaces ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'training', 'nested'), { recursive: true });
  await writeFile(join(root, 'training', 'first.data'), '1');
  await writeFile(join(root, 'training', 'nested', 'second.data'), '2');
  await writeFile(join(root, 'training', 'ignored.txt'), 'not training');
  await writeFile(join(root, 'core.c'), 'int work(int n) { int sum = 0; for (int i = 0; i < n * 100; ++i) sum += i % 7; return sum; }\n');
  await writeFile(join(root, 'main.c'), `#include <stdio.h>
#include <string.h>
#include <stdlib.h>
int work(int n);
int main(int argc, char **argv) {
  if (argc != 3 || strcmp(argv[1], "--input") != 0) return 7;
  FILE *input = fopen(argv[2], "r");
  if (!input) return 8;
  int n = fgetc(input); fclose(input);
  if (n == 'x') return 9;
  if (n == 'q') _Exit(0);
  FILE *log = fopen("training.log", "a");
  if (!log) return 10;
  fprintf(log, "%s\\n", argv[2]); fclose(log);
  printf("%d\\n", work(n - '0'));
  return 0;
}
`);
  return root;
}

function project(root: string, toolchain: ToolchainName): ProjectBuilder {
  // Allows testing an isolated compiler-rt package without changing the installed compiler.
  const runtime = toolchain === clang && process.env.CLANK_TEST_CLANG_RESOURCE_DIR;
  const flags = runtime ? [`-resource-dir=${runtime}`] : [];
  const builder = new ProjectBuilder({ rootDir: root, toolchain, profile: 'release', commonFlags: flags, linkFlags: flags });
  builder.addStaticLibrary('core', { sources: ['core.c'] });
  builder.addExecutable('app', { sources: ['main.c'], dependencies: ['core'] });
  return builder.setPGO(true).setPGOTraining(['training', 'training/first.data'], { extensions: ['.data'], args: ['--input'] });
}

test('PGO input discovery recurses, filters, deduplicates and excludes build outputs', async t => {
  const root = await fixture(t);
  const output = join(root, 'build');
  await mkdir(output);
  await writeFile(join(output, 'generated.data'), '3');
  await mkdir(join(root, '.clank-lock', 'build'), { recursive: true });
  await writeFile(join(root, '.clank-lock', 'build', 'ignored.data'), '4');
  const files = await trainingFiles(root, output, { inputs: ['.', 'training/first.data'], extensions: ['data'] });
  assert.deepEqual(files, [join(root, 'training', 'first.data'), join(root, 'training', 'nested', 'second.data')].sort());
  await assert.rejects(trainingFiles(root, output, { inputs: [] }), /at least one/);
  await assert.rejects(trainingFiles(root, output, { inputs: ['missing'] }), /ENOENT/);
  await assert.rejects(trainingFiles(root, output, { inputs: ['training'], extensions: ['.absent'] }), /No PGO training files/);
});

test('CLI retains manual phases and supports automatic PGO and disabling it', () => {
  for (const [mode, expected] of [['auto', true], ['off', false], ['generate', 'generate'], ['use', 'use']] as const) {
    const options = parseCli([`--pgo=${mode}`]);
    assert.notEqual(options, 'help');
    if (options !== 'help') assert.equal(options.pgo, expected);
  }
  assert.throws(() => parseCli(['--pgo=unknown']), /Invalid PGO mode/);
});

for (const toolchain of [gcc, clang]) {
  test(`${toolchain}: automatic PGO builds, trains every input, merges and recompiles dependencies`, {
    skip: !available(toolchain) && `${toolchain} toolchain is unavailable`,
  }, async t => {
    const root = await fixture(t);
    const builder = project(root, toolchain);
    const result = await builder.build();
    assert.equal(result.compiled, 4);
    assert.equal(result.linked, 4);
    assert.equal(result.pgo?.inputs, 2);
    assert.deepEqual((await readFile(join(root, 'training.log'), 'utf8')).trim().split(/\r?\n/).sort(),
      [join(root, 'training', 'first.data'), join(root, 'training', 'nested', 'second.data')].sort());
    const commands = JSON.parse(await readFile(join(result.buildDir, 'compile_commands.json'), 'utf8')) as { arguments: string[] }[];
    assert.ok(commands.every(command => command.arguments.some(arg => arg.startsWith('-fprofile-use'))));
    const profiles = await collectFiles(toolchain === gcc ? result.buildDir : result.cacheDir!, toolchain === gcc ? '.gcda' : '.profdata');
    assert.equal(profiles.length, toolchain === gcc ? 2 : 1);
    assert.deepEqual([...result.configuration!.profileFiles].sort(), profiles.sort());
    assert.equal(result.configuration?.pgo, 'use');
    assert.equal(result.configuration?.profile, 'release');
    for (const path of profiles) assert.ok((await stat(path)).size > 0);

    const cached = await builder.build({ pgo: 'use' });
    assert.deepEqual(cached.configuration, result.configuration);
    assert.equal(cached.compiled, 0);
    assert.equal(cached.linked, 0);
    // Change only profile contents to verify that unchanged compiler commands
    // do not incorrectly reuse objects (GCC tolerates trailing zero records).
    if (toolchain === gcc) await appendFile(profiles[0], Buffer.alloc(8));
    else {
      const tc = detectToolchain(toolchain);
      const profdata = await findProfdata(tc, root);
      const doubled = join(root, 'doubled.profdata');
      await runProcess([profdata, 'merge', `-weighted-input=2,${profiles[0]}`, '-o', doubled], { cwd: root, env: tc.env });
      await rename(doubled, profiles[0]);
    }
    const changedProfile = await builder.build({ pgo: 'use' });
    assert.equal(changedProfile.compiled, 2);
    const run = await runProcess([result.outputs.app, '--input', join(root, 'training', 'first.data')], { cwd: root, env: detectToolchain(toolchain).env });
    assert.equal(run.stdout.trim(), '295');

    // Corrupt prior counters: automatic retraining must discard them.
    if (toolchain === gcc) for (const path of profiles) await writeFile(path, 'stale garbage');
    await writeFile(join(root, 'training', 'first.data'), '3');
    const retrained = await builder.build();
    assert.equal(retrained.compiled, 4);
    assert.equal((await readFile(join(root, 'training.log'), 'utf8')).trim().split(/\r?\n/).length, 5);
    await writeFile(profiles[0], '');
    await assert.rejects(builder.build({ pgo: 'use' }), /No usable PGO profiles/);
    await builder.clean();
    assert.equal(existsSync(result.buildDir), false);
  });
}

test('Clang release packaging consumes the actual custom PGO path outside the binary tree', { skip: !available(clang) }, async t => {
  const root = await fixture(t);
  const result = await project(root, clang).build({ pgoDir: 'separate profiles' });
  assert.deepEqual(result.configuration?.profileFiles, [join(root, 'separate profiles', 'merged.profdata')]);
  assert.equal(existsSync(join(result.buildDir, 'pgo-data', 'merged.profdata')), false);
  const prepared = await prepareBinaryPackage({ build: result, target: 'app', name: 'profiled-app',
    rootDir: root, outputDir: 'artifacts', logsDir: 'validation', requirePgo: true,
    validate: async ({ executable, env }) => {
      const run = await runProcess([executable, '--input', join(root, 'training', 'first.data')], { cwd: root, env });
      assert.equal(run.stdout.trim(), '295');
    } });
  assert((await stat(prepared.archive)).size > 0);
});

test('PGO validation and dry-run never train or create outputs', { skip: !available(gcc) }, async t => {
  const root = await fixture(t);
  const builder = project(root, gcc);
  await assert.rejects(builder.build({ profile: 'debug' }), /PGO in debug/);
  await assert.rejects(builder.build({ pgoTraining: { inputs: [] } }), /at least one/);
  await assert.rejects(builder.build({ pgoTraining: { inputs: ['missing'] } }), /ENOENT/);
  await assert.rejects(builder.build({ pgoTraining: { inputs: ['training'], target: 'core' } }), /selected executable/);
  await assert.rejects(builder.build({ pgo: 'use' }), /No usable PGO profiles/);
  await assert.rejects(builder.build({ pgoTraining: { inputs: ['training'], timeoutMs: 0 } }), /timeoutMs/);
  await assert.rejects(builder.build({ pgoTraining: { inputs: ['training'], jobs: 0 } }), /jobs/);
  await assert.rejects(builder.build({ pgoTraining: { inputs: ['training'], memoryMiB: 0 } }), /memoryMiB/);
  const planned = await builder.build({ dryRun: true });
  assert.equal(planned.compiled, 4);
  assert.equal(existsSync(join(root, 'build')), false);
  assert.equal(existsSync(join(root, 'training.log')), false);
  builder.addExecutable('other', { sources: ['main.c'], dependencies: ['core'] });
  await assert.rejects(builder.build(), /specify pgoTraining.target/);
  builder.setPGOTraining(['training/first.data'], { target: 'app', args: file => ['--input', file] });
  await builder.build({ only: ['app'] });
  assert.equal((await readFile(join(root, 'training.log'), 'utf8')).trim(), join(root, 'training', 'first.data'));
});

test('failed training stops before profile-use compilation', { skip: !available(gcc) }, async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'training', 'first.data'), 'x');
  await assert.rejects(project(root, gcc).build(), /PGO training failed/);
  const commands = JSON.parse(await readFile(join(root, 'build', `release-${gcc}-${detectToolchain(gcc).hostArch}-pgo`, 'compile_commands.json'), 'utf8')) as { arguments: string[] }[];
  assert.ok(commands.every(command => command.arguments.includes('-fprofile-generate')));
});

test('serial GCC training needs no gcov-tool and accumulates all inputs', { skip: !available(gcc) }, async t => {
  const root = await fixture(t);
  const result = await project(root, gcc).build({ jobs: 2, pgoTraining: {
    inputs: ['training'], extensions: ['.data'], args: ['--input'], jobs: 1,
    gcovTool: 'deliberately-missing-gcov-tool',
  } });
  assert.equal(result.pgo!.training.peakActive, 1);
  assert.equal(result.pgo!.merging!.actions, 0);
  assert.equal((await collectFiles(result.buildDir, '.gcda')).length, 2);
  assert.equal((await readFile(join(root, 'training.log'), 'utf8')).trim().split(/\r?\n/).length, 2);
});

test('failed parallel training cancels another active input before returning', { skip: !available(gcc) }, async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'training', 'first.data'), 'x');
  await writeFile(join(root, 'training', 'nested', 'second.data'), 's');
  const path = join(root, 'main.c');
  await writeFile(path, (await readFile(path, 'utf8')).replace("if (n == 'x') return 9;", `
  if (n == 's') {
    FILE *marker = fopen("sleeping", "w"); if (!marker) return 11;
    fputs("active", marker); fclose(marker);
    for (;;) {} /* The other input's failure must cancel this process. */
  }
  if (n == 'x') {
    for (;;) {
      FILE *marker = fopen("sleeping", "r");
      if (marker) { fclose(marker); return 9; }
    }
  }`));
  await assert.rejects(project(root, gcc).build({ jobs: 2,
    scheduler: { adaptive: false, memoryMiB: 4096, jobserver: false },
    pgoTraining: { inputs: ['training'], extensions: ['.data'], args: ['--input'], timeoutMs: 3000 },
  }), /PGO training failed/);
  assert.equal(existsSync(join(root, 'sleeping')), true);
  assert.equal(existsSync(join(root, 'training.log')), false);
});

test('successful exit without profiles cannot silently produce a PGO build', { skip: !available(gcc) }, async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'training', 'first.data'), 'q');
  const builder = project(root, gcc).setPGOTraining(['training/first.data'], { args: ['--input'] });
  await assert.rejects(builder.build(), /no usable profiles/);
});

test('PGO off overrides settings and cross-target PGO is rejected early', { skip: !available(gcc) }, async t => {
  const root = await fixture(t);
  const builder = project(root, gcc);
  const normal = await builder.build({ pgo: false });
  assert.equal(normal.compiled, 2);
  assert.equal(existsSync(join(root, 'training.log')), false);
  builder.addCrossTarget('x86_64-linux-musl');
  await assert.rejects(builder.build(), /PGO is not supported for cross-target/);
  await assert.rejects(findProfdata(detectToolchain(gcc), root, 'missing-profdata'), /requires llvm-profdata/);
});

test('PGO runs code generation once so both phases use identical sources', { skip: !available(gcc) }, async t => {
  const root = await fixture(t);
  let taskRuns = 0;
  const builder = new ProjectBuilder({ rootDir: root, toolchain: gcc, profile: 'release' });
  builder.addTask({ name: 'generate', action: () => { taskRuns++; } });
  builder.addExecutable('app', { sources: ['main.c', 'core.c'], tasks: ['generate'] });
  builder.setPGO(true).setPGOTraining(['training/first.data'], { args: ['--input'] });
  await builder.build();
  assert.equal(taskRuns, 1);
});
