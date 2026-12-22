import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Architecture } from '../arch.ts';
import type { ResolvedCompiler } from './types.ts';
import { ARM_CPU_FEATURES, X86_CPU_FEATURES, type CpuFeatureDefinitions } from './cpu-feature-names.ts';

/** null means a capability/implementation detail with no separate ISA switch.
 * Exhaustive records make additions to the detector require a compiler review. */
export const X86_COMPILER_FEATURES = {
  fpu: '80387', tsc: null, cx8: 'cx8', clfsh: null, mmx: 'mmx', aes: 'aes',
  erms: null, f16c: 'f16c', fma4: 'fma4', fma3: 'fma', vaes: 'vaes', vpclmulqdq: 'vpclmulqdq',
  bmi1: 'bmi', hle: 'hle', bmi2: 'bmi2', rtm: 'rtm', rdseed: 'rdseed', clflushopt: 'clflushopt',
  clwb: 'clwb', sse: 'sse', sse2: 'sse2', sse3: 'sse3', ssse3: 'ssse3', sse4_1: 'sse4.1',
  sse4_2: 'sse4.2', sse4a: 'sse4a', avx: 'avx', avx_vnni: 'avxvnni', avx2: 'avx2', avx512f: 'avx512f',
  avx512cd: 'avx512cd', avx512er: 'avx512er', avx512pf: 'avx512pf', avx512bw: 'avx512bw',
  avx512dq: 'avx512dq', avx512vl: 'avx512vl', avx512ifma: 'avx512ifma', avx512vbmi: 'avx512vbmi',
  avx512vbmi2: 'avx512vbmi2', avx512vnni: 'avx512vnni', avx512bitalg: 'avx512bitalg',
  avx512vpopcntdq: 'avx512vpopcntdq', avx512_4vnniw: 'avx5124vnniw', avx512_4vbmi2: 'avx5124fmaps',
  avx512_second_fma: null, avx512_4fmaps: 'avx5124fmaps', avx512_bf16: 'avx512bf16',
  avx512_vp2intersect: 'avx512vp2intersect', avx512_fp16: 'avx512fp16', amx_bf16: 'amx-bf16',
  amx_tile: 'amx-tile', amx_int8: 'amx-int8', amx_fp16: 'amx-fp16', pclmulqdq: 'pclmul',
  smx: null, sgx: 'sgx', cx16: 'cx16', sha: 'sha', popcnt: 'popcnt', movbe: 'movbe',
  rdrnd: 'rdrnd', dca: 'dca', ss: null, adx: 'adx', lzcnt: 'lzcnt', gfni: 'gfni',
  movdiri: 'movdiri', movdir64b: 'movdir64b', fs_rep_mov: null, fz_rep_movsb: null,
  fs_rep_stosb: null, fs_rep_cmpsb_scasb: null, lam: null, uai: null,
} as const satisfies Record<typeof X86_CPU_FEATURES[number], string | null>;

/** AArch64 -march extensions. Alternatives cover GNU/LLVM spelling differences.
 * Fine-grained LLVM features below also cover capabilities without a -march name. */
