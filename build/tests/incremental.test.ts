import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat, utimes, symlink, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import ProjectBuilder from '../main-builder.ts';
import { ContentFingerprints, type FileDigest } from '../src/depfile.ts';
import { ArtifactCache } from '../src/artifact-cache.ts';
import { IncludeState } from '../src/include-state.ts';
import { acquireBuildLock } from '../src/build-lock.ts';
import { stableHash } from '../extended.ts';
import { parseCli } from '../cli.ts';
import { detectToolchain } from '../src/toolchains.ts';

import { createTest } from './test-runner.ts';
const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));

async function fixture(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'clank incremental spaces '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const available = spawnSync('clang', ['--version'], { stdio: 'ignore' }).status === 0;
const gccAvailable = (() => { try { detectToolchain('gcc'); return true; } catch { return false; } })();
function project(root: string, value = 5): ProjectBuilder {
  const builder = new ProjectBuilder({ rootDir: root, toolchain: 'clang', jobs: 2, defines: { VALUE: value } });
  builder.addStaticLibrary('core', { sources: ['core.c'] });
  builder.addExecutable('app', { sources: ['main.c'], dependencies: ['core'] });
  return builder;
}
async function sources(root: string): Promise<void> {
  await writeFile(join(root, 'core.c'), 'int answer(void) { return VALUE; }\n');
  await writeFile(join(root, 'main.c'), 'int answer(void); int main(void) { return answer(); }\n');
}

test('persistent digests avoid rereading contents and detect edits with restored mtime', async t => {
  const root = await fixture(t), path = join(root, 'large.h');
  const date = new Date('2020-01-01T00:00:00Z');
  await writeFile(path, 'AAAA'); await utimes(path, date, date);
  const records: Record<string, FileDigest> = {};
  const first = new ContentFingerprints(records);
  const original = await first.file(path);
  const second = new ContentFingerprints(records);
  assert.equal(await second.file(path), original);
  assert.deepEqual(second.statistics, { hashedFiles: 0, reusedHashes: 1, bytesRead: 0 });
  await writeFile(path, 'BBBB'); await utimes(path, date, date);
  const changed = new ContentFingerprints(records);
  assert.notEqual(await changed.file(path), original);
  assert.equal(changed.statistics.bytesRead, 4);
  const strict = new ContentFingerprints(records, false);
  await strict.file(path); assert.equal(strict.statistics.bytesRead, 4);
});

test('artifact corruption is a miss and restoration never shares mutable output files', async t => {
  const root = await fixture(t), output = join(root, 'output.o'), directory = join(root, 'cache');
  const key = stableHash('action'), cache = new ArtifactCache(directory);
  await writeFile(output, 'original');
  await cache.store(key, [output], 'diagnostic\n');
  await writeFile(output, 'changed');
  assert.equal((await cache.restore(key, [output]))?.stdout, 'diagnostic\n');
  assert.equal(await readFile(output, 'utf8'), 'original');
  await writeFile(output, 'edited');
  const digest = stableHash('original');
  await writeFile(join(directory, 'v1/blobs', digest.slice(0, 2), digest), 'corrupt');
  assert.equal(await cache.restore(key, [output]), undefined);
  assert.equal(await readFile(output, 'utf8'), 'edited');
});

test('include search detects shadowing and follows symlinks without cycling', async t => {
  const root = await fixture(t), headers = join(root, 'headers');
  await mkdir(headers);
  await writeFile(join(headers, 'old.h'), '');
  const saved = {};
  const first = await new IncludeState(new Set(), saved).fingerprint([headers]);
  assert.equal(await new IncludeState(new Set(), saved).fingerprint([headers]), first);
  await writeFile(join(headers, 'new.h'), '');
  assert.notEqual(await new IncludeState(new Set(), saved).fingerprint([headers]), first);
  if (process.platform !== 'win32') {
    await symlink(root, join(headers, 'loop'));
    await new IncludeState(new Set()).fingerprint([root, headers]);
  }
});

test('cache CLI options retain explicit controls', () => {
  const parsed = parseCli(['--cache-dir', '.objects', '--hash-all', '--explain']);
  assert.notEqual(parsed, 'help');
  if (parsed !== 'help') {
    assert.deepEqual(parsed.cache, { directory: '.objects', trustFileMetadata: false });
    assert.equal(parsed.explain, true);
  }
  const disabled = parseCli(['--no-cache']);
  if (disabled !== 'help') assert.equal(disabled.cache, false);
});

test('warm builds reuse hashes; flag variants, missing outputs and clean restore own artifacts', { skip: !available }, async t => {
  const root = await fixture(t); await sources(root);
  const first = await project(root).build();
  assert.equal(first.compiled, 2);
  assert.ok(first.workers!.peakActive >= 1 && first.workers!.peakActive <= 2);
  assert.ok(first.workers!.workersCreated >= 1 && first.workers!.workersCreated <= 2);
  const db = join(first.buildDir, 'compile_commands.json');
  const before = (await stat(db)).mtimeMs;
  const warm = await project(root).build();
  assert.equal(warm.compiled, 0); assert.equal(warm.linked, 0);
  assert.equal(warm.workers!.workersCreated, 0);
  assert.equal(warm.workers!.completedCommands, 0);
  assert.equal(warm.incremental!.bytesRead, 0);
  assert.equal(warm.incremental!.hashedFiles, 0);
  assert.ok(warm.incremental!.reusedHashes > 0);
  assert.equal((await stat(db)).mtimeMs, before);
  await writeFile(first.outputs.app, 'tampered executable');
  const relinked = await project(root).build();
  assert.equal(relinked.compiled, 0); assert.equal(relinked.linked, 1);
  assert.equal(spawnSync(relinked.outputs.app).status, 5);
  if (process.platform !== 'win32') {
    await chmod(first.outputs.app, 0o644);
    assert.equal((await project(root).build()).linked, 1);
    assert.equal(spawnSync(relinked.outputs.app).status, 5);
  }
  await project(root, 9).build();
  assert.equal(spawnSync(first.outputs.app).status, 9);
  const restored = await project(root).build();
  assert.equal(restored.compiled, 0); assert.equal(restored.incremental!.restoredObjects, 2);
  assert.equal(spawnSync(restored.outputs.app).status, 5);
  const commands: { output: string }[] = JSON.parse(await readFile(db, 'utf8'));
  await rm(commands[0].output);
  const missing = await project(root).build();
  assert.equal(missing.compiled, 0); assert.equal(missing.incremental!.restoredObjects, 1);
  await writeFile(commands[0].output, 'corrupted object');
  const repaired = await project(root).build();
  assert.equal(repaired.compiled, 0); assert.equal(repaired.incremental!.restoredObjects, 1);
  await project(root).clean();
  const clean = await project(root).build();
  assert.equal(clean.compiled, 0); assert.equal(clean.incremental!.restoredObjects, 2);
  assert.equal(clean.incremental!.restoredLinks, 1);
  assert.equal(spawnSync(clean.outputs.app).status, 5);
  const forced = await project(root).build({ rebuild: true });
  assert.equal(forced.compiled, 2); assert.equal(forced.incremental!.restoredObjects, 0);
  const strict = await project(root).build({ cache: { trustFileMetadata: false } });
  assert.equal(strict.compiled, 0); assert.ok(strict.incremental!.bytesRead > 0);
  await writeFile(join(root, 'main.c'), 'int answer(void); int main(void) { return answer() + 1; }\n');
  const edited = await project(root).build();
  assert.equal(edited.compiled, 1); assert.equal(edited.reused, 1);
  assert.equal(edited.workers!.workersCreated, 1);
  assert.equal(spawnSync(edited.outputs.app).status, 6);
});

test('new earlier headers and optional includes invalidate an otherwise unchanged source', { skip: !available }, async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'earlier')); await mkdir(join(root, 'later'));
  await writeFile(join(root, 'later/config.h'), '#define ANSWER 3\n');
  await writeFile(join(root, 'main.c'), '#include <config.h>\n#if __has_include("optional.h")\n#include "optional.h"\n#endif\nint main(void) { return ANSWER; }\n');
  const builder = new ProjectBuilder({ rootDir: root, toolchain: 'clang', includeDirs: ['earlier', 'later'] });
  builder.addExecutable('app', { sources: ['main.c'] });
  const first = await builder.build();
  assert.equal(spawnSync(first.outputs.app).status, 3);
  await writeFile(join(root, 'earlier/config.h'), '#define ANSWER 4\n');
  const shadowed = await builder.build();
  assert.equal(shadowed.compiled, 1); assert.equal(spawnSync(first.outputs.app).status, 4);
  await writeFile(join(root, 'optional.h'), '#undef ANSWER\n#define ANSWER 6\n');
  const optional = await builder.build();
  assert.equal(optional.compiled, 1); assert.equal(spawnSync(first.outputs.app).status, 6);
});

