import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import ProjectBuilder, { ARM_CPU_FEATURES, X86_CPU_FEATURES, CPU_FEATURE_ALIASES, cpuFeatureDefinitions,
  cpuFeaturesForTarget, cpuFeaturesHeader, getCrossCpuFeatures, getHostCpuFeatures, normalizeArchitecture, parseCpuFeatures, parseCli, detectToolchain } from '../index.ts';
import { createTest } from './test-runner.ts';
import getCpuFeatures, { hasCpuFeature } from '../cpu_arch.ts';
const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));

test('catalog covers all vendored x86 and ARM instruction feature fields', async () => {
  const fields = async (name: string) => {
    const text = await readFile(new URL(`../../modules/cpu_features/include/${name}`, import.meta.url), 'utf8');
    return [...text.split('typedef struct {')[1].split('}')[0].matchAll(/\bint\s+(\w+)\s*:\s*1\s*;/g)].map(match => match[1]);
  };
  assert.deepEqual(X86_CPU_FEATURES, await fields('cpuinfo_x86.h'));
  const arm = [...new Set([...(await fields('cpuinfo_aarch64.h')), ...(await fields('cpuinfo_arm.h')).filter(name => !name.startsWith('_'))])];
  assert.deepEqual(ARM_CPU_FEATURES, arm);
  const definitions = cpuFeatureDefinitions();
  assert.ok(Object.keys(definitions).length >= 200);
  assert.ok(Object.values(definitions).every(value => value === false));
  for (const alias of Object.keys(CPU_FEATURE_ALIASES)) assert.equal(typeof definitions[alias as keyof typeof definitions], 'boolean');
});

