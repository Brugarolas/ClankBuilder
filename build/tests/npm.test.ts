import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTest } from './test-runner.ts';
import { prepareNpmPackage, type NpmPackageOptions } from '../npm.ts';
import { arch, normalizeArchitecture } from '../arch.ts';
import { createNpmRuntime, normalizeNpmOperatingSystem } from '../src/npm-runtime.ts';
import { runProcess } from '../src/process.ts';

const nodeRequire = createRequire(import.meta.url);
const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));
const source = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '../npm.ts')).href;
const platforms = ['linux_arm64', 'linux_x86_64', 'macos_arm64', 'macos_x86_64', 'windows_arm64', 'windows_x86_64'];

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'clank npm binaries ')));
  const scripts = join(root, 'release scripts');
  const script = join(scripts, 'publish.ts');
  for (const platform of platforms) {
    const directory = join(scripts, 'npm', platform);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, platform.startsWith('windows_') ? 'tiny-test.exe' : 'tiny-test'), platform, { mode: 0o644 });
    await writeFile(join(directory, 'resource.txt'), `resource:${platform}`);
  }
  await writeFile(join(scripts, 'README.md'), 'Native test package\n');
  await writeFile(join(scripts, 'LICENSE'), 'Test license\n');
  const options: NpmPackageOptions = { name: '@clank-tests/tiny-test', version: '1.2.3-test.1', scriptUrl: pathToFileURL(script) };
  return { root, scripts, script, options };
}

test('NPM packages include every supplied platform and resolve npm/ beside the executing script', async t => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const prepared = await prepareNpmPackage({ ...f.options, license: 'ISC', description: 'Native fixture' });
  assert.deepEqual([...prepared.platforms].sort(), platforms);
  assert.equal(prepared.command, 'tiny-test');
  assert.equal(prepared.directory, join(f.scripts, 'dist-npm'));
  assert.deepEqual((await readdir(join(prepared.directory, 'npm'))).sort(), platforms);
  const manifest = JSON.parse(await readFile(join(prepared.directory, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.bin, { 'tiny-test': 'bin/cli.cjs' });
  assert.equal(manifest.scripts.postinstall, 'node install.cjs');
  assert.equal(manifest.description, 'Native fixture');
  assert.equal(manifest.dependencies, undefined);
  assert.equal(await readFile(join(prepared.directory, 'LICENSE'), 'utf8'), 'Test license\n');
  for (const platform of platforms) {
    assert.equal(await readFile(join(prepared.directory, 'npm', platform, 'resource.txt'), 'utf8'), `resource:${platform}`);
    assert.equal((await readdir(join(f.scripts, 'npm', platform))).length, 2);
  }
  // Default detection must use argv[1], even when launched from another cwd.
  await writeFile(f.script, `import { prepareNpmPackage } from ${JSON.stringify(source)};
const result = await prepareNpmPackage({ name: 'tiny-test', version: '1.0.0' });
console.log(JSON.stringify(result));\n`);
  const result = await runProcess([process.execPath, '--experimental-strip-types', f.script], { cwd: f.root });
  assert.equal(JSON.parse(result.stdout).directory, prepared.directory);
});

test('installation selects all six OS/architecture pairs and removes only other packaged platforms', async t => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const prepared = await prepareNpmPackage(f.options);
  for (const platform of platforms) {
    const installed = join(f.root, `installed-${platform}`);
    await cp(prepared.directory, installed, { recursive: true });
    const runtime = createNpmRuntime(nodeRequire, installed, normalizeArchitecture, normalizeNpmOperatingSystem);
    const [os, cpu] = platform.split(/_(.*)/s);
    const nodeOS = os === 'macos' ? 'darwin' : os === 'windows' ? 'win32' : os;
    const nodeCPU = cpu === 'x86_64' ? 'x64' : cpu;
    const binary = runtime.select(nodeOS, nodeCPU).executable;
    assert.equal(runtime.select(nodeOS, nodeCPU).key, platform);
    runtime.install(nodeOS, nodeCPU);
    runtime.install(nodeOS, nodeCPU); // npm rebuild is idempotent.
    assert.deepEqual(await readdir(join(installed, 'npm')), [platform]);
    assert.equal(await readFile(join(dirname(binary), 'resource.txt'), 'utf8'), `resource:${platform}`);
    if (os !== 'windows') assert.notEqual((await lstat(binary)).mode & 0o111, 0);
  }
  const runtime = createNpmRuntime(nodeRequire, prepared.directory, normalizeArchitecture, normalizeNpmOperatingSystem);
  assert.throws(() => runtime.install('linux', 'riscv64'), /no binary for linux_riscv64/);
  assert.deepEqual((await readdir(join(prepared.directory, 'npm'))).sort(), platforms, 'unsupported hosts cannot prune binaries');
});