test('compiler environment changes invalidate and can restore previous configurations', { skip: !available }, async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'a')); await mkdir(join(root, 'b'));
  await writeFile(join(root, 'a/value.h'), '#define VALUE 3\n');
  await writeFile(join(root, 'b/value.h'), '#define VALUE 8\n');
  await writeFile(join(root, 'main.c'), '#include <value.h>\nint main(void) { return VALUE; }\n');
  const builder = new ProjectBuilder({ rootDir: root, toolchain: 'clang' });
  builder.addExecutable('app', { sources: ['main.c'] });
  const old = process.env.CPATH;
  try {
    process.env.CPATH = join(root, 'a');
    const first = await builder.build();
    assert.equal(spawnSync(first.outputs.app).status, 3);
    process.env.CPATH = join(root, 'b');
    const second = await builder.build();
    assert.equal(second.compiled, 1); assert.equal(spawnSync(second.outputs.app).status, 8);
    process.env.CPATH = join(root, 'a');
    const restored = await builder.build();
    assert.equal(restored.compiled, 0); assert.equal(restored.incremental!.restoredObjects, 1);
    assert.equal(spawnSync(restored.outputs.app).status, 3);
  } finally { if (old === undefined) delete process.env.CPATH; else process.env.CPATH = old; }
});

