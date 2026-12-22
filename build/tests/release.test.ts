import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { normalizeArchitecture } from '../arch.ts';
import { prepareBinaryPackage, verifyPgoProfiles, sha256File } from '../release.ts';
import { inspectBinaryHeader, verifyBinary } from '../src/binary.ts';
import { validateBinary } from '../src/binary-validation.ts';
import { bundleWindowsRuntime, parseWindowsImports } from '../src/windows-runtime.ts';
import { runProcess } from '../src/process.ts';
import type { BuildResult } from '../src/types.ts';
import ProjectBuilder from '../main-builder.ts';
import { createTest } from './test-runner.ts';
const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));

async function fixture(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'clank release spaces '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function pe(architecture: 'x64' | 'arm64' = 'x64'): Buffer {
  const data = Buffer.alloc(256);
  data.write('MZ'); data.writeUInt32LE(128, 60); data.write('PE\0\0', 128);
  data.writeUInt16LE(architecture === 'x64' ? 0x8664 : 0xaa64, 132);
  return data;
}

function result(root: string, profileFiles: readonly string[] = []): BuildResult {
  return { outputs: { app: process.execPath }, buildDir: join(root, 'build'),
    arch: normalizeArchitecture(process.arch), targetPlatform: process.platform,
    compiled: 0, reused: 1, linked: 0, durationMs: 1, toolchain: 'clang',
    configuration: { profile: 'release', lto: 'full', pgo: 'use', profileFiles } };
}

test('executable inspection validates PE, ELF and Mach-O independently of the host', async t => {
  const root = await fixture(t);
  assert.deepEqual(inspectBinaryHeader(pe()), { platform: 'win32', architecture: 'x64' });
  assert.equal(inspectBinaryHeader(pe('arm64')).architecture, 'arm64');
  const elf = Buffer.alloc(64); elf.set([0x7f, 69, 76, 70, 2, 1]); elf.writeUInt16LE(183, 18);
  assert.deepEqual(inspectBinaryHeader(elf), { platform: 'linux', architecture: 'arm64' });
  elf[5] = 2; elf.writeUInt16BE(62, 18);
  assert.equal(inspectBinaryHeader(elf).architecture, 'x64');
  const macho = Buffer.alloc(32); macho.writeUInt32LE(0xfeedfacf); macho.writeUInt32LE(0x100000c, 4);
  assert.deepEqual(inspectBinaryHeader(macho), { platform: 'darwin', architecture: 'arm64' });
  const invalid = pe(); invalid.writeUInt32LE(0xffffffff, 60);
  for (const data of [invalid, Buffer.alloc(2), Buffer.alloc(100)]) assert.throws(() => inspectBinaryHeader(data), /signature|header/);
  const file = join(root, 'wrong.exe'); await writeFile(file, pe('arm64'));
  await assert.rejects(verifyBinary(file, 'win32', 'x64'), /expected win32\/x64/);
  await assert.rejects(verifyBinary(file, 'linux', 'arm64'), /expected linux\/arm64/);
});

test('PGO packaging checks the recorded cache/custom paths and rejects missing or empty profiles', async t => {
  const root = await fixture(t);
  const profile = join(root, 'custom-cache', 'merged.profdata');
  await mkdir(join(root, 'custom-cache'));
  const build = result(root, [profile]);
  await assert.rejects(verifyPgoProfiles(build), /Missing or empty.*custom-cache/);
  await writeFile(profile, '');
  await assert.rejects(verifyPgoProfiles(build), /Missing or empty/);
  await writeFile(profile, 'profile');
  await verifyPgoProfiles(build);
  await assert.rejects(verifyPgoProfiles(result(root)), /recorded PGO/);
  await assert.rejects(verifyPgoProfiles({ ...build, configuration: { ...build.configuration!, pgo: 'generate' } }), /profile-use/);
});

test('validation captures failures, output assertions and timeouts and still runs subsequent checks', async t => {
  const root = await fixture(t);
  const checks = [
    { name: 'failure', args: ['-e', 'console.error("expected failure"); process.exit(7)'] },
    { name: 'missing native execution', args: ['-e', 'console.error("compiled=0")'], stderr: [/compiled=[1-9]/] },
    { name: 'hang', args: ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'] },
    { name: 'last check', args: ['-e', 'console.log("success")'], stdout: [/success/], logFile: 'last.txt' },
  ];
  await assert.rejects(validateBinary({ executable: process.execPath, checks, rootDir: root,
    logsDir: root, timeoutMs: 1500 }), /failure, missing native execution, hang/);
  const results = JSON.parse(await readFile(join(root, 'tests.json'), 'utf8'));
  assert.equal(results.length, 4);
  assert.equal(results[0].code, 7);
  assert.match(results[0].stderr, /expected failure/);
  assert.match(results[1].error, /Missing expected output/);
  assert.equal(results[2].code, null);
  assert.equal(results[3].error, undefined);
  assert.equal(await readFile(join(root, 'last.txt'), 'utf8'), 'success\n');
});

test('Windows runtime bundling recurses, deduplicates, includes notices and rejects missing/wrong DLLs', async t => {
  const root = await fixture(t);
  const toolchainDir = join(root, 'toolchain', 'bin'), systemDir = join(root, 'system');
  const directory = join(root, 'package');
  for (const dir of [toolchainDir, systemDir, directory]) await mkdir(dir, { recursive: true });
  const executable = join(directory, 'app.exe');
  await writeFile(executable, pe());
  for (const name of ['first.dll', 'second.dll']) await writeFile(join(toolchainDir, name), pe());
  await writeFile(join(systemDir, 'kernel32.dll'), 'system');
  await writeFile(join(root, 'toolchain', 'LICENSE.txt'), 'runtime license');
  const inspected: string[] = [];
  const readImports = async (file: string): Promise<string[]> => {
    const name = basename(file); inspected.push(name);
    return name === 'app.exe' ? ['first.dll', 'kernel32.dll', 'api-ms-win-core-test.dll'] :
      name === 'first.dll' ? ['second.dll', 'FIRST.dll'] : [];
  };
  const options = { toolchainDir, systemDir, architecture: 'x64' as const, readImports };
  assert.equal((await bundleWindowsRuntime(executable, options)).length, 2);
  assert.deepEqual(inspected, ['app.exe', 'first.dll', 'second.dll']);
  assert.equal(await readFile(join(directory, 'licenses/toolchain/LICENSE.txt'), 'utf8'), 'runtime license');
  await assert.rejects(bundleWindowsRuntime(executable, { ...options, readImports: async () => ['missing.dll'] }), /Missing runtime dependency/);
  await writeFile(join(toolchainDir, 'wrong.dll'), pe('arm64'));
  await assert.rejects(bundleWindowsRuntime(executable, { ...options, readImports: async () => ['wrong.dll'] }), /Wrong executable architecture/);
  await assert.rejects(bundleWindowsRuntime(executable, { ...options, readImports: async () => ['../escape.dll'] }), /Invalid runtime DLL/);
  assert.deepEqual(parseWindowsImports(' Name: first.dll\n  DLL Name: second.DLL\n Name: unrelated.exe\n'), ['first.dll', 'second.DLL']);
});

test('packages the validated executable with licenses, metadata, permissions and a matching checksum', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'main.c'), '#include <stdio.h>\nint main(void) { puts("packaged success"); return 0; }\n');
  const builder = new ProjectBuilder({ rootDir: root, cpuFeatures: false, profile: 'release' });
  builder.addExecutable('app', { sources: ['main.c'] });
  const build = await builder.build();
  await writeFile(join(root, 'LICENSE'), 'project license');
  const options = { build, target: 'app', name: 'app-native', rootDir: root,
    outputDir: 'artifacts', logsDir: 'logs', files: [{ source: 'LICENSE', destination: 'LICENSE' }],
    metadata: { project: 'fixture', binary_sha256: 'cannot override actual hash' },
    validate: async ({ executable, logsDir, env }: { executable: string; logsDir: string; env: NodeJS.ProcessEnv }) => {
      await validateBinary({ executable, logsDir, env, rootDir: root,
        checks: [{ name: 'packaged runtime', args: [], stdout: [/packaged success/] }] });
      return { tests_passed: 1 };
    } };
  const prepared = await prepareBinaryPackage(options);
  const contents = (await runProcess(['tar', '-tf', prepared.archive], { cwd: root })).stdout;
  assert.doesNotMatch(contents, /(?:^|\/)\._/m, 'archives must not contain macOS metadata sidecars');
  assert.equal(await readFile(prepared.checksum, 'utf8'), `${await sha256File(prepared.archive)}  ${basename(prepared.archive)}\n`);
  assert.equal(prepared.metadata.binary_sha256, await sha256File(build.outputs.app));
  const extract = join(root, 'extract'); await mkdir(extract);
  await runProcess(['tar', '-xf', prepared.archive, '-C', extract], { cwd: root });
  const directory = join(extract, 'app-native');
  const info = JSON.parse(await readFile(join(directory, 'build-info.json'), 'utf8'));
  assert.equal(info.tests_passed, 1); assert.equal(info.project, 'fixture');
  assert.equal(await readFile(join(directory, 'LICENSE'), 'utf8'), 'project license');
  const extracted = join(directory, basename(build.outputs.app));
  if (process.platform !== 'win32') assert.equal((await stat(extracted)).mode & 0o111, 0o111);
  assert.match((await runProcess([extracted], { cwd: root })).stdout, /packaged success/);
  assert.deepEqual((await readdir(join(root, 'artifacts'))).sort(), [basename(prepared.archive), basename(prepared.checksum)].sort());
  // Failed validation leaves neither a new archive nor temporary staging behind.
  await assert.rejects(prepareBinaryPackage({ ...options, name: 'failed', validate: async () => { throw new Error('test gate failed'); } }), /test gate failed/);
  assert.equal((await readdir(join(root, 'artifacts'))).length, 2);
  await assert.rejects(prepareBinaryPackage({ ...options, build: { ...options.build, dryRun: true } }), /dry-run/);
  await assert.rejects(prepareBinaryPackage({ ...options, files: [{ source: 'LICENSE', destination: '../escape' }] }), /Invalid.*destination/);
});

test('Windows packages use a real ZIP archive and isolate the validation PATH', { skip: process.platform === 'linux' }, async t => {
  const root = await fixture(t);
  const exe = join(root, 'app.exe'); await writeFile(exe, pe());
  const build = { ...result(root), arch: 'x64' as const, targetPlatform: 'win32' as const, outputs: { app: exe } };
  const prepared = await prepareBinaryPackage({ build, target: 'app', name: 'app-windows', rootDir: root,
    outputDir: 'artifacts', logsDir: 'logs',
    windowsRuntime: { toolchainDir: root, readImports: async () => [] },
    validate: async ({ env, directory }) => {
      assert(env.PATH!.startsWith(directory));
      assert(!Object.keys(env).some(key => key !== 'PATH' && key.toLowerCase() === 'path'));
    } });
  const zip = await readFile(prepared.archive);
  assert.equal(zip.subarray(0, 2).toString(), 'PK');
  assert.match((await runProcess(['tar', '-tf', prepared.archive], { cwd: root })).stdout, /app-windows\/app.exe/);
});
