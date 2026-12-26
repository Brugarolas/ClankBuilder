import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rename, rm } from 'node:fs/promises';
import { basename, delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import ProjectBuilder from '../main-builder.ts';
import { archiveBinaryPackage, prepareBinaryPackage, verifyPgoProfiles } from '../release.ts';
import { runProcess } from '../src/process.ts';
import { detectToolchain } from '../src/toolchains.ts';
import { createTest } from './test-runner.ts';

const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));
async function extract(archive: string, directory: string): Promise<void> {
  await mkdir(directory);
  await runProcess(process.platform === 'linux' ? ['unzip', '-q', archive, '-d', directory] :
    ['tar', '-xf', archive, '-C', directory], { cwd: directory });
}

const compilers = process.platform === 'win32' ? ['clang-mingw', 'mingw'] as const : ['clang', 'gcc'] as const;
for (const toolchain of compilers) {
  let available = true;
  try { detectToolchain(toolchain); } catch { available = false; }
  test(`${toolchain}: shared library PGO+LTO SDK links after moving and removing the build tree`, { skip: !available }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'clank shared sdk '));
    try {
      await writeFile(join(root, 'api.h'), `
#ifdef _WIN32
#ifdef LIBRARY_CONSUMER
#define API __declspec(dllimport)
#else
#define API __declspec(dllexport)
#endif
#else
#define API __attribute__((visibility("default")))
#endif
API int twice(int n);
`);
      await writeFile(join(root, 'core.c'), 'int base(void) { return 0; }');
      await writeFile(join(root, 'library.c'), '#include "api.h"\nint base(void); int twice(int n) { int sum=base(); for(int i=0;i<n;i++) sum+=2; return sum; }');
      await writeFile(join(root, 'main.c'), '#include "api.h"\n#include <stdio.h>\nint main(int argc, char **argv) { (void)argv; printf("%d\\n", twice(21)); return argc < 1; }');
      await writeFile(join(root, 'input.data'), 'training');
      const builder = new ProjectBuilder({ rootDir: root, toolchain, cpuFeatures: false,
        profile: 'release', lto: 'full', jobs: 2, scheduler: { adaptive: false, jobserver: false } });
      builder.addStaticLibrary('core', { sources: ['core.c'], pic: true });
      builder.addSharedLibrary('runtime', { sources: ['library.c'], dependencies: ['core'] });
      builder.addExecutable('train', { sources: ['main.c'], defines: { LIBRARY_CONSUMER: 1 }, dependencies: ['runtime'] });
      builder.setPGOTraining(['input.data'], { target: 'train' });
      const build = await builder.build({ pgo: true });
      assert.equal(build.configuration?.lto, 'full');
      assert.equal(build.configuration?.pgo, 'use');
      await verifyPgoProfiles(build);
      if (process.platform === 'win32') assert.ok(build.importLibraries?.runtime);
      const packaged = await prepareBinaryPackage({ build, rootDir: root, target: 'runtime', name: 'runtime-sdk',
        format: 'zip', requirePgo: true, outputDir: 'artifacts', logsDir: 'logs',
        files: [{ source: 'api.h', destination: 'include/api.h' }],
        validate: async ({ binary, importLibrary }) => {
          assert.equal(basename(binary), basename(build.outputs.runtime));
          if (process.platform === 'win32') assert.ok(importLibrary);
        } });
      assert.ok(packaged.archive.endsWith('.zip'));
      assert.equal((await readFile(packaged.archive)).subarray(0, 2).toString(), 'PK');
      const moved = join(root, 'relocated');
      await extract(packaged.archive, moved);
      // Neither the compiler output nor the temporary package staging may be used.
      await rename(build.buildDir, build.buildDir + '-hidden');
      const sdk = join(moved, 'runtime-sdk');
      const clientRoot = join(root, 'client'); await mkdir(clientRoot);
      await writeFile(join(clientRoot, 'main.c'), '#define LIBRARY_CONSUMER\n#include <api.h>\n#include <stdio.h>\nint main(void) { printf("%d\\n", twice(21)); return 0; }');
      const linkInput = join(sdk, basename(build.importLibraries?.runtime ?? build.outputs.runtime));
      const client = new ProjectBuilder({ rootDir: clientRoot, toolchain, cpuFeatures: false,
        includeDirs: [join(sdk, 'include')], libraries: [linkInput],
        linkFlags: process.platform === 'win32' ? [] : [`-Wl,-rpath,${sdk}`] });
      client.addExecutable('client', { sources: ['main.c'] });
      const linked = await client.build();
      const env = { ...process.env, PATH: `${sdk}${delimiter}${process.env.PATH ?? ''}` };
      assert.equal((await runProcess([linked.outputs.client], { cwd: clientRoot, env })).stdout.trim(), '42');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test('ZIP creation falls back to zip when tar lacks ZIP support', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clank zip fallback '));
  const originalPath = process.env.PATH;
  try {
    const bin = join(root, 'bin'), directory = join(root, 'sdk');
    await mkdir(bin); await mkdir(directory);
    await writeFile(join(bin, 'tar'), '#!/bin/sh\necho "tar: ZIP format unavailable" >&2\nexit 2\n', { mode: 0o755 });
    await writeFile(join(directory, 'api.h'), 'public header');
    process.env.PATH = `${bin}${delimiter}${originalPath ?? ''}`;
    const archive = join(root, 'sdk.zip');
    await archiveBinaryPackage(directory, archive, 'zip');
    assert.equal((await readFile(archive)).subarray(0, 2).toString(), 'PK');
  } finally {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  }
});

test('Windows SDK packages include the recorded import library', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clank windows sdk '));
  try {
    const binary = join(root, 'runtime.dll'), link = join(root, 'runtime.dll.a');
    const pe = Buffer.alloc(256); pe.write('MZ'); pe.writeUInt32LE(128, 60);
    pe.write('PE\0\0', 128); pe.writeUInt16LE(0x8664, 132);
    await writeFile(binary, pe); await writeFile(link, 'import library');
    const packaged = await prepareBinaryPackage({
      build: { outputs: { runtime: binary }, importLibraries: { runtime: link }, buildDir: root,
        arch: 'x64', targetPlatform: 'win32', toolchain: 'mingw',
        compiled: 0, linked: 1, reused: 0, durationMs: 1 },
      rootDir: root, target: 'runtime', name: 'windows-sdk', outputDir: 'artifacts', logsDir: 'logs',
      windowsRuntime: { toolchainDir: root, readImports: async () => [] },
      validate: async ({ importLibrary }) => assert.equal(await readFile(importLibrary!, 'utf8'), 'import library'),
    });
    const directory = join(root, 'unpacked'); await extract(packaged.archive, directory);
    assert.equal(await readFile(join(directory, 'windows-sdk/runtime.dll.a'), 'utf8'), 'import library');
  } finally { await rm(root, { recursive: true, force: true }); }
});