export const ARM_COMPILER_FEATURES = {
  fp: 'fp', asimd: 'simd', evtstrm: null, aes: 'aes', pmull: 'aes', sha1: 'sha2', sha2: 'sha2',
  crc32: 'crc', atomics: 'lse', fphp: 'fp16', asimdhp: 'fp16', cpuid: null, asimdrdm: 'rdm',
  jscvt: 'jscvt', fcma: 'fcma', lrcpc: 'rcpc', dcpop: 'ccpp', sha3: 'sha3', sm3: 'sm4', sm4: 'sm4',
  asimddp: 'dotprod', sha512: 'sha3', sve: 'sve', asimdfhm: 'fp16fml', dit: 'dit', uscat: 'lse2',
  ilrcpc: 'rcpc2', flagm: 'flagm', ssbs: 'ssbs', sb: 'sb', paca: 'pauth', pacg: 'pauth',
  dcpodp: 'ccdp', sve2: 'sve2', sveaes: 'sve2-aes', svepmull: 'sve2-aes', svebitperm: 'sve2-bitperm',
  svesha3: 'sve2-sha3', svesm4: 'sve2-sm4', flagm2: 'flagm2', frint: 'frintts', svei8mm: 'i8mm',
  svef32mm: 'f32mm', svef64mm: 'f64mm', svebf16: 'bf16', i8mm: 'i8mm', bf16: 'bf16', dgh: 'dgh',
  rng: 'rng', bti: 'bti', mte: 'memtag', ecv: 'ecv', afp: 'afp', rpres: 'rpres', mte3: 'memtag',
  sme: 'sme', smei16i64: 'sme-i16i64', smef64f64: 'sme-f64f64', smei8i32: 'sme', smef16f32: 'sme',
  smeb16f32: 'sme', smef32f32: 'sme', smefa64: 'sme-fa64', wfxt: 'wfxt', ebf16: 'ebf16',
  sveebf16: 'ebf16', cssc: 'cssc', rprfm: 'rprfm', sve2p1: 'sve2p1', sme2: 'sme2', sme2p1: 'sme2p1',
  smei16i32: 'sme2', smebi32i32: 'sme2', smeb16b16: 'sme-b16b16', smef16f16: 'sme-f16f16',
  mops: 'mops', hbc: 'hbc', sveb16b16: 'sve-b16b16', lrcpc3: 'rcpc3', lse128: 'lse128',
  fpmr: 'fpmr', lut: 'lut', faminmax: 'faminmax', f8cvt: 'fp8', f8fma: 'fp8fma', f8dp4: 'fp8dot4',
  f8dp2: 'fp8dot2', f8e4m3: 'fp8', f8e5m2: 'fp8', smelutv2: 'sme-lutv2', smef8f16: 'sme-f8f16',
  smef8f32: 'sme-f8f32', smesf8fma: 'ssve-fp8fma', smesf8dp4: 'ssve-fp8dot4',
  smesf8dp2: 'ssve-fp8dot2', poe: 'poe',
  // ARM32 capabilities: their FPU/mode options are selected separately below.
  swp: null, half: null, thumb: null, fastmult: null, fpa: null, vfp: null, edsp: null,
  java: null, iwmmxt: null, crunch: null, thumbee: null, neon: null, vfpv3: null,
  vfpv3d16: null, tls: null, vfpv4: null, idiva: null, idivt: null, vfpd32: null, lpae: null,
} as const satisfies Record<typeof ARM_CPU_FEATURES[number], string | null>;

const LLVM_ARM_FEATURES: Readonly<Record<string, string>> = {
  fp: 'fp-armv8', asimd: 'neon', asimdhp: 'fullfp16', fphp: 'fullfp16', atomics: 'lse', crc32: 'crc',
  fcma: 'complxnum', jscvt: 'jsconv', flagm2: 'altnzcv', rng: 'rand',
  asimdrdm: 'rdm', asimddp: 'dotprod', asimdfhm: 'fp16fml', ilrcpc: 'rcpc-immo',
  frint: 'fptoint', paca: 'pauth', pacg: 'pauth', mte: 'mte', mte3: 'mte',
  svei8mm: 'i8mm', svef32mm: 'f32mm', svef64mm: 'f64mm', svebf16: 'bf16', sveebf16: 'ebf16',
  f8cvt: 'fp8', f8fma: 'fp8fma', f8dp4: 'fp8dot4', f8dp2: 'fp8dot2', f8e4m3: 'fp8', f8e5m2: 'fp8',
  smesf8fma: 'ssve-fp8fma', smesf8dp4: 'ssve-fp8dot4', smesf8dp2: 'ssve-fp8dot2',
};

interface FeatureOption {
  readonly feature: string;
  readonly extension?: string;
  readonly flags?: readonly string[];
}
export interface CpuCompilerFlags {
  readonly flags: readonly string[];
  /** Enabled detector features for which this compiler has no accepted option. */
  readonly unsupported: readonly string[];
}

function enabled(definitions: CpuFeatureDefinitions, family: 'ARM' | 'X86', name: string): boolean {
  return definitions[`CLANK_CPU_${family}_${name.toUpperCase()}` as keyof CpuFeatureDefinitions] === true;
}