test('clock macros use native compilation instead of storing an unstable object key', { skip: !available }, async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'main.c'), 'const char *stamp = __TIME__; int main(void) { return stamp[0] == 0; }\n');
  const builder = new ProjectBuilder({ rootDir: root, toolchain: 'clang' });
  builder.addExecutable('app', { sources: ['main.c'] });
  const first = await builder.build();
  assert.equal(first.compiled, 1);
  assert.equal(existsSync(join(root, '.clank-cache', 'v1')), false);
  const commands: { output: string }[] = JSON.parse(await readFile(join(first.buildDir, 'compile_commands.json'), 'utf8'));
  await rm(commands[0].output);
  const second = await builder.build();
  assert.equal(second.compiled, 1); assert.equal(second.incremental!.restoredObjects, 0);
  assert.equal(spawnSync(second.outputs.app).status, 0);
});

test('GCC target pragmas in headers use native dependencies without object restoration',
  { skip: !gccAvailable || !['arm64', 'x64', 'ia32'].includes(process.arch) }, async t => {
    const root = await fixture(t);
    await writeFile(join(root, 'options.h'), [
      '#pragma GCC push_options',
      '#if defined(__aarch64__)',
      '#pragma GCC target("arch=armv8-a+nosimd")',
      '#else',
      '#pragma GCC target("no-sse")',
      '#endif',
      '',
    ].join('\n'));
    await writeFile(join(root, 'scalar.h'), '#define VALUE 5\n');
    await writeFile(join(root, 'vector.h'), '#define VALUE 8\n');
    await writeFile(join(root, 'main.c'), [
      '#include "options.h"',
      '#if defined(__ARM_NEON) || defined(__SSE__)',
      '#include "vector.h"',
      '#else',
      '#include "scalar.h"',
      '#endif',
      'int main(void) { return VALUE; }',
      '#pragma GCC pop_options',
      '',
    ].join('\n'));
    const builder = new ProjectBuilder({ rootDir: root, toolchain: 'gcc' });
    builder.addExecutable('app', { sources: ['main.c'] });
    const first = await builder.build();
    assert.equal(first.compiled, 1);
    assert.equal(spawnSync(first.outputs.app).status, 5);
    assert.equal(existsSync(join(root, '.clank-cache', 'v1')), false);
    const warm = await builder.build();
    assert.equal(warm.compiled, 0);
    assert.equal(warm.workers!.completedCommands, 0);
    const commands: { output: string }[] = JSON.parse(await readFile(join(first.buildDir, 'compile_commands.json'), 'utf8'));
    await rm(commands[0].output);
    const missing = await builder.build();
    assert.equal(missing.compiled, 1);
    assert.equal(missing.incremental!.restoredObjects, 0);
    await writeFile(join(root, 'scalar.h'), '#define VALUE 9\n');
    const edited = await builder.build();
    assert.equal(edited.compiled, 1);
    assert.equal(spawnSync(edited.outputs.app).status, 9);
  });