test('aliases distinguish SSE versions, FMA variants and foreign CPU families', () => {
  const x86 = cpuFeatureDefinitions({ architecture: 'x64', features: { sse: true, sse4_1: false,
    sse4_2: true, fma3: true, fma4: false, bmi1: true, avx512f: true, aes: true } });
  assert.equal(x86.CLANK_CPU_X86_SSE, true);
  assert.equal(x86.CLANK_CPU_X86_SSE41, false);
  assert.equal(x86.CLANK_CPU_X86_SSE42, true);
  assert.equal(x86.CLANK_CPU_X86_FMA, true);
  assert.equal(x86.CLANK_CPU_X86_FMA4, false);
  assert.equal(x86.CLANK_CPU_X86_BMI, true);
  assert.equal(x86.CLANK_CPU_X86_AVX512, true);
  assert.equal(x86.CLANK_CPU_ARM_AES, false);
  const arm = cpuFeatureDefinitions({ architecture: 'arm64', features: { asimd: true, sme2: true, aes: true, sve2: false } });
  assert.equal(arm.CLANK_CPU_ARM_NEON, true);
  assert.equal(arm.CLANK_CPU_ARM_SME2, true);
  assert.equal(arm.CLANK_CPU_ARM_SVE2, false);
  assert.equal(arm.CLANK_CPU_X86_AES, false);
  const header = cpuFeaturesHeader(arm);
  assert.match(header, /#define CLANK_CPU_ARM_NEON 1/);
  assert.match(header, /#define CLANK_CPU_X86_AES 0/);
  assert.match(header, /#ifndef CLANK_CPU_ARM_NEON/);
});

test('foreign destinations use assumed profiles and CLI switches override each other', async () => {
  const target = { architecture: normalizeArchitecture(process.arch), platform: process.platform };
  assert.deepEqual(await cpuFeaturesForTarget({ ...target, cross: true }), getCrossCpuFeatures(target.architecture));
  assert.deepEqual(await cpuFeaturesForTarget({ ...target, platform: process.platform === 'linux' ? 'darwin' : 'linux' }), getCrossCpuFeatures(target.architecture));
  const options = parseCli(['--no-cpu-features', '--cpu-features']);
  assert.notEqual(options, 'help');
  if (options !== 'help') assert.equal(options.cpuFeatures, true);
  const disabled = parseCli(['--no-cpu-features']);
  if (disabled !== 'help') assert.equal(disabled.cpuFeatures, false);
});

test('native protocol rejects incompatible data and gates VEX features on OS AVX support', () => {
  const value = { schema: 1, platform: process.platform, architecture: process.arch, features: { aes: true, avx: false, vaes: true } };
  const info = parseCpuFeatures(JSON.stringify(value), 'helper');
  if (process.arch === 'x64') assert.equal(info.features.vaes, false);
  assert.throws(() => parseCpuFeatures(JSON.stringify({ ...value, schema: 99 }), 'helper'), /Invalid/);
  assert.throws(() => parseCpuFeatures(JSON.stringify({ ...value, features: { aes: 1 } }), 'helper'), /Invalid/);
  assert.throws(() => parseCpuFeatures(JSON.stringify({ ...value, features: {} }), 'helper'), /Empty/);
});

test('native detector uses Bun FFI or the Node probe and caches the result', async () => {
  const first = await getHostCpuFeatures();
  assert.equal(first, await getHostCpuFeatures());
  assert.equal(first.platform, process.platform);
  assert.equal(first.architecture, process.arch);
  if (!process.versions.bun) assert.equal(first.source, 'helper');
  else if (process.platform !== 'win32') assert.equal(first.source, 'ffi');
  assert.ok(Object.isFrozen(first.features));
  const macros = await getCpuFeatures();
  assert.equal(await hasCpuFeature('CLANK_CPU_ARM_NEON'), macros.CLANK_CPU_ARM_NEON);
  assert.equal(await hasCpuFeature('CLANK_CPU_X86_SSE42'), macros.CLANK_CPU_X86_SSE42);
  await assert.rejects(hasCpuFeature('CLANK_CPU_X86_FMA2' as never), /Unknown CPU feature/);
});

let compiler = true;
try { detectToolchain('auto'); } catch { compiler = false; }
test('global macros work in C and C++, remain incremental and can be disabled or overridden', { skip: !compiler }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'clank cpu macros '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'feature.c'), `
#ifdef CLANK_CPU_ARM_NEON
#if !defined(CLANK_CPU_X86_SSE42) || !defined(CLANK_CPU_ARM_SME2)
#error Missing global CPU feature macros
#endif
#if CLANK_CPU_ARM_NEON != 0 && CLANK_CPU_ARM_NEON != 1
#error CPU macros must work in the C preprocessor without stdbool.h
#endif
#if defined(EXPECT_SME2) && CLANK_CPU_ARM_SME2 != EXPECT_SME2
#error User CPU feature override was ignored
#endif
int enabled(void) { return 1; }
#else
int enabled(void) { return 0; }
#endif
`);
  await writeFile(join(root, 'main.cpp'), `
extern "C" int enabled(void);
#ifdef CLANK_CPU_X86_SSE
constexpr bool injected = true;
static_assert(CLANK_CPU_ARM_AES == 0 || CLANK_CPU_ARM_AES == 1, "Boolean feature");
#else
constexpr bool injected = false;
#endif
int main() { return enabled() == injected ? injected : 7; }
`);
  const builder = new ProjectBuilder({ rootDir: root, jobs: 2 });
  builder.addExecutable('app', { sources: ['main.cpp', 'feature.c'] });
  const first = await builder.build();
  assert.equal(spawnSync(first.outputs.app).status, 1);
  const headerPath = join(first.buildDir, 'clank-cpu-features.h');
  const headerTime = (await stat(headerPath)).mtimeMs;
  const warm = await builder.build();
  assert.equal(warm.compiled, 0);
  assert.equal(warm.workers!.workersCreated, 0);
  assert.equal((await stat(headerPath)).mtimeMs, headerTime);
  // Tampering with the generated header is repaired before cache validation.
  await writeFile(headerPath, '#error corrupted generated header\n');
  assert.equal((await builder.build()).compiled, 0);
  const off = await builder.build({ cpuFeatures: false });
  assert.equal(spawnSync(off.outputs.app).status, 0);
  assert.equal(spawnSync((await builder.setCPUFeatures(true).build()).outputs.app).status, 1);
  assert.equal(spawnSync((await builder.setCPUFeatures(false).build()).outputs.app).status, 0);
  const override = new ProjectBuilder({ rootDir: root, defines: { CLANK_CPU_ARM_SME2: true, EXPECT_SME2: 1 }, jobs: 2 });
  override.addExecutable('app', { sources: ['main.cpp', 'feature.c'] });
  await override.build();
  const commands = JSON.parse(await readFile(join(first.buildDir, 'compile_commands.json'), 'utf8'));
  assert.ok(commands.every((command: { arguments: string[] }) => command.arguments.some(arg => arg.endsWith('CLANK_CPU_ARM_SME2=1'))));
});
