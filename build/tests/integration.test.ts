import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import ProjectBuilder, { sourceTree, type ToolchainName } from '../main-builder.ts';
import { detectToolchain, findAppleTool } from '../src/toolchains.ts';

async function fixture(compiler: ToolchainName) {
  const root = await mkdtemp(join(tmpdir(), 'clank-integration-'));
  await mkdir(join(root, 'src')); await mkdir(join(root, 'benchmarks'));
  const put = (path: string, body: string) => writeFile(join(root, path), body);
  await put('src/d1.c', 'int d1(void) { return 1; }\n');
  await put('src/d2.c', 'int d2(void) { return 2; }\n');
  await put('src/b.c', 'int d1(void); int b(void) { return d1(); }\n');
  await put('src/c.c', 'int d2(void); int c(void) { return d2(); }\n');
  await put('src/main.c', '#include "value.h"\nint b(void); int c(void); int extra(void); int main(int argc, char **argv) { (void)argc; (void)argv; return b()+c()+extra() == VALUE ? 0 : 1; }\n');
  await put('benchmarks/workload.txt', 'data');
  await put('seed.txt', '4');
  const builder = new ProjectBuilder({ rootDir: root, toolchain: compiler, profile: 'release', jobs: 4, scheduler: { memoryMiB: 4096, adaptive: false, jobserver: false } });
  builder.addTask({ name: 'header', inputs: ['seed.txt'], outputs: ['src/value.h'], action: async () => { await put('src/value.h', `#define VALUE ${await readFile(join(root, 'seed.txt'), 'utf8')}\n`); } });
  builder.addTask({ name: 'extra', inputs: ['src/value.h'], outputs: ['generated/extra.c'], action: async () => { await readFile(join(root, 'src/value.h')); await mkdir(join(root, 'generated'), { recursive: true }); await put('generated/extra.c', 'int extra(void) { return 1; }\n'); } });
  builder.addStaticLibrary('d', { sources: ['src/d1.c', 'src/d2.c'] });
  builder.addStaticLibrary('b', { sources: ['src/b.c'], dependencies: ['d'] });
  builder.addStaticLibrary('c', { sources: ['src/c.c'], dependencies: ['d'] });
  builder.addExecutable('app', { sources: ['src/main.c', sourceTree('generated')], dependencies: ['b', 'c'], tasks: ['extra'] });
  builder.setPGOTraining(['benchmarks'], { target: 'app', extensions: ['.txt'] });
  return { root, builder, put };
}
const available = (compiler: ToolchainName) => { try { detectToolchain(compiler); return true; } catch { return false; } };
const hasProfdata = spawnSync('llvm-profdata', ['--version'], { stdio: 'ignore' }).status === 0 || !!findAppleTool('llvm-profdata');
for (const compiler of ['gcc', 'clang'] as const) {
  test(`${compiler}: parallel diamond, generated sources, incremental, target selection, PGO+LTO`, { skip: process.platform === 'win32' || !available(compiler) || (compiler === 'clang' && !hasProfdata) }, async () => {
    const { root, builder, put } = await fixture(compiler);
    try {
      const first = await builder.build({ only: ['app'] });
      assert.equal(first.compiled, 6); assert.equal(first.linked, 4); assert.equal(first.scheduler!.peakActive, 4);
      assert.equal(spawnSync(first.outputs.app).status, 0);
      const cache = JSON.parse(await readFile(join(first.cacheDir!, 'cache.json'), 'utf8')); assert.ok(Object.keys(cache.timings).length >= 12);
      const noop = await builder.build({ only: ['app'] }); assert.equal(noop.compiled, 0); assert.equal(noop.reused, 6); assert.equal(noop.linked, 0);
      await put('seed.txt', '5');
      const changed = await builder.build(); assert.equal(changed.compiled, 1); assert.equal(changed.linked, 1); assert.equal(spawnSync(changed.outputs.app).status, 1);
      await put('seed.txt', '4');
      await builder.build();
      // A stale journal must invalidate otherwise apparently reusable objects.
      await writeFile(join(first.cacheDir!, 'cache.in-progress'), 'interrupted');
      const rebuilt = await builder.build(); assert.equal(rebuilt.compiled, 6);
      const subset = await builder.build({ only: ['b'] }); assert.deepEqual(Object.keys(subset.outputs), ['d', 'b']);
      const dry = await builder.build({ dryRun: true, rebuild: true }); assert.equal(dry.compiled, 6);
      const pgo = await builder.build({ pgo: true, lto: 'full' }); assert.equal(pgo.compiled, 12); assert.equal(pgo.linked, 8); assert.equal(spawnSync(pgo.outputs.app).status, 0);
      await put('src/b.c', 'broken C');
      await assert.rejects(builder.build());
      await put('src/b.c', 'int d1(void); int b(void) { return d1(); }\n');
      const recovered = await builder.build();
      assert.equal(recovered.compiled, 0); assert.equal(recovered.incremental!.restoredObjects, 1);
      assert.equal(spawnSync(recovered.outputs.app).status, 0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test('GCC: shared library with static PIC dependency and runtime loading', { skip: process.platform !== 'linux' || !available('gcc') }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clank-shared-'));
  try {
    await writeFile(join(root, 'base.c'), 'int global = 42; int base(void) { return global; }\n');
    await writeFile(join(root, 'shared.c'), 'int base(void); int answer(void) { return base(); }\n');
    await writeFile(join(root, 'app.c'), 'int answer(void); int main(void) { return answer() != 42; }\n');
    const builder = new ProjectBuilder({ rootDir: root, toolchain: 'gcc', profile: 'release', jobs: 4, scheduler: { adaptive: false, memoryMiB: 4096 } });
    builder.addStaticLibrary('base', { sources: ['base.c'] });
    builder.addSharedLibrary('shared', { sources: ['shared.c'], dependencies: ['base'] });
    builder.addExecutable('app', { sources: ['app.c'], dependencies: ['shared'] });
    const first = await builder.build(); assert.equal(first.compiled, 3); assert.equal(first.linked, 3); assert.equal(spawnSync(first.outputs.app).status, 0);
    const noop = await builder.build(); assert.equal(noop.compiled, 0); assert.equal(noop.linked, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
