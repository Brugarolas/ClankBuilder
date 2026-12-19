import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import ProjectBuilder, { type LtoMode } from '../main-builder.ts';
import { parseCli } from '../cli.ts';
import { collectFiles, hasValueProfileCounterExhaustion, clangValueProfileFlags } from '../src/pgo.ts';

const available = (name: string) => spawnSync(name, ['--version'], { stdio: 'ignore' }).status === 0;
const supported = process.platform === 'linux' && available('clang') && available('llvm-profdata') && available('ld.lld');

// 128 distinct indirect-call sites, each exercised with 24 different targets.
// Volatile loads and noinline keep the indirect calls visible to IR PGO.
function workload(): string {
  const targets = Array.from({ length: 24 }, (_, i) => i);
  const sites = Array.from({ length: 128 }, (_, i) => i);
  return [
    'typedef int (*fn)(int);', 'volatile int sink;',
    ...targets.map(i => `__attribute__((noinline)) int f${i}(int x) { return x+${i}; }`),
    `fn volatile table[] = {${targets.map(i => `f${i}`).join(',')}};`,
    ...sites.map(i => `__attribute__((noinline)) int call${i}(fn p, int x) { return p(x)+${i}; }`),
    'int main(void) { for (int i=0;i<24;i++) { fn p=table[i];',
    ...sites.map(i => `sink=call${i}(p,i);`), '} return 0; }',
  ].join('\n');
}

async function profileValues(path: string): Promise<number> {
  const output = spawnSync('llvm-profdata', ['show', '--all-functions', '--ic-targets', path], { encoding: 'utf8' });
  assert.equal(output.status, 0, output.stderr);
  const match = /Total number of profiled values:\s*(\d+)/.exec(output.stdout);
  assert.ok(match, output.stdout);
  return Number(match[1]);
}

test('PGO value reservation CLI validation and diagnostic detection', () => {
  for (const bad of ['0', '-1', '257', '1.5', 'Infinity', 'abc']) {
    assert.throws(() => parseCli(['--pgo-value-counters-per-site', bad]), /between 1 and 256/);
  }
  const options = parseCli(['--pgo-value-counters-per-site=64']);
  assert.notEqual(options, 'help');
  if (options !== 'help') assert.equal(options.pgoValueCountersPerSite, 64);
  assert.deepEqual(clangValueProfileFlags(32), ['-mllvm', '-vp-counters-per-site=32']);
  assert.ok(hasValueProfileCounterExhaustion('LLVM Profile Warning: Unable to track new values: Running out of static counters.\r\n'));
  assert.ok(!hasValueProfileCounterExhaustion('LLVM Profile Warning: another warning'));
});

for (const lto of [false, 'full', 'thin'] as const satisfies readonly LtoMode[]) {
  test(`Clang value profiling (${lto || 'no'} LTO): reject exhausted profiles; preserve all indirect targets`, { skip: !supported }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'clank-value-profile-'));
    try {
      await mkdir(join(root, 'benchmarks'));
      await writeFile(join(root, 'benchmarks', 'sample.txt'), 'input');
      await writeFile(join(root, 'main.c'), workload());
      const builder = new ProjectBuilder({ rootDir: root, toolchain: 'clang', profile: 'release', jobs: 2, scheduler: { adaptive: false, jobserver: false, memoryMiB: 4096 } });
      builder.addExecutable('app', { sources: ['main.c'] });
      builder.setPGOTraining(['benchmarks']);
      // The deliberately tiny reservation reproduces the actual runtime warning.
      // Some newer runtimes may allocate a larger fallback pool; the 17.x runtime
      // used for this regression has the standard 1024-node fallback pool.
      await assert.rejects(builder.build({ pgo: true, lto, pgoValueCountersPerSite: 1 }), /value-profile counters exhausted.*incomplete profile was not merged/);
      const raw = await collectFiles(join(root, 'build-ts'), '.profraw');
      assert.equal(raw.length, 1);
      const low = join(root, 'low.profdata');
      const merged = spawnSync('llvm-profdata', ['merge', raw[0], '-o', low], { encoding: 'utf8' });
      assert.equal(merged.status, 0, merged.stderr);
      const lowValues = await profileValues(low);
      assert.ok(lowValues < 3072, `Unexpected low-reservation value count: ${lowValues}`);
      assert.equal((await collectFiles(join(root, 'build-ts'), '.profdata')).length, 0);
      const generated = await builder.build({ pgo: 'generate', lto });
      const commands = JSON.parse(await readFile(join(generated.buildDir, 'compile_commands.json'), 'utf8'));
      assert.ok(commands[0].arguments.includes('-vp-counters-per-site=256'));
      assert.equal(generated.compiled, 1); // The changed flag invalidates the old instrumented object.
      const result = await builder.build({ pgo: true, lto });
      assert.equal(await profileValues(join(result.cacheDir!, 'pgo-data', 'merged.profdata')), 3072);
      const finalCommands = JSON.parse(await readFile(join(result.buildDir, 'compile_commands.json'), 'utf8'));
      assert.ok(!finalCommands[0].arguments.some((arg: string) => arg.includes('vp-counters-per-site')));
      assert.equal(spawnSync(result.outputs.app).status, 0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}