test('packaging validates artifacts, aliases and output ownership before changing existing packages', async t => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  for (const override of [{ name: '../unsafe' }, { version: '01.0.0' }, { version: '1.0.0-01' }, { command: '../unsafe' }, { binary: 'bad/path' }]) {
    await assert.rejects(() => prepareNpmPackage({ ...f.options, ...override }), /Invalid NPM/);
  }
  for (const outputDir of ['.', 'npm', 'npm/inside', '..']) {
    await assert.rejects(() => prepareNpmPackage({ ...f.options, outputDir }), /output directory must be separate/);
  }
  const prepared = await prepareNpmPackage(f.options);
  await rm(join(f.scripts, 'npm/linux_arm64/tiny-test'));
  await assert.rejects(() => prepareNpmPackage(f.options), /Missing executable/);
  assert.deepEqual((await readdir(join(prepared.directory, 'npm'))).sort(), platforms);
  await writeFile(join(f.scripts, 'npm/linux_arm64/tiny-test'), 'restored');
  await mkdir(join(f.scripts, 'unmanaged'));
  await assert.rejects(() => prepareNpmPackage({ ...f.options, outputDir: 'unmanaged' }), /unmanaged/);
  await cp(join(f.scripts, 'npm/macos_arm64'), join(f.scripts, 'npm/darwin_aarch64'), { recursive: true });
  await assert.rejects(() => prepareNpmPackage(f.options), /Duplicate NPM platform/);
  await rm(join(f.scripts, 'npm/darwin_aarch64'), { recursive: true });
  const extra = join(f.scripts, 'npm/linux_riscv64');
  await mkdir(extra);
  await writeFile(join(extra, 'tiny-test'), 'riscv64');
  assert.equal((await prepareNpmPackage(f.options)).platforms.includes('linux_riscv64'), true);
  if (process.platform !== 'win32') {
    await symlink('/etc/hosts', join(extra, 'external'));
    await assert.rejects(() => prepareNpmPackage(f.options), /not symlinks/);
  }
});

test('publish invokes ordinary npm with intact arguments, config cwd and failure propagation', async t => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const cli = join(f.root, 'npm-cli.js');
  await writeFile(cli, `const fs = require('node:fs');
fs.writeFileSync(process.env.CLANK_NPM_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));
process.exitCode = Number(process.env.CLANK_NPM_EXIT || 0);\n`);
  const capture = join(f.root, 'capture.json');
  await writeFile(f.script, `import { publishNpmPackage } from ${JSON.stringify(source)};
await publishNpmPackage({ name: 'tiny-test', version: '1.0.0' },
 { dryRun: true, access: 'public', tag: 'next', registry: 'https://registry.example.test/path with spaces', provenance: true });\n`);
  const env = { ...process.env, npm_execpath: cli, CLANK_NPM_CAPTURE: capture };
  await runProcess([process.execPath, '--experimental-strip-types', f.script], { cwd: f.root, env });
  const command = JSON.parse(await readFile(capture, 'utf8'));
  assert.deepEqual(command, { cwd: f.scripts, args: ['publish', join(f.scripts, 'dist-npm'), '--dry-run',
    '--access', 'public', '--tag', 'next', '--registry', 'https://registry.example.test/path with spaces', '--provenance'] });
  await assert.rejects(() => runProcess([process.execPath, '--experimental-strip-types', f.script], {
    cwd: f.root, env: { ...env, CLANK_NPM_EXIT: '19' },
  }), /npm publish failed \(exit 19\)/);
});