function optionsFor(architecture: Architecture, definitions: CpuFeatureDefinitions): FeatureOption[] {
  if (architecture === 'x64' || architecture === 'x86') {
    return X86_CPU_FEATURES.flatMap(feature => {
      const option = X86_COMPILER_FEATURES[feature];
      return option && enabled(definitions, 'X86', feature) ? [{ feature, flags: [`-m${option}`] }] : [];
    });
  }
  if (architecture === 'arm64') {
    return ARM_CPU_FEATURES.flatMap(feature => {
      const extension = ARM_COMPILER_FEATURES[feature];
      return extension && enabled(definitions, 'ARM', feature) ? [{ feature, extension }] : [];
    });
  }
  if (architecture !== 'arm') return [];
  const has = (name: string) => enabled(definitions, 'ARM', name);
  const options: FeatureOption[] = [];
  // FPU selections are mutually exclusive. Preserve the toolchain's float ABI.
  const neon = has('neon') || has('asimd');
  const crypto = has('aes') || has('pmull') || has('sha1') || has('sha2');
  const fpu = crypto ? 'crypto-neon-fp-armv8' : neon ? has('vfpv4') ? 'neon-vfpv4' : 'neon'
    : has('vfpv4') ? has('vfpd32') ? 'vfpv4' : 'vfpv4-d16'
      : has('vfpv3') ? 'vfpv3' : has('vfpv3d16') ? 'vfpv3-d16' : has('vfp') ? 'vfp' : undefined;
  if (fpu) options.push({ feature: 'fpu', flags: [`-mfpu=${fpu}`] });
  for (const [feature, extension] of [['aes', 'crypto'], ['pmull', 'crypto'], ['sha1', 'crypto'],
    ['sha2', 'crypto'], ['crc32', 'crc'], ['asimddp', 'dotprod'], ['fphp', 'fp16'],
    ['asimdhp', 'fp16'], ['bf16', 'bf16'], ['i8mm', 'i8mm']] as const)
    if (has(feature)) options.push({ feature, extension });
  if (has('thumb')) options.push({ feature: 'thumb', flags: ['-mthumb'] });
  if (has('idiva') || has('idivt')) options.push({ feature: 'idiv', flags: [
    `-mhwdiv=${has('idiva') ? has('idivt') ? 'arm,thumb' : 'arm' : 'thumb'}`] });
  return options;
}

function flagsFor(architecture: Architecture, options: readonly FeatureOption[], zig = false): string[] {
  const extensions = [...new Set(options.flatMap(option => option.extension ? [option.extension] : []))];
  const base = architecture === 'arm' && extensions.some(ext => ['fp16', 'dotprod', 'bf16', 'i8mm'].includes(ext))
    ? 'armv8.2-a' : 'armv8-a';
  const march = extensions.length ? [zig ? `-mcpu=baseline+${extensions.join('+')}` : `-march=${base}+${extensions.join('+')}`] : [];
  const groups = new Map(options.filter(option => option.flags).map(option => [JSON.stringify(option.flags), option.flags!]));
  return [...march, ...[...groups.values()].flat()];
}

/** Explicit CPU/architecture/FPU selections take precedence over auto selection.
 * Individual -mno-* switches follow auto flags and retain ordinary driver precedence. */
export function hasExplicitCpuTarget(flags: readonly string[]): boolean {
  return flags.some(flag => /^-(?:march|mcpu|mfpu)(?:=|$)/.test(flag) ||
    /^--?target(?:=|$)/.test(flag) || flag === '-arch');
}

const resolved = new Map<string, Promise<CpuCompilerFlags>>();

/** Probe with a tiny translation unit: no target executable is ever run.
 * Batch success costs one compiler process; rejected groups are bisected.
 * Results are shared across targets, C/C++ units and repeated builds. */
export function cpuCompilerFlags(tc: ResolvedCompiler, definitions: CpuFeatureDefinitions,
  settings: { readonly probe?: boolean } = {}): Promise<CpuCompilerFlags> {
  if (!['clang', 'clang-mingw', 'gcc', 'mingw', 'zig'].includes(tc.name) || tc.family !== 'gnu')
    return Promise.resolve({ flags: [], unsupported: [] });
  let options = optionsFor(tc.hostArch, definitions);
  if (tc.name === 'zig' && tc.hostArch !== 'arm') options = options.map(option => {
    const feature = tc.hostArch === 'arm64' ? LLVM_ARM_FEATURES[option.feature] ?? option.extension!
      : option.feature === 'fpu' ? 'x87' : option.flags![0].slice(2);
    return { feature: option.feature, extension: feature.replaceAll('-', '_').replaceAll('.', '_') };
  });
  if (!options.length) return Promise.resolve({ flags: [], unsupported: [] });
  const key = JSON.stringify([tc.identity, tc.cCompiler, tc.cCompilerArgs, tc.cxxCompiler, tc.cxxCompilerArgs,
    tc.hostArch, options, tc.env]);
  let result = resolved.get(key);
  // A dry run may use a cached resolution, but never launches a compiler.
  // Its unverified candidates must not populate the validated-result cache.
  if (!result && settings.probe === false)
    return Promise.resolve({ flags: flagsFor(tc.hostArch, options, tc.name === 'zig'), unsupported: [] });
  if (!result) {
    result = resolveFlags(tc, options).catch(error => { resolved.delete(key); throw error; });
    resolved.set(key, result);
  }
  return result;
}

