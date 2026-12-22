import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ProjectBuilder, { ARM_COMPILER_FEATURES, X86_COMPILER_FEATURES, ARM_CPU_FEATURES, X86_CPU_FEATURES,
  cpuCompilerFlags, cpuFeatureDefinitions, getCrossCpuFeatures, getCpuFeatures, detectToolchain,
  hasExplicitCpuTarget, type ResolvedCompiler } from '../index.ts';
import { createTest } from './test-runner.ts';
const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));

test('compiler catalog accounts for every detector field and distinguishes non-ISA capabilities', () => {
  assert.deepEqual(Object.keys(X86_COMPILER_FEATURES).sort(), [...X86_CPU_FEATURES].sort());
  assert.deepEqual(Object.keys(ARM_COMPILER_FEATURES).sort(), [...ARM_CPU_FEATURES].sort());
  assert.equal(X86_COMPILER_FEATURES.avx512_second_fma, null);
  assert.equal(X86_COMPILER_FEATURES.erms, null);
  assert.equal(X86_COMPILER_FEATURES.fs_rep_mov, null);
  assert.equal(ARM_COMPILER_FEATURES.evtstrm, null);
  assert.equal(ARM_COMPILER_FEATURES.cpuid, null);
});

test('compiler probing rejects ignored options and shares results across repeated builds', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clank compiler isa '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, 'compiler.cjs'), calls = join(root, 'calls');
  await writeFile(script, `
const fs = require('node:fs');
fs.appendFileSync(process.argv[2], process.cwd() + '\\n');
fs.writeFileSync('compiler-byproduct.o', 'temporary probe output');
const args = process.argv.slice(3);
if (args.includes('-mavx512fp16')) process.exit(1);
if (args.includes('+avx512fp16')) {
  process.stderr.write("'avx512fp16' is not a recognized feature for this target (ignoring feature)\\n");
}
process.stdin.resume();
`);
  const tc: ResolvedCompiler = { name: 'clang', family: 'gnu', cCompiler: process.execPath,
    cCompilerArgs: [script, calls], cxxCompilerArgs: [script, calls], cxxCompiler: process.execPath, linker: process.execPath,
    librarian: process.execPath, hostArch: 'x64', env: process.env, identity: script };
  const definitions = cpuFeatureDefinitions({ architecture: 'x64', features: {
    avx: true, avx2: true, avx512_fp16: true, aes: true } });
  const result = await cpuCompilerFlags(tc, definitions);
  assert.deepEqual(result.flags, ['-maes', '-mavx', '-mavx2']);
  assert.deepEqual(result.unsupported, ['avx512_fp16']);
  const firstCalls = await readFile(calls, 'utf8');
  for (const directory of new Set(firstCalls.trim().split('\n'))) {
    assert.notEqual(directory, process.cwd());
    await assert.rejects(readFile(join(directory, 'compiler-byproduct.o')), { code: 'ENOENT' });
  }
  assert.equal(await cpuCompilerFlags(tc, definitions), result);
  assert.equal(await readFile(calls, 'utf8'), firstCalls);
  const planned = await cpuCompilerFlags({ ...tc, identity: `${script}:dry-run` }, definitions, { probe: false });
  assert.ok(planned.flags.includes('-mavx512fp16'));
  assert.equal(await readFile(calls, 'utf8'), firstCalls);
  assert.deepEqual(await cpuCompilerFlags({ ...tc, name: 'msvc', family: 'msvc' }, definitions), { flags: [], unsupported: [] });
  assert.deepEqual(await cpuCompilerFlags(tc, cpuFeatureDefinitions()), { flags: [], unsupported: [] });
  assert.equal(await readFile(calls, 'utf8'), firstCalls);
});

test('explicit architecture selections override auto ISA while individual negative flags remain usable', () => {
  for (const flags of [['-march=x86-64'], ['-mcpu=native'], ['-mfpu=neon'], ['--target=aarch64-linux-gnu'],
    ['-target', 'aarch64-linux-gnu'], ['-arch', 'arm64']]) assert.equal(hasExplicitCpuTarget(flags), true);
  assert.equal(hasExplicitCpuTarget(['-O2', '-mno-avx2', '-mno-fma']), false);
});

