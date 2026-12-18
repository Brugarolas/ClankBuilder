import { access, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeArchitecture, type Architecture } from '../arch.ts';
import { ARM_CPU_FEATURES, X86_CPU_FEATURES, CPU_FEATURE_ALIASES, type CpuFeatureDefinitions } from './cpu-feature-names.ts';
export * from './cpu-feature-names.ts';

export interface CpuFeatures {
  readonly architecture: 'x64' | 'arm64';
  readonly platform: 'linux' | 'darwin' | 'win32';
  readonly features: Readonly<Record<string, boolean>>;
  readonly source: 'ffi' | 'helper';
}
interface BunFfi {
  dlopen(path: string, symbols: { clank_cpu_features_json: { args: []; returns: 'cstring' } }): {
    symbols: { clank_cpu_features_json(): { toString(): string } }; close(): void;
  };
}
let hostFeatures: Promise<CpuFeatures> | undefined;

export function cpuFeaturesLibraryName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'cpu_features.dll' : platform === 'darwin' ? 'cpu_features.dylib' : 'cpu_features.so';
}

async function nativeDirectory(): Promise<string> {
  let musl = false;
  if (process.platform === 'linux') {
    try { musl = /ld-musl-|libc\.musl-/.test(await readFile('/proc/self/maps', 'utf8')); }
    catch { /* Standard glibc layout when procfs is unavailable. */ }
  }
  const platform = `${process.platform}${musl ? '-musl' : ''}-${process.arch}`;
  // First path: installed/bundled index.js. Second path: build/src/*.ts.
  for (const base of ['./native/', '../../native/']) {
    const path = fileURLToPath(new URL(`${base}${platform}/`, import.meta.url));
    try { await access(join(path, cpuFeaturesLibraryName(process.platform))); return path; } catch { /* Try source layout. */ }
  }
  throw new Error(`Missing cpu_features native assets for ${platform}. Run npm run build:cpu-features, or disable injection with cpuFeatures: false.`);
}

export function parseCpuFeatures(text: string, source: CpuFeatures['source']): CpuFeatures {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object') throw new Error('Invalid cpu_features response');
  const record = value as Record<string, unknown>;
  if (record.schema !== 1 || record.platform !== process.platform || record.architecture !== process.arch ||
    !record.features || typeof record.features !== 'object' || Array.isArray(record.features)) {
    throw new Error('Invalid or incompatible cpu_features response');
  }
  const features: Record<string, boolean> = {};
  for (const [name, enabled] of Object.entries(record.features)) {
    if (!/^[a-z0-9_]+$/.test(name) || typeof enabled !== 'boolean') throw new Error('Invalid cpu_features feature');
    features[name] = enabled;
  }
  if (!Object.keys(features).length) throw new Error('Empty cpu_features response');
  // Some upstream CPUID bits are hardware-only. VEX instructions also require
  // the OS to save AVX state, which cpu_features checks for its AVX result.
  if (record.architecture === 'x64' && !features.avx) {
    for (const name of ['avx2', 'avx_vnni', 'vaes', 'vpclmulqdq', 'fma3', 'fma4', 'f16c']) features[name] = false;
  }
  return Object.freeze({ architecture: record.architecture as CpuFeatures['architecture'],
    platform: record.platform as CpuFeatures['platform'], features: Object.freeze(features), source });
}

async function detectCpuFeatures(): Promise<CpuFeatures> {
  const directory = await nativeDirectory();
  let ffiError: unknown;
  if (process.versions.bun) {
    try {
      // Dynamic import keeps Node and the public declarations independent of Bun types.
      const module: string = 'bun:ffi';
      const ffi: BunFfi = await import(module);
      const library = ffi.dlopen(join(directory, cpuFeaturesLibraryName(process.platform)), {
        clank_cpu_features_json: { args: [], returns: 'cstring' },
      });
      try { return parseCpuFeatures(library.symbols.clank_cpu_features_json().toString(), 'ffi'); }
      finally { library.close(); }
    } catch (error) { ffiError = error; }
  }
  // Node has no Bun FFI. The same C bridge also builds as a small standalone
  // probe, and supports Bun versions/platforms where FFI is unavailable.
  try {
    const probe = join(directory, `cpu_features_probe${process.platform === 'win32' ? '.exe' : ''}`);
    const text = await new Promise<string>((resolve, reject) => {
      execFile(probe, [], { cwd: directory, timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true },
        (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    return parseCpuFeatures(text, 'helper');
  } catch (error) {
    throw new AggregateError(ffiError ? [ffiError, error] : [error], 'Could not detect CPU features with the native library/probe.');
  }
}

/** Detect once per process; CPU flags still participate in every build fingerprint. */
export function getHostCpuFeatures(): Promise<CpuFeatures> {
  hostFeatures ??= detectCpuFeatures().catch(error => { hostFeatures = undefined; throw error; });
  return hostFeatures;
}

export function cpuFeatureDefinitions(info?: Pick<CpuFeatures, 'architecture' | 'features'>): CpuFeatureDefinitions {
  const result: Record<string, boolean> = {};
  for (const [prefix, names] of [['X86', X86_CPU_FEATURES], ['ARM', ARM_CPU_FEATURES]] as const) {
    const matches = prefix === 'X86' ? info?.architecture === 'x64' : info?.architecture === 'arm64';
    for (const name of names) result[`CLANK_CPU_${prefix}_${name.toUpperCase()}`] = matches && !!info?.features[name];
  }
  for (const [alias, name] of Object.entries(CPU_FEATURE_ALIASES)) {
    result[alias] = result[`CLANK_CPU_${alias.includes('_X86_') ? 'X86' : 'ARM'}_${name.toUpperCase()}`] ?? false;
  }
  return Object.freeze(result) as CpuFeatureDefinitions;
}

/** Foreign destinations have no known runtime CPU. Never leak host ISA flags. */
export async function cpuFeaturesForTarget(target: {
  architecture: Architecture; platform: NodeJS.Platform; cross?: boolean;
}): Promise<CpuFeatureDefinitions> {
  if (target.cross || target.platform !== process.platform ||
    target.architecture !== normalizeArchitecture(process.arch) ||
    !['x64', 'arm64'].includes(process.arch) || !['linux', 'darwin', 'win32'].includes(process.platform)) {
    return cpuFeatureDefinitions();
  }
  return cpuFeatureDefinitions(await getHostCpuFeatures());
}

export function cpuFeaturesHeader(definitions: CpuFeatureDefinitions): string {
  const lines = ['/* Generated by Clank Builder. Boolean macros use 1/0 in C and C++. */', '#pragma once'];
  for (const [name, enabled] of Object.entries(definitions).sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`#ifndef ${name}`, `#define ${name} ${Number(enabled)}`, '#endif');
  }
  return lines.join('\n') + '\n';
}