const nativeIntegration = process.platform !== 'win32' && spawnSync('cc', ['--version']).status === 0;
test('npm pack and global install expose a real native command with arguments, cwd, environment and exit status', {
  skip: !nativeIntegration,
}, async t => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const cFile = join(f.root, 'native.c');
  await writeFile(cFile, `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "--exit") == 0) return 37;
  if (argc > 1 && strcmp(argv[1], "--wait") == 0) { puts("ready"); fflush(stdout); while (1) sleep(60); }
  char cwd[4096]; if (getcwd(cwd, sizeof(cwd))) puts(cwd);
  const char *env = getenv("CLANK_NATIVE_TEST"); if (env) puts(env);
  for (int i = 1; i < argc; ++i) puts(argv[i]);
  return 0;
}\n`);
  const hostOS = normalizeNpmOperatingSystem(process.platform)!;
  const hostArch = arch();
  const host = `${hostOS}_${hostArch === 'x64' ? 'x86_64' : hostArch}`;
  const binary = join(f.scripts, 'npm', host, 'tiny-test');
  await runProcess(['cc', cFile, '-o', binary], { cwd: f.root });
  const prepared = await prepareNpmPackage({ ...f.options, name: 'clank-native-test', command: 'tiny-test' });
  const npm = process.env.npm_execpath?.endsWith('npm-cli.js')
    ? ['node', process.env.npm_execpath] : ['npm'];
  const env = { ...process.env, npm_config_cache: join(f.root, 'npm-cache'), npm_config_offline: 'true' };
  const packed = await runProcess([...npm, 'pack', '--json', '--ignore-scripts'], { cwd: prepared.directory, env });
  const packageInfo = JSON.parse(packed.stdout)[0];
  for (const platform of platforms) {
    assert(packageInfo.files.some((file: { path: string }) => file.path.startsWith(`npm/${platform}/`)));
  }
  const archive = join(prepared.directory, packageInfo.filename);
  const prefix = join(f.root, 'global prefix with spaces');
  await runProcess([...npm, 'install', '--global', archive, '--prefix', prefix, '--offline', '--no-audit', '--no-fund', '--ignore-scripts=false'], { cwd: f.root, env });
  const installed = join(prefix, 'lib/node_modules/clank-native-test');
  assert.deepEqual(await readdir(join(installed, 'npm')), [host]);
  assert.deepEqual((await readdir(join(f.scripts, 'npm'))).sort(), platforms);
  const executable = join(prefix, 'bin', 'tiny-test');
  const args = ['argument with spaces', '--option=value', '$(literal); *'];
  const result = await runProcess([executable, ...args], { cwd: f.root, env: { ...env, CLANK_NATIVE_TEST: 'inherited environment' } });
  assert.deepEqual(result.stdout.trim().split('\n'), [f.root, 'inherited environment', ...args]);
  await assert.rejects(() => runProcess([executable, '--exit'], { cwd: f.root }), /exit 37/);
  const child = spawn(executable, ['--wait'], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await new Promise<void>((yes, no) => {
    child.once('error', no);
    child.stdout.once('data', () => { child.kill('SIGTERM'); });
    child.once('exit', (_code, signal) => { try { assert.equal(signal, 'SIGTERM'); yes(); } catch (error) { no(error); } });
  });
  // Disabling install scripts still leaves a functional launcher (no pruning).
  const local = join(f.root, 'local consumer');
  await mkdir(local);
  await writeFile(join(local, 'package.json'), '{"private":true}\n');
  await runProcess([...npm, 'install', archive, '--prefix', local, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: f.root, env });
  assert.equal((await readdir(join(local, 'node_modules/clank-native-test/npm'))).length, 6);
  assert.match((await runProcess([join(local, 'node_modules/.bin/tiny-test'), 'local'], { cwd: local })).stdout, /local\n$/);
});
