import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, extname, join, resolve } from 'node:path';
import { validFile } from './depfile.ts';
import { isSubPath } from './sources.ts';
import { runProcess } from './process.ts';
import type { PgoTraining, ResolvedCompiler } from './types.ts';
import { findAppleTool } from './toolchains.ts';
import { buildLockDirectory } from './build-lock.ts';

export async function hasProfileData(path: string): Promise<boolean> {
  try { const info = await stat(path); return info.isFile() && info.size > 0; }
  catch { return false; }
}

/** Never follow symlinks while collecting profiles or recursively walking inputs. */
export async function collectFiles(directory: string, extension: string): Promise<string[]> {
  let info;
  try { info = await lstat(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Unsafe PGO directory: ${directory}`);
  const files: string[] = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collectFiles(path, extension));
    else if (entry.isFile() && entry.name.endsWith(extension)) files.push(path);
  }
  return files;
}

export async function trainingFiles(root: string, outputBase: string, training: PgoTraining, excludedDirectories: readonly string[] = []): Promise<string[]> {
  if (!training.inputs.length) throw new Error('PGO training requires at least one file or directory.');
  const files = new Map<string, string>();
  const directories = new Set<string>();
  const extensions = training.extensions?.map(ext => ext.startsWith('.') ? ext : `.${ext}`);
  const visit = async (path: string): Promise<void> => {
    if ([outputBase, join(root, '.clank-cache'), join(root, '.clank-lock'), buildLockDirectory(outputBase), ...excludedDirectories]
      .some(excluded => path === excluded || isSubPath(excluded, path))) return;
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error(`PGO training does not follow symbolic links: ${path}`);
    const canonical = await realpath(path);
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    if (info.isDirectory()) {
      if (directories.has(key)) return;
      directories.add(key);
      for (const name of (await readdir(path)).sort()) await visit(join(path, name));
    } else if (info.isFile() && (!extensions || extensions.includes(extname(path)))) {
      files.set(key, canonical);
    } else if (!info.isFile()) throw new Error(`PGO training input is not a regular file: ${path}`);
  };
  for (const input of training.inputs) {
    if (!input.trim()) throw new Error('Empty PGO training path.');
    await visit(resolve(root, input));
  }
  if (!files.size) throw new Error('No PGO training files matched the configured inputs.');
  return [...files.values()].sort();
}

export async function findProfdata(tc: ResolvedCompiler, root: string, override?: string): Promise<string> {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const version = basename(tc.cCompiler).match(/clang-(\d+)(?:\.exe)?$/)?.[1];
  const names = [...(version ? [`llvm-profdata-${version}${suffix}`] : []), `llvm-profdata${suffix}`];
  const path = Object.entries(tc.env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  const apple = override ? undefined : findAppleTool('llvm-profdata', tc.env);
  const candidates = override ? [resolve(root, override)] : [
    ...names.map(name => join(dirname(tc.cCompiler), name)),
    ...(apple ? [apple] : []),
    ...path.split(delimiter).filter(Boolean).map(p => p.replace(/^"(.*)"$/, '$1')).flatMap(dir => names.map(name => join(dir, name))),
  ];
  for (const candidate of candidates) {
    if (await validFile(candidate)) {
      await runProcess([candidate, '--version'], { cwd: root, env: tc.env });
      return candidate;
    }
  }
  throw new Error('PGO with Clang requires llvm-profdata from the matching LLVM installation; set PGO training profdata to its path.');
}

/** Find the gcov-tool paired with GCC; unversioned tools may use incompatible counters. */
export async function findGcovTool(tc: ResolvedCompiler, root: string, override?: string): Promise<string> {
  const compiler = basename(tc.cCompiler);
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const paired = compiler.replace(/gcc(?=(-\d+)?(?:\.exe)?$)/, 'gcov-tool');
  const names = [...new Set([paired, `gcov-tool${suffix}`])];
  const path = Object.entries(tc.env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  const candidates = override ? [resolve(root, override)] : [
    ...names.map(name => join(dirname(tc.cCompiler), name)),
    ...path.split(delimiter).filter(Boolean).map(p => p.replace(/^"(.*)"$/, '$1')).flatMap(dir => names.map(name => join(dir, name))),
  ];
  const version = (await runProcess([tc.cCompiler, '-dumpversion'], { cwd: root, env: tc.env })).stdout.trim().split('.')[0];
  for (const candidate of candidates) if (await validFile(candidate)) {
    try {
      const output = await runProcess([candidate, '--version'], { cwd: root, env: tc.env });
      const major = output.stdout.match(/\b(\d+)\.\d+(?:\.\d+)?\b/)?.[1];
      if (major === version) return candidate;
    } catch { /* Continue looking for the matching tool. */ }
  }
  throw new Error('Parallel GCC PGO requires gcov-tool matching the compiler version; set pgoTraining.gcovTool to its path.');
}

/** LLVM reserves a shared pool of value-profile nodes, sized by the average per site. */
export const DEFAULT_PGO_VALUE_COUNTERS_PER_SITE = 256;

export function validatePgoValueCountersPerSite(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 256) {
    throw new Error('PGO value counters per site must be an integer between 1 and 256.');
  }
  return value;
}

/** This is a Clang frontend/backend option, not a linker option. */
export function clangValueProfileFlags(value: number): string[] {
  return ['-mllvm', `-vp-counters-per-site=${validatePgoValueCountersPerSite(value)}`];
}

/** Detect a lossy training run even when the instrumented executable exits successfully. */
export function hasValueProfileCounterExhaustion(stderr: string): boolean {
  return /LLVM Profile Warning:[^\r\n]*Running out of static counters/i.test(stderr);
}