let clang: ResolvedCompiler | undefined;
try { clang = detectToolchain('clang'); } catch { /* Optional local toolchain. */ }

function macros(tc: ResolvedCompiler, flags: readonly string[]): string {
  const run = spawnSync(tc.cCompiler, [...tc.cCompilerArgs ?? [], ...flags, '-dM', '-E', '-x', 'c', '-'], {
    input: '', encoding: 'utf8', env: tc.env, timeout: 15_000,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

test('real Clang cross options enable the configured x86 intrinsics without using the host CPU', { skip: !clang }, async () => {
  const tc: ResolvedCompiler = { ...clang!, hostArch: 'x64', cCompilerArgs: ['--target=x86_64-none-elf'],
    cxxCompilerArgs: ['--target=x86_64-none-elf'],
    identity: `${clang!.identity}:x86_64-none-elf` };
  const profile = getCrossCpuFeatures('x64');
  const { flags, unsupported } = await cpuCompilerFlags(tc, profile);
  assert.deepEqual(unsupported, []);
  for (const flag of ['-maes', '-mavx', '-mavx2', '-mfma', '-mbmi', '-mbmi2', '-msse4.1', '-msse4.2', '-msse4a'])
    assert.ok(flags.includes(flag), flag);
  assert.ok(flags.every(flag => !flag.startsWith('-march=') && !flag.includes('native')));
  const defines = macros(tc, flags);
  for (const macro of ['__AES__', '__AVX__', '__AVX2__', '__FMA__', '__BMI__', '__BMI2__', '__SSE4_1__', '__SSE4_2__', '__SSE4A__'])
    assert.match(defines, new RegExp(`#define ${macro} 1`));
  assert.doesNotMatch(macros(tc, [...flags, '-mno-avx2']), /#define __AVX2__/);
  const legacy = await cpuCompilerFlags(tc, getCrossCpuFeatures('x64', {
    CLANK_CPU_X86_AVX: false, CLANK_CPU_X86_AVX2: false, CLANK_CPU_X86_FMA3: false,
  }));
  assert.ok(!legacy.flags.includes('-mavx2'));
  assert.doesNotMatch(macros(tc, legacy.flags), /#define __AVX2__/);
});

test('real Clang accepts all supported catalog entries, with intact repeated backend-option arguments', { skip: !clang }, async () => {
  for (const [architecture, names] of [['x64', X86_CPU_FEATURES], ['arm64', ARM_CPU_FEATURES]] as const) {
    const tc: ResolvedCompiler = { ...clang!, hostArch: architecture,
      cCompilerArgs: [`--target=${architecture === 'x64' ? 'x86_64' : 'aarch64'}-none-elf`],
      cxxCompilerArgs: [`--target=${architecture === 'x64' ? 'x86_64' : 'aarch64'}-none-elf`],
      identity: `${clang!.identity}:${architecture}-all` };
    const definitions = cpuFeatureDefinitions({ architecture, features: Object.fromEntries(names.map(name => [name, true])) });
    const { flags } = await cpuCompilerFlags(tc, definitions);
    assert.ok(flags.length > 10);
    assert.ok(flags.filter(flag => flag.startsWith('-march=')).length <= 1);
    const run = spawnSync(tc.cCompiler, [...tc.cCompilerArgs!, ...flags, '-x', 'c', '-S', '-o',
      process.platform === 'win32' ? 'NUL' : '/dev/null', '-'], {
      input: 'int cpu_options(void) { return 1; }', env: tc.env, encoding: 'utf8', timeout: 15_000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /not a recognized feature|ignoring.*feature/);
  }
});

test('ARM32 uses one FPU selection and preserves the compiler float ABI', { skip: !clang }, async () => {
  const tc: ResolvedCompiler = { ...clang!, hostArch: 'arm', cCompilerArgs: ['--target=armv8a-none-eabi', '-mfloat-abi=softfp'],
    cxxCompilerArgs: ['--target=armv8a-none-eabi', '-mfloat-abi=softfp'],
    identity: `${clang!.identity}:armv8a-none-eabi` };
  const { flags } = await cpuCompilerFlags(tc, getCrossCpuFeatures('arm'));
  assert.ok(flags.includes('-mfpu=crypto-neon-fp-armv8'));
  assert.ok(flags.some(flag => flag.includes('+crypto')));
  assert.equal(flags.filter(flag => flag.startsWith('-mfpu=')).length, 1);
  assert.ok(!flags.some(flag => flag.startsWith('-mfloat-abi=')));
  assert.match(macros(tc, flags), /#define __ARM_FEATURE_CRYPTO 1/);
});

for (const name of ['clang', 'gcc'] as const) {
  let tc: ResolvedCompiler | undefined;
  try { tc = detectToolchain(name); } catch { /* Optional local toolchain. */ }
  test(`real ${name} C/C++ and configure flags enable native features, preserve overrides and remain incremental`, { skip: !tc }, async t => {
    const root = await mkdtemp(join(tmpdir(), `clank ${name} isa `));
    t.after(() => rm(root, { recursive: true, force: true }));
    const check = `
#ifdef EXPECT_AUTO
#if CLANK_CPU_X86_AVX2 && !defined(__AVX2__)
#error AVX2 capability was not enabled in the compiler
#endif
#if CLANK_CPU_ARM_ASIMDDP && !defined(__ARM_FEATURE_DOTPROD)
#error ARM dot products were not enabled in the compiler
#endif
#if CLANK_CPU_ARM_AES && !defined(__ARM_FEATURE_AES)
#error ARM AES capability was not enabled in the compiler
#endif
#endif
`;
    await writeFile(join(root, 'feature.c'), check + 'int cpu_c(void) { return 1; }\n');
    await writeFile(join(root, 'feature.cpp'), check + 'int cpu_cpp() { return 2; }\n');
    await writeFile(join(root, 'empty.S'), '.text\n');
    const cpu = await getCpuFeatures();
    const selected = await cpuCompilerFlags(tc!, cpu);
    const builder = new ProjectBuilder({ rootDir: root, toolchain: name, jobs: 2, defines: { EXPECT_AUTO: true } });
    builder.addTask({ name: 'configure-flags', outputs: ['configure-flags.json'], usesToolchain: true,
      action: async ctx => { await writeFile(join(root, 'configure-flags.json'), JSON.stringify(ctx.compileFlags('c'))); } });
    builder.addStaticLibrary('core', { sources: ['feature.c', 'feature.cpp', 'empty.S'], tasks: ['configure-flags'] });
    const first = await builder.build();
    const commands = JSON.parse(await readFile(join(first.buildDir, 'compile_commands.json'), 'utf8')) as { file: string; arguments: string[] }[];
    for (const command of commands) {
      for (const flag of selected.flags)
        assert.equal(command.arguments.includes(flag), !command.file.endsWith('.S'), `${command.file}: ${flag}`);
    }
    const configured = JSON.parse(await readFile(join(root, 'configure-flags.json'), 'utf8')) as string[];
    for (const flag of selected.flags) assert.ok(configured.includes(flag), flag);
    const warm = await builder.build();
    assert.equal(warm.compiled, 0);
    assert.equal(warm.workers!.workersCreated, 0);
    await builder.build({ cpuFeatures: false });
    const disabled = await readFile(join(first.buildDir, 'compile_commands.json'), 'utf8');
    for (const flag of selected.flags) assert.ok(!disabled.includes(JSON.stringify(flag)), flag);
    // Choosing an explicit architecture for one target keeps its ISA baseline.
    const baseline = tc!.hostArch === 'arm64' ? '-march=armv8-a' : '-march=x86-64';
    const explicit = new ProjectBuilder({ rootDir: root, toolchain: name, jobs: 2 });
    explicit.addStaticLibrary('core', { sources: ['feature.c', 'feature.cpp'], cFlags: [baseline] });
    const result = await explicit.build();
    const override = JSON.parse(await readFile(join(result.buildDir, 'compile_commands.json'), 'utf8')) as { file: string; arguments: string[] }[];
    assert.ok(override.find(command => command.file.endsWith('.c'))!.arguments.includes(baseline));
    for (const flag of selected.flags)
      assert.ok(!override.find(command => command.file.endsWith('.c'))!.arguments.includes(flag), flag);
  });
}