test('compiler binary content changes invalidate an unchanged version string', { skip: !available || process.platform === 'win32' }, async t => {
  const root = await fixture(t), bin = join(root, 'toolchain');
  await mkdir(bin);
  const native = detectToolchain('clang');
  const quote = (path: string) => "'" + path.replace(/'/g, "'\\''") + "'";
  for (const [name, executable] of [['clang', native.cCompiler], ['clang++', native.cxxCompiler], ['llvm-ar', native.librarian]]) {
    await writeFile(join(bin, name), `#!/bin/sh\nexec ${quote(executable)} "$@"\n`);
    await chmod(join(bin, name), 0o755);
  }
  await writeFile(join(root, 'main.c'), 'int main(void) { return 0; }\n');
  const builder = new ProjectBuilder({ rootDir: root, toolchain: 'clang', toolchainDir: bin });
  builder.addExecutable('app', { sources: ['main.c'] });
  await builder.build();
  assert.equal((await builder.build()).compiled, 0);
  await writeFile(join(bin, 'clang'), `#!/bin/sh\n# tool updated\nexec ${quote(native.cCompiler)} "$@"\n`);
  const changed = await builder.build();
  assert.equal(changed.compiled, 1);
  assert.equal(spawnSync(changed.outputs.app).status, 0);
});

test('generator code, declared tools/env and tampered outputs invalidate its cache', { skip: !available }, async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'tool.txt'), 'one');
  await writeFile(join(root, 'main.c'), '#include "value.h"\nint main(void) { return VALUE; }\n');
  let runs = 0;
  const action = async () => { runs++; await writeFile(join(root, 'value.h'), '#define VALUE 5\n'); };
  const build = (callback = action) => {
    const builder = new ProjectBuilder({ rootDir: root, toolchain: 'clang' });
    builder.addTask({ name: 'header', tools: ['tool.txt'], envInputs: ['CLANK_TEST_GENERATOR'], outputs: ['value.h'], action: callback });
    builder.addExecutable('app', { sources: ['main.c'], tasks: ['header'] });
    return builder;
  };
  await build().build(); await build().build(); assert.equal(runs, 1);
  await writeFile(join(root, 'tool.txt'), 'two');
  const tool = await build().build(); assert.equal(runs, 2); assert.equal(tool.compiled, 0);
  await writeFile(join(root, 'value.h'), '#define VALUE 9\n');
  await build().build(); assert.equal(runs, 3);
  const prior = process.env.CLANK_TEST_GENERATOR;
  try {
    process.env.CLANK_TEST_GENERATOR = 'new';
    await build().build(); assert.equal(runs, 4);
  } finally { if (prior === undefined) delete process.env.CLANK_TEST_GENERATOR; else process.env.CLANK_TEST_GENERATOR = prior; }
  const changed = await build(async () => { runs++; await writeFile(join(root, 'value.h'), '#define VALUE 7\n'); }).build();
  assert.equal(spawnSync(changed.outputs.app).status, 7);
});

test('a concurrent build/clean is rejected and dead owners can be recovered', { skip: !available }, async t => {
  const root = await fixture(t); await sources(root);
  const builder = project(root);
  const release = await acquireBuildLock(join(root, 'build'));
  try {
    await assert.rejects(builder.build(), /locked by another/);
    await assert.rejects(builder.clean(), /locked by another/);
  } finally { await release(); }
  assert.deepEqual(await readdir(join(root, '.clank-lock')), []);
  await mkdir(join(root, '.clank-lock', 'build'));
  const { hostname } = await import('node:os');
  await writeFile(join(root, '.clank-lock', 'build', 'owner.json'), JSON.stringify({ pid: 2147483647, host: hostname(), token: 'dead' }));
  await builder.build();
  assert.deepEqual(await readdir(join(root, '.clank-lock')), []);
  assert.equal(existsSync(join(root, 'build.clank-lock')), false);
});

test('locks share a hidden directory while keeping output trees independent', async t => {
  const root = await fixture(t);
  const output = join(root, 'build-mimalloc');
  const other = join(root, 'build-system');
  const release = await acquireBuildLock(output);
  t.after(release);
  const releaseOther = await acquireBuildLock(other);
  t.after(releaseOther);
  assert.deepEqual((await readdir(root)), ['.clank-lock']);
  assert.deepEqual((await readdir(join(root, '.clank-lock'))).sort(), ['build-mimalloc', 'build-system']);
  await assert.rejects(acquireBuildLock(output + '/'), /locked by another/);
  await release();
  assert.deepEqual(await readdir(join(root, '.clank-lock')), ['build-system']);
  await assert.rejects(acquireBuildLock(other), /locked by another/);
  const reacquired = await acquireBuildLock(output);
  try { await assert.rejects(acquireBuildLock(output), /locked by another/); }
  finally { await reacquired(); }
  await releaseOther();
  assert.deepEqual(await readdir(join(root, '.clank-lock')), []);
});

test('dry runs and disabled artifact caching leave no artifact store', { skip: !available }, async t => {
  const root = await fixture(t); await sources(root);
  await project(root).build({ dryRun: true });
  assert.deepEqual((await readdir(root)).sort(), ['core.c', 'main.c']);
  await project(root).build({ cache: false });
  assert.equal(existsSync(join(root, '.clank-cache', 'v1')), false);
});
