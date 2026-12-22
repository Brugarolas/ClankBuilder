import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ProjectBuilder, { getCrossCpuFeatures, cpuFeaturesForTarget, getCpuFeatures, cpuFeatureDefinitions,
  detectToolchain, normalizeArchitecture, type CpuFeatureOverrides } from '../index.ts';
import { createTest } from './test-runner.ts';
const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));

test('cross x86_64 defaults include AES, every SSE, AVX, AVX2, BMI and FMA3', () => {
  const cpu = getCrossCpuFeatures('x64');
  for (const suffix of ['AES', 'SSE', 'SSE2', 'SSE3', 'SSSE3', 'SSE4_1', 'SSE41', 'SSE4_2', 'SSE42',
    'SSE4A', 'AVX', 'AVX2', 'BMI', 'BMI1', 'BMI2', 'FMA', 'FMA3']) {
    assert.equal(cpu[`CLANK_CPU_X86_${suffix}` as keyof typeof cpu], true, suffix);
  }
  assert.equal(cpu.CLANK_CPU_X86_VAES, false);
  assert.equal(cpu.CLANK_CPU_X86_FMA4, false);
  for (const [name, enabled] of Object.entries(cpu)) {
    if (name.startsWith('CLANK_CPU_ARM_') || name.startsWith('CLANK_CPU_X86_AVX512')) assert.equal(enabled, false, name);
  }
});

test('ARM cross defaults enable AES and NEON without SVE or SME on 32/64-bit ARM', () => {
  for (const architecture of ['arm', 'arm64'] as const) {
    const cpu = getCrossCpuFeatures(architecture);
    assert.equal(cpu.CLANK_CPU_ARM_AES, true);
    assert.equal(cpu.CLANK_CPU_ARM_NEON, true);
    assert.equal(cpu.CLANK_CPU_ARM_ASIMD, true);
    for (const [name, enabled] of Object.entries(cpu)) {
      if (name.startsWith('CLANK_CPU_X86_') || /^CLANK_CPU_ARM_(SVE|SME)/.test(name)) assert.equal(enabled, false, name);
    }
  }
  assert.deepEqual(getCrossCpuFeatures('riscv64'), cpuFeatureDefinitions());
});

test('editable cross profiles synchronize aliases, layer predictably and reject mistakes', async () => {
  const project: CpuFeatureOverrides = { CLANK_CPU_X86_BMI: false, CLANK_CPU_X86_SSE42: false,
    CLANK_CPU_X86_AVX2: false, CLANK_CPU_ARM_AES: false };
  const build: CpuFeatureOverrides = { CLANK_CPU_X86_BMI1: true };
  const cpu = getCrossCpuFeatures('x64', project, build);
  assert.equal(cpu.CLANK_CPU_X86_BMI, true);
  assert.equal(cpu.CLANK_CPU_X86_BMI1, true);
  assert.equal(cpu.CLANK_CPU_X86_SSE4_2, false);
  assert.equal(cpu.CLANK_CPU_X86_SSE42, false);
  assert.equal(cpu.CLANK_CPU_X86_AVX2, false);
  assert.equal(cpu.CLANK_CPU_ARM_AES, false);
  assert.equal(getCrossCpuFeatures('arm64', project).CLANK_CPU_ARM_AES, false);
  const arm = getCrossCpuFeatures('arm64', { CLANK_CPU_ARM_NEON: false, CLANK_CPU_X86_AES: true });
  assert.equal(arm.CLANK_CPU_ARM_NEON, false);
  assert.equal(arm.CLANK_CPU_ARM_ASIMD, false);
  assert.equal(arm.CLANK_CPU_X86_AES, false);
  assert.equal(getCrossCpuFeatures('x64', { CLANK_CPU_X86_AVX2: undefined }).CLANK_CPU_X86_AVX2, true);
  assert.throws(() => getCrossCpuFeatures('x64', { CLANK_CPU_X86_AVX2: 1 } as never), /boolean/);
  assert.throws(() => getCrossCpuFeatures('x64', { CLANK_CPU_X86_FMI3: true } as never), /Unknown/);
  assert.throws(() => getCrossCpuFeatures('x64', { CLANK_CPU_X86_BMI: true, CLANK_CPU_X86_BMI1: false }), /Conflicting/);
  const result = await cpuFeaturesForTarget({ architecture: 'x64', platform: 'linux', cross: true }, project, build);
  assert.deepEqual(result, cpu);
  assert.ok(Object.isFrozen(result));
  // Overrides are specific to cross builds, and never modify the shared defaults or native detection.
  assert.equal(getCrossCpuFeatures('x64').CLANK_CPU_X86_AVX2, true);
  const native = await getCpuFeatures();
  assert.deepEqual(await cpuFeaturesForTarget({ architecture: normalizeArchitecture(process.arch),
    platform: process.platform }, { CLANK_CPU_X86_AVX2: !native.CLANK_CPU_X86_AVX2 }), native);
});

