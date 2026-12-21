import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import ProjectBuilder, { buildPath, sourceTree } from '../index.ts';
import { createTest } from './test-runner.ts';
const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));

test('all engine caches share the configured root, survive clean and migrate from old output trees', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'clank central cache '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = join(root, 'cache-store');
  await mkdir(base);
  // A root sourceTree must not discover sources from a custom cache directory.
  await writeFile(join(base, 'not-a-source.zig'), 'this is not valid Zig');
  await mkdir(join(root, '.clank-lock'));
  await writeFile(join(root, '.clank-lock', 'not-a-source.zig'), 'this is not valid Zig either');
  await writeFile(join(root, 'main.c'), '#include <config.h>\nint main(void) { return !HAVE_STDINT; }\n');
  const counts: number[] = [];
  const project = (buildDir: string) => {
    const builder = new ProjectBuilder({ rootDir: root, buildDir, cache: { directory: 'cache-store' }, cpuFeatures: false,
      profile: 'release', jobs: 2, responseFileThreshold: 1, includeDirs: [buildPath('include')] });
    builder.addConfigureHeader({ name: 'configuration', output: buildPath('include/config.h'), configure: async (checks, ctx) => {
      assert.equal(ctx.cacheBase, base);
      assert(ctx.cacheDir.startsWith(base + sep));
      const HAVE_STDINT = await checks.hasHeader('stdint.h');
      counts.push(checks.statistics.executed);
      return { HAVE_STDINT };
    } });
    builder.addExecutable('app', { sources: [sourceTree('.')], tasks: ['configuration'] });
    return builder;
  };
  const builder = project('out');
  const cold = await builder.build();
  assert(cold.cacheDir?.startsWith(base + sep));
  assert.equal(cold.compiled, 1);
  await access(join(cold.cacheDir!, 'cache.json'));
  await access(join(cold.cacheDir!, 'rsp/app.rsp'));
  assert((await readdir(join(cold.cacheDir!, 'configure'))).some(path => path.endsWith('.json')));
  const outputFiles = await readdir(cold.buildDir);
  for (const name of ['cache.json', 'cache.in-progress', '.configure', '.zig-cache', 'rsp', 'pgo-data']) assert(!outputFiles.includes(name));
  assert.equal((await builder.build()).workers?.completedCommands, 0);

  // Exercise an older layout without discarding valid metadata/probe records.
  await rename(join(cold.cacheDir!, 'cache.json'), join(cold.buildDir, 'cache.json'));
  await rename(join(cold.cacheDir!, 'configure'), join(cold.buildDir, '.configure'));
  const migrated = await builder.build();
  assert.equal(migrated.workers?.completedCommands, 0);
  assert(!(await readdir(cold.buildDir)).includes('cache.json'));
  await access(join(cold.cacheDir!, 'configure'));
  await builder.clean();
  assert(JSON.parse(await readFile(join(cold.cacheDir!, 'cache.json'), 'utf8')).version === 3);
  const restored = await builder.build();
  assert.equal(restored.compiled, 0);
  assert.equal(restored.incremental?.restoredObjects, 1);
  assert.equal(counts.at(-1), 0, 'clean retains successful compiler probes');

  const second = project('other-out');
  // Explicit sources here avoid treating the first output tree as project input.
  second.addStaticLibrary('selected', { sources: ['main.c'], tasks: ['configuration'] });
  const other = await second.build({ only: ['selected'] });
  assert.notEqual(other.cacheDir, cold.cacheDir);
  assert(other.cacheDir?.startsWith(base + sep));
  assert.equal((await builder.build()).compiled, 0);
  assert.equal((await builder.build()).workers?.completedCommands, 0);
});
