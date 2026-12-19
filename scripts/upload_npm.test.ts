import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts/upload_npm.ts');

function run(argv: string[], cwd: string): string {
  const result = Bun.spawnSync(argv, { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(result.stdout.toString() + result.stderr.toString());
  return result.stdout.toString();
}

test('help and invalid options do not start a build or publication', () => {
  const help = run([process.execPath, script, '--help'], tmpdir());
  expect(help).toContain('--build-only');
  expect(help).not.toContain('Building clank-builder');
  const invalid = Bun.spawnSync([process.execPath, script, '--dry-rnu'], { cwd: tmpdir() });
  expect(invalid.exitCode).not.toBe(0);
  expect(invalid.stdout.toString()).not.toContain('Building clank-builder');
});

test('packed library preserves the API and types and supports consumer tree shaking', async () => {
  const consumer = await mkdtemp(join(tmpdir(), 'clank npm consumer '));
  try {
    const preview = run([process.execPath, script, '--dry-run'], consumer);
    expect(preview).toContain('Total files: 22');
    const archive = join(consumer, 'clank.tgz');
    run([process.execPath, 'pm', 'pack', '--filename', archive, '--ignore-scripts'], join(root, 'dist'));
    const library = join(consumer, 'node_modules/clank-builder');
    await mkdir(library, { recursive: true });
    run(['tar', '-xzf', archive, '--strip-components=1', '-C', library], consumer);
    expect((await readdir(library)).sort()).toEqual(['LICENSE', 'README.md', 'index.d.ts', 'index.js', 'native', 'package.json']);
    const manifest = JSON.parse(await readFile(join(library, 'package.json'), 'utf8'));
    expect(manifest.scripts).toBeUndefined();
    expect(manifest.devDependencies).toBeUndefined();
    expect(manifest.dependencies['@types/node']).toBeTruthy();

    // Supply the package's declared type dependency offline, without development tools.
    await mkdir(join(consumer, 'node_modules/@types'), { recursive: true });
    for (const dependency of ['@types/node', 'undici-types']) {
      await cp(join(root, 'node_modules', dependency), join(consumer, 'node_modules', dependency), { recursive: true });
    }
    await writeFile(join(consumer, 'package.json'), '{"type":"module"}\n');
    await writeFile(join(consumer, 'consumer.ts'), `
import ProjectBuilder, { ProjectBuilder as Named, sourceTree, runBuildCli,
  getCpuFeatures, getCrossCpuFeatures, hasCpuFeature, buildPath, type CpuFeatureOverrides,
  prepareNpmPackage, publishNpmPackage, type NpmPackageOptions,
  type ProjectSettings, type BuildResult, type Definitions } from 'clank-builder';
const definitions: Definitions = { FEATURE: 1 };
const settings: ProjectSettings = { defines: definitions };
const builder: ProjectBuilder = new Named(settings);
builder.addExecutable('app', { sources: [sourceTree('src')] });
builder.addStaticLibrary('zig-helper', { sources: ['helper.zig'], zigFlags: ['-O', 'ReleaseSafe'],
  zigModules: { values: 'values.zig' }, zigInputs: ['resource.txt'] });
const result: BuildResult | undefined = await runBuildCli(builder, 'app', ['--help']);
void result;
const cpuFeatures = await getCpuFeatures();
const neon: boolean = cpuFeatures.CLANK_CPU_ARM_NEON;
const avx: boolean = await hasCpuFeature('CLANK_CPU_X86_AVX2');
void neon; void avx;
const crossProfile: CpuFeatureOverrides = { CLANK_CPU_X86_AVX2: false };
const assumed: boolean = getCrossCpuFeatures('x64', crossProfile).CLANK_CPU_X86_AVX2;
const crossSettings: ProjectSettings = { crossCpuFeatures: crossProfile };
builder.addCrossTarget('x86_64-linux-musl', { crossCpuFeatures: crossProfile });
void assumed; void crossSettings;
builder.addConfigureHeader({ name: 'config', output: buildPath('include/config.h'),
  configure: async checks => ({ HAVE_STDINT: await checks.hasHeader('stdint.h') }) });
builder.addHostExecutable('generator', { sources: ['generator.c'] });
builder.addGenerator({ name: 'generated', tool: { target: 'generator' }, inputs: ['schema.txt'],
  outputs: [buildPath('generated.c')], args: ctx => [ctx.inputs[0], ctx.outputs[0]] });
const npmOptions: NpmPackageOptions = { name: 'example-native', version: '1.0.0', scriptUrl: import.meta.url };
void npmOptions; void prepareNpmPackage; void publishNpmPackage;
`);
    run(['node', join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict',
      '--target', 'ES2022', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', 'consumer.ts'], consumer);

    await writeFile(join(consumer, 'consumer.mjs'), `
import assert from 'node:assert/strict';
import * as library from 'clank-builder';
import * as source from ${JSON.stringify(pathToFileURL(join(root, 'build/index.ts')).href)};
assert.deepEqual(Object.keys(library).sort(), Object.keys(source).sort());
assert.equal(library.default, library.ProjectBuilder);
assert.equal(new library.ProjectBuilder().projectRoot(), process.cwd());
assert.deepEqual(library.parseCli(['--release']), source.parseCli(['--release']));
assert.deepEqual(library.sourceTree('src'), source.sourceTree('src'));
assert.equal(library.stableHash('test'), source.stableHash('test'));
const cpu = await library.getHostCpuFeatures();
assert.equal(cpu.architecture, process.arch);
assert.equal(cpu.platform, process.platform);
if (!process.versions.bun) assert.equal(cpu.source, 'helper');
else if (process.platform !== 'win32') assert.equal(cpu.source, 'ffi');
assert.equal(typeof library.cpuFeatureDefinitions(cpu).CLANK_CPU_ARM_NEON, 'boolean');
assert.equal(await library.hasCpuFeature('CLANK_CPU_X86_AVX2'), (await library.getCpuFeatures()).CLANK_CPU_X86_AVX2);
assert.equal(library.getCrossCpuFeatures('x64').CLANK_CPU_X86_AVX2, true);
assert.equal(library.getCrossCpuFeatures('x64', { CLANK_CPU_X86_SSE42: false }).CLANK_CPU_X86_SSE4_2, false);
assert.equal(library.getCrossCpuFeatures('arm64').CLANK_CPU_ARM_NEON, true);

const pool = new library.WorkerPool(2);
try {
  const commands = await Promise.all([1, 2, 3].map(value => pool.run({
    argv: [process.execPath, '-e', 'console.log(' + value + ')'], cwd: process.cwd()
  })));
  assert.deepEqual(commands.map(result => result.stdout.trim()), ['1', '2', '3']);
  assert.equal(pool.report.workersCreated, 2);
  assert.equal(pool.report.peakActive, 2);
  assert.equal(new Set(commands.map(result => result.workerId)).size, 2);
} finally { await pool.close(); }
const fs = await import('node:fs/promises');
const path = await import('node:path');
const project = path.join(process.cwd(), 'native-' + (process.versions.bun ? 'bun' : 'node'));
await fs.mkdir(project, { recursive: true });
await fs.writeFile(path.join(project, 'helper.zig'), 'export fn from_zig() c_int { return 42; }');
const builder = new library.ProjectBuilder({ rootDir: project, cpuFeatures: false, jobs: 2,
  includeDirs: [library.buildPath('include')] });
builder.addConfigureHeader({ name: 'config', output: library.buildPath('include/config.h'),
  configure: async checks => ({ HAVE_STDINT: await checks.hasHeader('stdint.h') }) });
builder.addGenerator({ name: 'generate', tool: process.execPath, inputs: [], outputs: [library.buildPath('generated.c')],
  args: ctx => ['-e', 'require("node:fs").writeFileSync(process.argv[1], "#include <config.h>" + String.fromCharCode(10) + "int generated(void) { return HAVE_STDINT; }")', ctx.outputs[0]] });
builder.addStaticLibrary('generated', { sources: [library.buildPath('generated.c'), 'helper.zig'], tasks: ['config', 'generate'] });
const cold = await builder.build();
assert.equal(cold.compiled, 2);
const warm = await builder.build();
assert.equal(warm.workers.completedCommands, 0);
const npmRoot = path.join(process.cwd(), 'publish-' + (process.versions.bun ? 'bun' : 'node'));
for (const os of ['windows', 'linux', 'macos']) for (const arch of ['x86_64', 'arm64']) {
  const directory = path.join(npmRoot, 'npm', os + '_' + arch);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, os === 'windows' ? 'test.exe' : 'test'), 'fixture');
}
const urls = await import('node:url');
const prepared = await library.prepareNpmPackage({ name: 'test', version: '1.0.0',
  scriptUrl: urls.pathToFileURL(path.join(npmRoot, 'publish.ts')) });
assert.equal(prepared.platforms.length, 6);
// Installation helpers must remain self-contained after minification/bundling.
await library.runProcess([process.execPath, path.join(prepared.directory, 'install.cjs')], { cwd: process.cwd() });
assert.equal((await fs.readdir(path.join(prepared.directory, 'npm'))).length, 1);
console.log('packed library OK');
`);
    for (const runtime of ['node', process.execPath]) {
      expect(run([runtime, '--experimental-strip-types', 'consumer.mjs'], consumer).trim().endsWith('packed library OK')).toBe(true);
    }

    const entry = join(consumer, 'tree-shaking.ts');
    await writeFile(entry, `import { partition } from 'clank-builder';
console.log(JSON.stringify(partition([1, 2, 3], value => value > 1)));\n`);
    const bundle = await Bun.build({ entrypoints: [entry], target: 'node', format: 'esm', minify: true });
    expect(bundle.success).toBe(true);
    expect(bundle.outputs).toHaveLength(1);
    const code = await bundle.outputs[0].text();
    expect(code.length).toBeLessThan(5000);
    await writeFile(join(consumer, 'tree-shaken.mjs'), code);
    expect(run(['node', 'tree-shaken.mjs'], consumer).trim()).toBe('{"match":[2,3],"others":[1]}');
  } finally {
    await rm(consumer, { recursive: true, force: true });
  }
}, 120_000);