async function accepts(tc: ResolvedCompiler, flags: readonly string[], directory: string): Promise<boolean> {
  const results = await Promise.all([
    acceptsDriver(tc.cCompiler, tc.cCompilerArgs ?? [], 'c', tc.env, flags, directory),
    acceptsDriver(tc.cxxCompiler, tc.cxxCompilerArgs ?? [], 'c++', tc.env, flags, directory),
  ]);
  return results.every(Boolean);
}

async function acceptsDriver(compiler: string, driverArgs: readonly string[], language: string,
  env: NodeJS.ProcessEnv, flags: readonly string[], directory: string): Promise<boolean> {
  return await new Promise<boolean>((resolve, reject) => {
    // Code generation validates backend features and the assembler too. In
    // particular, Clang can silently accept unknown features in syntax-only mode.
    const extension = language === 'c' ? 'c' : 'cpp';
    const child = spawn(compiler, [...driverArgs, ...flags, '-Werror', '-x', language, '-c',
      join(directory, `probe.${extension}`), '-o', join(directory, `probe.${extension}.o`)], {
      cwd: directory, env, windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000,
    });
    let diagnostic = '';
    child.stderr.on('data', (data: Buffer) => { diagnostic += data.toString(); });
    child.once('error', reject);
    child.once('close', code => resolve(code === 0 && !/not a recognized feature|ignoring (?:unknown|unsupported)|not supported|unused.*argument/i.test(diagnostic)));
  });
}

async function resolveFlags(tc: ResolvedCompiler, options: readonly FeatureOption[]): Promise<CpuCompilerFlags> {
  const directory = await mkdtemp(join(tmpdir(), 'clank-cpu-flags-'));
  try {
    await Promise.all(['c', 'cpp'].map(extension => writeFile(join(directory, `probe.${extension}`),
      'int clank_cpu_flag_probe(void) { return 0; }\n')));
    return await resolveFlagsIn(tc, options, directory);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function resolveFlagsIn(tc: ResolvedCompiler, options: readonly FeatureOption[], directory: string): Promise<CpuCompilerFlags> {
  const unsupported: string[] = [];
  const check = (flags: readonly string[]) => accepts(tc, flags, directory);
  const clang = tc.name === 'clang' || tc.name === 'clang-mingw';
  const zig = tc.name === 'zig';
  const initial = flagsFor(tc.hostArch, options, zig);
  if (await check(initial))
    return Object.freeze({ flags: Object.freeze(initial), unsupported: Object.freeze(unsupported) });
  if (!await check([])) throw new Error(`Could not probe CPU flags with ${tc.cCompiler}`);
  const select = async (group: readonly FeatureOption[], rejected = false): Promise<FeatureOption[]> => {
    if (!rejected && await check(flagsFor(tc.hostArch, group, zig))) return [...group];
    if (group.length > 1) {
      const middle = Math.ceil(group.length / 2);
      return [...await select(group.slice(0, middle)), ...await select(group.slice(middle))];
    }
    const option = group[0];
    if (clang && (tc.hostArch === 'arm64' || tc.hostArch === 'x64' || tc.hostArch === 'x86')) {
      const feature = tc.hostArch === 'arm64' ? LLVM_ARM_FEATURES[option.feature] ?? option.extension!
        : option.feature === 'fpu' ? 'x87' : option.flags![0].slice(2);
      const fallback = { feature: option.feature, flags: ['-Xclang', '-target-feature', '-Xclang', `+${feature}`] };
      if (await check(fallback.flags)) return [fallback];
    }
    unsupported.push(option.feature);
    return [];
  };
  const selected = await select(options, true);
  let flags = flagsFor(tc.hostArch, selected, zig);
  if (selected.length && !await check(flags)) {
    // Individually accepted options can conflict on some compiler versions.
    const compatible: FeatureOption[] = [];
    for (const option of selected) {
      if (await check(flagsFor(tc.hostArch, [...compatible, option], zig))) compatible.push(option);
      else unsupported.push(option.feature);
    }
    flags = flagsFor(tc.hostArch, compatible, zig);
  }
  return Object.freeze({ flags: Object.freeze(flags), unsupported: Object.freeze(unsupported) });
}