let zigAvailable = true;
try { detectToolchain('zig'); } catch { zigAvailable = false; }
test('real Zig cross builds apply project/build/destination profiles and invalidate only changed targets', { skip: !zigAvailable }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'clank cross cpu '));
  const zigCache = await mkdtemp(join(tmpdir(), 'clank cross cpu zig '));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(zigCache, { recursive: true, force: true }));
  const previous = process.env.ZIG_GLOBAL_CACHE_DIR;
  process.env.ZIG_GLOBAL_CACHE_DIR = zigCache;
  try {
    await writeFile(join(root, 'feature.c'), `
#if defined(__x86_64__)
#if !CLANK_CPU_X86_AES || !CLANK_CPU_X86_SSE2 || !CLANK_CPU_X86_SSSE3 || !CLANK_CPU_X86_BMI || !CLANK_CPU_X86_BMI1 || !CLANK_CPU_X86_BMI2 || !CLANK_CPU_X86_FMA3
#error Incorrect assumed x86 profile or override precedence
#endif
#if CLANK_CPU_ARM_AES || CLANK_CPU_ARM_NEON || CLANK_CPU_X86_VAES || CLANK_CPU_X86_AVX512 || CLANK_CPU_X86_FMA4
#error Unexpected optional or foreign features
#endif
#if !defined(__AES__) || !defined(__FMA__) || !defined(__BMI__) || !defined(__BMI2__)
#error Assumed x86 features must also be enabled in the compiler
#endif
#if CLANK_CPU_X86_AVX2 && !defined(__AVX2__)
#error Configured AVX2 must enable AVX2 code generation
#endif
#elif defined(__aarch64__)
#if !CLANK_CPU_ARM_NEON || CLANK_CPU_ARM_AES || CLANK_CPU_ARM_SVE || CLANK_CPU_ARM_SVE2 || CLANK_CPU_ARM_SME || CLANK_CPU_ARM_SME2 || CLANK_CPU_X86_AES
#error Incorrect assumed ARM profile or project override
#endif
#if !defined(__ARM_NEON)
#error Configured NEON must enable Advanced SIMD code generation
#endif
#endif
int cpu_profile(void) { return CLANK_CPU_X86_AVX2 + 2 * CLANK_CPU_ARM_NEON; }
`);
    const builder = new ProjectBuilder({ rootDir: root, toolchain: 'zig', jobs: 2,
      crossCpuFeatures: { CLANK_CPU_X86_AVX2: false, CLANK_CPU_X86_BMI: false, CLANK_CPU_ARM_AES: false } });
    builder.addStaticLibrary('core', { sources: ['feature.c'] });
    builder.addCrossTarget('x86_64-linux-musl', { crossCpuFeatures: { CLANK_CPU_X86_AVX2: false, CLANK_CPU_X86_SSE42: false } });
    builder.addCrossTarget('aarch64-linux-musl');
    builder.addCrossTarget('x86_64-windows-gnu');
    const overrides: CpuFeatureOverrides = { CLANK_CPU_X86_AVX2: true, CLANK_CPU_X86_BMI1: true };
    const first = await builder.build({ crossCpuFeatures: overrides });
    assert.equal(first.compiled, 3);
    const header = async (triple: string) => readFile(join(first.crossTargets![triple].buildDir, 'clank-cpu-features.h'), 'utf8');
    assert.match(await header('x86_64-linux-musl'), /#define CLANK_CPU_X86_AVX2 0/);
    assert.match(await header('x86_64-linux-musl'), /#define CLANK_CPU_X86_SSE4_2 0/);
    assert.match(await header('x86_64-windows-gnu'), /#define CLANK_CPU_X86_AVX2 1/);
    assert.match(await header('aarch64-linux-musl'), /#define CLANK_CPU_ARM_AES 0/);
    assert.match(await header('aarch64-linux-musl'), /#define CLANK_CPU_ARM_NEON 1/);
    for (const triple of ['x86_64-linux-musl', 'aarch64-linux-musl', 'x86_64-windows-gnu']) {
      const commands = JSON.parse(await readFile(join(first.crossTargets![triple].buildDir, 'compile_commands.json'), 'utf8'));
      const flags = commands[0].arguments as string[];
      const cpu = flags.find(flag => flag.startsWith('-mcpu=baseline+'));
      assert.ok(cpu, triple);
      if (triple.startsWith('x86_64')) assert.equal(cpu.split('+').includes('avx2'), triple.includes('windows'));
      else assert.ok(cpu.split('+').includes('neon'));
    }
    const warm = await builder.build({ crossCpuFeatures: overrides });
    assert.equal(warm.compiled, 0);
    assert.equal(warm.workers!.workersCreated, 0);
    const older = await builder.build({ crossCpuFeatures: { ...overrides, CLANK_CPU_X86_AVX2: false } });
    assert.equal(older.compiled, 1);
    assert.equal(older.crossTargets!['x86_64-windows-gnu'].compiled, 1);
    assert.equal(older.crossTargets!['x86_64-linux-musl'].compiled, 0);
    assert.equal(older.crossTargets!['aarch64-linux-musl'].compiled, 0);
    assert.match(await header('x86_64-windows-gnu'), /#define CLANK_CPU_X86_AVX2 0/);
  } finally {
    if (previous === undefined) delete process.env.ZIG_GLOBAL_CACHE_DIR;
    else process.env.ZIG_GLOBAL_CACHE_DIR = previous;
  }
});
