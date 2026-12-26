/** Clank Builder: project configuration is ordinary TypeScript, not a second DSL. */
import { readFile, writeFile, mkdir, mkdtemp, rm, rename, lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { stableHash } from './extended.ts';
import { existsSync } from 'node:fs';
import { detectToolchain, defaultJobs, parseZigTarget } from './src/toolchains.ts';
import { parseDepfile, parseMsvcIncludes, ContentFingerprints, scanHeaders, validFile, type FileDigest } from './src/depfile.ts';
import { ArtifactCache } from './src/artifact-cache.ts';
import { acquireBuildLock, buildLockDirectory } from './src/build-lock.ts';
import { cpuFeaturesForTarget, cpuFeaturesHeader } from './src/cpu-features.ts';
import { cpuCompilerFlags, hasExplicitCpuTarget } from './src/cpu-compiler-flags.ts';
import { createConfigureHeaderTask, type ConfigureHeaderOptions } from './src/configure.ts';
import { createGeneratorTask } from './src/generators.ts';
import { resolveBuildPath } from './src/build-path.ts';
import { IncludeState, parseIncludeSearch, type DirectoryDigest } from './src/include-state.ts';
import { CommandError, displayCommand, runProcess } from './src/process.ts';
import { discoverSources, isSubPath, validateName } from './src/sources.ts';
import { zigDependencies, zigCImportDependencies } from './src/zig.ts';
import { arch as hostArchitecture, normalizeArchitecture } from './arch.ts';
import { BuildGraph, artifactKey } from './src/graph/build-graph.ts';
import { schedule, type SchedulerReport } from './src/scheduler/scheduler.ts';
import { DEFAULT_ACTION_MEMORY_MIB, resourcePolicy } from './src/scheduler/resources.ts';
import { WorkerPool, type WorkerLease } from './src/scheduler/worker-pool.ts';
import { openJobserver } from './src/scheduler/jobserver.ts';
import { mergeGccProfiles } from './src/pgo-workers.ts';
import { collectFiles, findGcovTool, findProfdata, hasProfileData, trainingFiles, DEFAULT_PGO_VALUE_COUNTERS_PER_SITE, validatePgoValueCountersPerSite, clangValueProfileFlags, hasValueProfileCounterExhaustion } from './src/pgo.ts';
import type { BuildOverrides, BuildResult, Definitions, LtoMode, PgoMode, PgoTrainingOptions, Profile, ProjectSettings, ResolvedCompiler, SourceInput, Target, BuildTask, TaskContext, GitCheckoutOptions, CrossTargetOptions, CrossTargetOverride, SchedulerOptions, IncrementalReport, FileInput, BuildGenerator } from './src/types.ts';

export { sourceTree, buildPath } from './src/types.ts';
export type { SourceTree, SourceInput, Target, TargetKind, ProjectSettings, BuildOverrides, BuildResult, ToolchainName, Profile, LtoMode, PgoMode, PgoTraining, PgoTrainingOptions, Definitions, BuildTask, TaskContext, GitCheckoutOptions, CrossTargetOptions, CrossTargetOverride, SchedulerOptions, IncrementalCacheOptions, IncrementalReport, FileInput, BuildGenerator } from './src/types.ts';

/** Name of the merged Clang profile expected in the PGO data directory. */
export const CLANG_MERGED_PROFILE = 'merged.profdata';

function runCommand(executor: WorkerPool | WorkerLease | undefined, argv: readonly string[],
  options: Parameters<typeof runProcess>[1]) {
  return executor ? executor.run({ argv, cwd: options.cwd, env: options.env },
    { signal: options.signal, printOutput: options.printOutput }) : runProcess(argv, options);
}

export function isClangDriver(tc: { name: string }): boolean {
  return tc.name === 'clang' || tc.name === 'clang-mingw';
}

/*
 * Profile-guided optimization flags, used for both compiling and linking.
 *
 * GCC writes one .gcda next to each object file and reads it back from the
 * same place, so the generate and use builds share one output directory (the
 * "-pgo" suffix in buildOne()). -fprofile-dir is deliberately not used: MinGW
 * GCC appends the absolute object path (with its drive letter) to it, producing
 * an invalid path, and every counter is silently dropped.
 *
 * Clang writes .profraw files into `dataDir`; they must be merged into
 * CLANG_MERGED_PROFILE (llvm-profdata merge) before the "use" build.
 */
function pgoFlags(pgo: Exclude<PgoMode, true>, tc: ResolvedCompiler, dataDir: string): string[] {
  if (!pgo) return [];
  if (tc.family === 'msvc' || tc.name === 'clang-cl') {
    throw new Error('PGO is supported with GCC/MinGW and Clang drivers, not MSVC-style toolchains.');
  }
  if (tc.name === 'zig') throw new Error('PGO is not supported with Zig; use a native GCC or Clang toolchain.');
  const clang = isClangDriver(tc);
  if (pgo === 'generate') {
    return clang
      ? [`-fprofile-generate=${dataDir}`]
      // threads run concurrently in the instrumented binary: keep counters exact
      : ['-fprofile-generate', '-fprofile-update=prefer-atomic'];
  }
  return clang
    ? [`-fprofile-use=${join(dataDir, CLANG_MERGED_PROFILE)}`, '-Wno-profile-instr-unprofiled']
    // -fprofile-correction tolerates counters from multi-threaded training runs
    : ['-fprofile-use', '-fprofile-correction', '-Wno-missing-profile'];
}

interface CachedAction { fingerprint: string; outputFingerprint: string; }
interface CachedTask extends CachedAction { dependencies?: string[]; searchPaths?: string[]; searchFingerprint?: string; }
interface CachedUnit extends CachedAction { dependencies: string[]; searchPaths: string[]; searchFingerprint: string; }
interface CacheFile { version: 3; units: Record<string, CachedUnit>; links: Record<string, CachedAction>; tasks: Record<string, CachedTask>; files: Record<string, FileDigest>; directories: Record<string, DirectoryDigest>; timings?: Record<string, number>; }
interface BuildUnit { source: string; object: string; depfile: string; args: string[]; includes: string[];
  zig?: { cache: string; inputs: string[]; modules: Record<string, string>; env: NodeJS.ProcessEnv }; }
interface BuildTargetData { target: Target; sources: string[]; objects: string[]; output: string; }

const EMPTY_CACHE = (): CacheFile => ({ version: 3, units: {}, links: {}, tasks: {}, files: {}, directories: {}, timings: {} });

function mergeIncremental(...reports: (IncrementalReport | undefined)[]): IncrementalReport {
  return reports.reduce<IncrementalReport>((a, b) => b ? {
    hashedFiles: a.hashedFiles + b.hashedFiles, reusedHashes: a.reusedHashes + b.reusedHashes,
    bytesRead: a.bytesRead + b.bytesRead, restoredObjects: a.restoredObjects + b.restoredObjects,
    restoredLinks: a.restoredLinks + b.restoredLinks,
  } : a, { hashedFiles: 0, reusedHashes: 0, bytesRead: 0, restoredObjects: 0, restoredLinks: 0 });
}

const COMPILER_ENV = ['PATH', 'CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH', 'OBJC_INCLUDE_PATH', 'INCLUDE',
  'LIB', 'LIBPATH', 'SDKROOT', 'MACOSX_DEPLOYMENT_TARGET', 'IPHONEOS_DEPLOYMENT_TARGET', 'TVOS_DEPLOYMENT_TARGET',
  'WATCHOS_DEPLOYMENT_TARGET', 'SOURCE_DATE_EPOCH', 'GCC_EXEC_PREFIX', 'COMPILER_PATH', 'CL', '_CL_', 'LINK', '_LINK_',
  'CCC_OVERRIDE_OPTIONS', 'DEVELOPER_DIR', 'VCToolsInstallDir', 'WindowsSdkDir', 'LANG', 'LC_ALL', 'LC_MESSAGES',
  'ZIG_LIB_DIR', 'ZIG_LIBC', 'ZIG_GLOBAL_CACHE_DIR', 'ZIG_LOCAL_CACHE_DIR'];

function environmentKey(env: NodeJS.ProcessEnv, names: readonly string[]): string {
  const values = [...new Set(names)].sort().map(name => [name, Object.entries(env).find(([key]) =>
    process.platform === 'win32' ? key.toLowerCase() === name.toLowerCase() : key === name)?.[1] ?? null]);
  return stableHash(JSON.stringify(values));
}

function mergeReports(...reports: (SchedulerReport | undefined)[]): SchedulerReport {
  return reports.reduce<SchedulerReport>((a, b) => b ? {
    actions: a.actions + b.actions, peakActive: Math.max(a.peakActive, b.peakActive),
    peakCpu: Math.max(a.peakCpu, b.peakCpu), peakReservedMiB: Math.max(a.peakReservedMiB, b.peakReservedMiB),
  } : a, { actions: 0, peakActive: 0, peakCpu: 0, peakReservedMiB: 0 });
}

function asDefinitions(definitions: Definitions | undefined, isMsvc: boolean): string[] {
  const result: string[] = [];
  for (const [key, value] of Object.entries(definitions ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(key)) throw new Error(`Invalid C macro name: ${key}`);
    const rhs = value === null ? '' : `=${typeof value === 'boolean' ? Number(value) : String(value)}`;
    result.push(`${isMsvc ? '/D' : '-D'}${key}${rhs}`);
  }
  return result;
}

function compileKind(source: string): 'c' | 'cxx' | 'asm' | 'zig' {
  const extension = extname(source);
  if (extension === '.zig') return 'zig';
  if (['.cc', '.cpp', '.cxx', '.mm'].includes(extension)) return 'cxx';
  if (extension === '.S' || extension === '.s') return 'asm';
  return 'c';
}

function ltoFlags(lto: LtoMode, tc: ResolvedCompiler): string[] {
  if (!lto) return [];
  if (tc.family === 'msvc') return ['/GL'];
  return (tc.name === 'zig' || tc.name === 'clang' || tc.name === 'clang-mingw') ? [`-flto=${lto}`] : ['-flto'];
}

function compileOptions(tc: ResolvedCompiler, profile: Profile, lto: LtoMode, kind: 'c' | 'cxx' | 'asm', pic: boolean, threads: boolean): string[] {
  if (tc.family === 'msvc') {
    const flags = ['/nologo', '/utf-8', '/W3', '/FS', '/showIncludes'];
    if (kind === 'c') flags.push('/std:c11', '/experimental:c11atomics', '/TC');
    else if (kind === 'cxx') flags.push('/std:c++20', '/TP', '/EHsc');
    else throw new Error('MSVC cannot compile .s/.S directly; use MASM with an explicit build step.');
    if (profile === 'debug') flags.push('/Od', '/Z7', '/MDd', '/D_DEBUG');
    else {
      flags.push('/O2', '/DNDEBUG', '/MD');
      if (profile === 'relwithdebinfo') flags.push('/Z7');
      flags.push(...ltoFlags(lto, tc));
    }
    return flags;
  }
  const flags = kind === 'c' ? ['-std=c11'] : kind === 'cxx' ? ['-std=c++20'] : [];
  flags.push('-Wall', '-Wextra');
  if (profile === 'debug') flags.push('-O0', '-g3');
  else {
    flags.push('-O3', '-DNDEBUG');
    if (profile === 'relwithdebinfo') flags.push('-g');
    flags.push(...ltoFlags(lto, tc));
  }
  if (pic) flags.push('-fPIC');
  if (threads) flags.push('-pthread');
  return flags;
}

function outputPath(dir: string, target: Target, tc: ResolvedCompiler): string {
  const stem = validateName(target.outputName ?? target.name);
  const platform = tc.targetPlatform ?? process.platform;
  if (target.kind === 'executable') return join(dir, 'bin', stem + (platform === 'win32' ? '.exe' : ''));
  if (target.kind === 'shared') {
    return join(dir, platform === 'win32' ? 'bin' : 'lib', platform === 'win32' ? `${stem}.dll` : platform === 'darwin' ? `lib${stem}.dylib` : `lib${stem}.so`);
  }
  return join(dir, 'lib', tc.family === 'msvc' ? `${stem}.lib` : `lib${stem}.a`);
}

async function loadCache(path: string): Promise<CacheFile> {
  try {
    const json: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (json && typeof json === 'object' && (json as CacheFile).version === 3) {
      const cache = json as CacheFile;
      cache.directories ??= {};
      const records = [cache.units, cache.links, cache.tasks, cache.files, cache.directories];
      const validAction = (value: CachedAction): boolean => value && typeof value.fingerprint === 'string' && typeof value.outputFingerprint === 'string';
      if (records.every(value => value && typeof value === 'object' && !Array.isArray(value)) &&
          Object.values(cache.links).every(validAction) && Object.values(cache.tasks).every(validAction) &&
          Object.values(cache.units).every(value => validAction(value) &&
            Array.isArray(value.dependencies) && value.dependencies.every(x => typeof x === 'string') &&
            Array.isArray(value.searchPaths) && value.searchPaths.every(x => typeof x === 'string') && typeof value.searchFingerprint === 'string')) return cache;
    }
  } catch { /* A corrupt cache only causes a rebuild. */ }
  return EMPTY_CACHE();
}

async function writeAtomic(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, value, 'utf8');
  await rename(tmp, path);
}

async function writeIfChanged(path: string, value: string): Promise<void> {
  try { if (await readFile(path, 'utf8') === value) return; } catch { /* New output. */ }
  await writeAtomic(path, value);
}

/** Relocate engine-owned state from older output trees without discarding it. */
async function migrateConfigurationCache(buildDir: string, cacheDir: string, migratePgo: boolean): Promise<void> {
  await mkdir(cacheDir, { recursive: true });
  for (const [oldName, newName] of [['cache.json', 'cache.json'], ['cache.in-progress', 'cache.in-progress'],
    ['.configure', 'configure'], ['.zig-cache', 'zig'], ['rsp', 'rsp'], ...(migratePgo ? [['pgo-data', 'pgo-data']] : [])]) {
    const previous = join(buildDir, oldName), current = join(cacheDir, newName);
    if (!existsSync(previous)) continue;
    if (existsSync(current)) await rm(previous, { recursive: true, force: true });
    else await rename(previous, current);
  }
}

function systemLib(value: string, tc: ResolvedCompiler): string[] {
  if (value.startsWith('-') || isAbsolute(value) || /\.(?:a|so|dylib|lib|o|obj)$/i.test(value)) return [value];
  return tc.family === 'msvc' ? [`${value}.lib`] : [`-l${value}`];
}

export default class ProjectBuilder {
  private readonly root: string;
  private readonly outputBase: string;
  private readonly settings: ProjectSettings;
  private readonly targets = new Map<string, Target>();
  private readonly tasks = new Map<string, BuildTask>();
  private readonly generators = new Map<string, BuildGenerator>();
  private outputScanBase?: string;
  private readonly hostExecutables = new Map<string, Target>();
  private readonly crossTargets = new Map<string, CrossTargetOptions>();
  private readonly legacySources: SourceInput[] = [];
  private legacyName = 'app';
  private legacyIcon?: string;

  constructor(settings: ProjectSettings = {}) {
    this.settings = { ...settings };
    this.root = resolve(settings.rootDir ?? process.cwd());
    this.outputBase = resolve(this.root, settings.buildDir ?? 'build');
    if (!isSubPath(this.root, this.outputBase)) {
      throw new Error('Build directory must be a child of the project root, not the root itself.');
    }
    const first = relative(this.root, this.outputBase).split(sep)[0].toLowerCase();
    if (new Set(['src', 'examples', 'include', 'lib', 'tests', 'tools', 'builder', 'node_modules', '.git', '.hg', '.clank-lock']).has(first)) {
      throw new Error(`Refusing a build output directory inside protected source tree: ${this.outputBase}`);
    }
  }

  /** Return the canonical project root for tool invocation and run scripts. */
  projectRoot(): string { return this.root; }

  /** Enable the complete PGO pipeline. Use a release or relwithdebinfo build. */
  setPGO(enabled: boolean): this { this.settings.pgo = enabled; return this; }

  /** Run the instrumented executable once per file; folders are expanded recursively. */
  setPGOTraining(inputs: readonly string[], options: PgoTrainingOptions = {}): this {
    this.settings.pgoTraining = { ...options, inputs: [...inputs] };
    return this;
  }

  /** Register an arbitrary TypeScript build task, such as code generation. */
  addTask(task: BuildTask): this {
    validateName(task.name);
    if (this.tasks.has(task.name) || this.targets.has(task.name) || this.hostExecutables.has(task.name)) throw new Error(`Duplicate task name: ${task.name}`);
    if ((task.outputs ?? []).some(x => typeof x === 'string' && !isSubPath(this.root, resolve(this.root, x)))) {
      throw new Error(`Task ${task.name}: outputs must be inside the project`);
    }
    this.tasks.set(task.name, task);
    return this;
  }

  addConfigureHeader(options: ConfigureHeaderOptions): this {
    return this.addTask(createConfigureHeaderTask(options));
  }

  addGenerator(generator: BuildGenerator): this {
    this.addTask(createGeneratorTask(generator));
    this.generators.set(generator.name, generator);
    return this;
  }

  addHostExecutable(name: string, options: Omit<Target, 'name' | 'kind'>): this {
    validateName(name);
    if (this.targets.has(name) || this.hostExecutables.has(name) || this.tasks.has(name)) throw new Error(`Duplicate target name: ${name}`);
    this.hostExecutables.set(name, { ...options, name, kind: 'executable' });
    return this;
  }

  private taskNames(initial: readonly string[]): Set<string> {
    const key = (input: FileInput) => typeof input === 'string' ? resolve(this.root, input) : `build:${input.path}`;
    const owners = new Map<string, string[]>();
    for (const task of this.tasks.values()) for (const output of task.outputs ?? []) {
      const names = owners.get(key(output)) ?? []; names.push(task.name); owners.set(key(output), names);
    }
    const pending = [...initial], selected = new Set<string>();
    for (let i = 0; i < pending.length; i++) {
      const name = pending[i]; if (selected.has(name)) continue;
      const task = this.tasks.get(name); if (!task) throw new Error(`Unknown build task: ${name}`);
      selected.add(name); pending.push(...(task.dependencies ?? []));
      for (const input of task.inputs ?? []) pending.push(...(owners.get(key(input)) ?? []));
    }
    return selected;
  }

  /**
   * Check out a pinned Git dependency before compiling targets which require it.
   * No Git hooks or shell commands are executed by the builder. A complete
   * commit SHA is mandatory so a moved tag cannot change the source silently.
   */
  addGitCheckout(options: GitCheckoutOptions): this {
    const name = validateName(options.name);
    const directory = resolve(this.root, options.directory);
    const commit = options.commit.toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`Git checkout ${name} requires a 40-character commit SHA`);
    if (!options.repository.trim() || !options.ref.trim() || options.ref.startsWith('-')) {
      throw new Error(`Git checkout ${name}: invalid repository or ref`);
    }
    if (!isSubPath(this.root, directory) || directory === this.outputBase || isSubPath(this.outputBase, directory)) {
      throw new Error(`Git checkout ${name}: destination must be inside the project and outside the build directory`);
    }
    const marker = join(directory, '.clank-checkout.json');
    const fingerprint = stableHash(JSON.stringify({ repository: options.repository, ref: options.ref, commit }));
    const verify = async (ctx: TaskContext): Promise<void> => {
      const actual = (await runProcess(['git', '-C', directory, 'rev-parse', 'HEAD'], {
        cwd: ctx.rootDir, env: ctx.env,
      })).stdout.trim().toLowerCase();
      if (actual !== commit) {
        throw new Error(`Git checkout ${name} is at ${actual}; expected ${commit}. Remove ${directory} to restore the pinned version.`);
      }
      const status = (await runProcess(['git', '-C', directory, 'status', '--porcelain', '--untracked-files=all'], {
        cwd: ctx.rootDir, env: ctx.env,
      })).stdout;
      const changes = status.split(/\r?\n/).filter(line =>
        line.length > 0 && line !== '?? .clank-checkout.json');
      if (changes.length) {
        throw new Error(`Git checkout ${name} has modified or untracked files: ${directory}\n${changes.join('\n')}`);
      }
      const recorded = JSON.parse(await readFile(marker, 'utf8')) as { fingerprint?: string };
      if (recorded.fingerprint !== fingerprint) {
        throw new Error(`Git checkout ${name} has a stale source marker. Remove ${directory} to refresh it.`);
      }
    };
    return this.addTask({
      name,
      version: fingerprint,
      outputs: [relative(this.root, marker)],
      verify,
      action: async ctx => {
        let exists = false;
        try {
          const info = await lstat(directory);
          if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Unsafe Git destination: ${directory}`);
          exists = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (exists) {
          if (!existsSync(join(directory, '.git'))) {
            throw new Error(`Cannot reuse a non-Git directory: ${directory}`);
          }
          const actual = (await runProcess(['git', '-C', directory, 'rev-parse', 'HEAD'], {
            cwd: ctx.rootDir, env: ctx.env,
          })).stdout.trim().toLowerCase();
          if (actual !== commit) {
            throw new Error(`Git checkout ${name} is at ${actual}; expected ${commit}. Remove ${directory} to update it.`);
          }
        } else {
          await mkdir(dirname(directory), { recursive: true });
          try {
            await runProcess(['git', 'clone', '--depth', '1', '--branch', options.ref, '--', options.repository, directory], {
              cwd: ctx.rootDir, env: ctx.env, printOutput: true,
            });
          } catch (error) {
            await rm(directory, { recursive: true, force: true });
            throw error;
          }
          const actual = (await runProcess(['git', '-C', directory, 'rev-parse', 'HEAD'], {
            cwd: ctx.rootDir, env: ctx.env,
          })).stdout.trim().toLowerCase();
          if (actual !== commit) {
            await rm(directory, { recursive: true, force: true });
            throw new Error(`Git checkout ${name}: ${options.ref} resolved to ${actual}, expected ${commit}`);
          }
        }
        await writeAtomic(marker, JSON.stringify({ repository: options.repository, ref: options.ref, commit, fingerprint }) + '\n');
        await verify(ctx);
      },
    });
  }

  /** Register a platform build in TypeScript, not through CLI arguments.
   * Each registered triple produces its own independent build and cache.
   */
  addCrossTarget(triple: string, options: CrossTargetOptions = {}): this {
    const parsed = parseZigTarget(triple);
    const name = parsed.triple ?? 'native';
    if (this.crossTargets.has(name)) throw new Error(`Duplicate cross target: ${name}`);
    for (const [targetName, overrides] of Object.entries(options.targets ?? {})) {
      validateName(targetName);
      if (overrides.sources?.length === 0) throw new Error(`Cross target ${name}: ${targetName} has no sources`);
    }
    this.crossTargets.set(name, options);
    return this;
  }

  /** True when build() will produce the registered platform matrix. */
  hasCrossTargets(): boolean { return this.crossTargets.size !== 0; }

  /** Define independently buildable C/C++ targets; dependencies form a DAG. */
  addTarget(target: Target): this {
    const name = validateName(target.name);
    if (this.targets.has(name) || this.tasks.has(name)) throw new Error(`Duplicate build target: ${name}`);
    if (target.sources.length === 0) throw new Error(`Target ${name} has no sources`);
    this.targets.set(name, { ...target });
    return this;
  }
  addExecutable(name: string, options: Omit<Target, 'name' | 'kind'>): this { return this.addTarget({ name, kind: 'executable', ...options }); }
  addStaticLibrary(name: string, options: Omit<Target, 'name' | 'kind'>): this { return this.addTarget({ name, kind: 'static', ...options }); }
  addSharedLibrary(name: string, options: Omit<Target, 'name' | 'kind'>): this { return this.addTarget({ name, kind: 'shared', ...options }); }

  /** Compatibility with the original script's one-executable API. */
  addFolderRecursivelyToProject(folderPath: string): Promise<void> {
    this.legacySources.push({ kind: 'source-tree', directory: folderPath,
      extensions: ['.c', '.h','.cc', '.cpp', '.cxx', '.hpp', '.s', '.S', '.m', '.mm', '.zig'], exclude: [] });
    return Promise.resolve();
  }
  addFileToProject(file: string): void { this.legacySources.push(file); }
  setGeneralCompilerFlags(flags: string[]): void { this.settings.commonFlags = [...flags]; }
  setCppCompilerFlags(flags: string[]): void { this.settings.cxxFlags = [...flags]; }
  setLinkerFlags(flags: string[]): void { this.settings.linkFlags = [...flags]; }
  setCompilerMacros(macros: string[]): void {
    this.settings.defines = Object.fromEntries(macros.map(x => { const index = x.indexOf('='); return index < 0 ? [x, null] : [x.slice(0, index), x.slice(index + 1)]; }));
  }
  setExecutableData(name: string, icon?: string): void { this.legacyName = validateName(name); this.legacyIcon = icon; }
  setDirectoryPath(folder: string): void {
    throw new Error(`setDirectoryPath(${folder}) is replaced by the constructor's buildDir option.`);
  }
  setForceCompiledHeaderFiles(files: string[]): void {
    if (files.length) throw new Error('Do not compile headers as objects. Use includeDirs and dependency tracking.');
  }
  setMainExecutableFile(filePath: string): void { this.addFileToProject(filePath); }
  setUseClangCppAsDefault(_enabled: boolean): void { /* The driver is selected per source language automatically. */ }

  setCPUFeatures(enabled: boolean): this { this.settings.cpuFeatures = enabled; return this; }

  private graph(only: readonly string[] | undefined): Target[] {
    const resolved: Target[] = [];
    const state = new Map<string, 'visiting' | 'done'>();
    const roots = only?.length ? [...only] : [...this.targets.keys()];
    const requested = new Set(roots);
    for (const root of roots) {
      if (state.get(root) === 'done') continue;
      const stack: { name: string; next: number }[] = [{ name: root, next: 0 }];
      while (stack.length) {
        const frame = stack[stack.length - 1];
        const target = this.targets.get(frame.name);
        if (!target) throw new Error(`Unknown target or dependency: ${frame.name}`);
        state.set(frame.name, 'visiting');
        const dependencies = target.dependencies ?? [];
        if (frame.next === dependencies.length) {
          state.set(frame.name, 'done'); resolved.push(target); stack.pop();
          for (const name of this.taskNames(target.tasks ?? [])) {
            const tool = this.generators.get(name)?.tool;
            if (tool && typeof tool === 'object' && 'target' in tool && this.targets.has(tool.target) && !requested.has(tool.target)) {
              requested.add(tool.target); roots.push(tool.target);
            }
          }
          continue;
        }
        const name = dependencies[frame.next++];
        if (state.get(name) === 'visiting') throw new Error(`Cyclic target dependency at ${name}`);
        if (state.get(name) !== 'done') stack.push({ name, next: 0 });
      }
    }
    return resolved;
  }

  private makeUnits(target: Target, sources: readonly string[], dir: string, tc: ResolvedCompiler, profile: Profile, lto: LtoMode,
    pgo: readonly string[] = [], cpuHeader?: string, zig?: ResolvedCompiler, zigEnv?: NodeJS.ProcessEnv, cpuDefinitions: Definitions = {}, cacheDir = dir,
    cpuFlags: readonly string[] = []): BuildUnit[] {
    const includePaths = [...(this.settings.includeDirs ?? []), ...(target.includeDirs ?? [])].map(p => resolveBuildPath(this.root, dir, p));
    const platform = tc.targetPlatform ?? process.platform;
    const operatingSystem = platform === 'win32' ? 'windows' : platform === 'linux' ? 'linux' : platform === 'darwin' ? 'macos' : 'other';
    const architecture = tc.hostArch === 'arm64' ? 'arm64' : tc.hostArch === 'x64' ? 'x86_64' : 'other';
    const defines = {
      ...this.settings.defines, ...target.defines,
      CLANK_OPERATING_SYSTEM: JSON.stringify(operatingSystem),
      CLANK_ARCHITECTURE: JSON.stringify(architecture),
    };
    const isMsvc = tc.family === 'msvc';
    return sources.map(source => {
      const kind = compileKind(source);
      const hash = stableHash(source).slice(0, 12);
      const object = join(dir, 'obj', target.name, `${basename(source).replace(/[^\w.-]/g, '_')}-${hash}.${isMsvc ? 'obj' : 'o'}`);
      const depfile = object + '.d';
      if (kind === 'zig') {
        if (!zig || !zigEnv) throw new Error('Zig compiler was not resolved');
        const cache = join(cacheDir, 'zig', target.name, hash);
        const inputs = (target.zigInputs ?? []).map(input => resolveBuildPath(this.root, dir, input));
        const cpu = tc.hostArch === 'x64' ? 'x86_64' : tc.hostArch === 'arm64' ? 'aarch64' : tc.hostArch === 'x86' ? 'x86' : tc.hostArch;
        const destination = tc.name === 'zig' ? tc.targetTriple
          : `${cpu}-${platform === 'darwin' ? 'macos' : platform === 'win32' ? `windows-${isMsvc ? 'msvc' : 'gnu'}`
            : platform === 'linux' ? `linux-${tc.targetTriple?.includes('musl') ? 'musl' : 'gnu'}` : platform}`;
        const modules = Object.fromEntries(Object.entries(target.zigModules ?? {}).map(([name, path]) => {
          if (!/^[A-Za-z_][A-Za-z_0-9.-]*$/.test(name) || ['root', 'std', 'builtin'].includes(name)) {
            throw new Error(`Invalid Zig module name: ${name}`);
          }
          return [name, resolveBuildPath(this.root, dir, path)];
        }));
        const moduleFlags = ['-O', profile === 'debug' ? 'Debug' : 'ReleaseFast',
          ...(destination ? ['-target', destination] : []),
          ...(target.pic ?? target.kind === 'shared' ? ['-fPIC'] : []),
          ...asDefinitions({ ...cpuDefinitions, ...defines }, false),
          ...includePaths.flatMap(path => ['-I', path]),
          ...(this.settings.zigFlags ?? []), ...(target.zigFlags ?? [])];
        const imports = (self: string) => Object.keys(modules).filter(name => name !== self).flatMap(name => ['--dep', name]);
        const args = [zig.cCompiler, 'build-obj', '-fllvm', '-fcompiler-rt', '-lc', '-j1',
          ...(profile === 'release' ? ['-fstrip'] : ['-fno-strip']),
          ...moduleFlags, ...imports('root'), `-Mroot=${source}`,
          ...Object.entries(modules).flatMap(([name, path]) => [...moduleFlags, ...imports(name), `-M${name}=${path}`]),
          '--cache-dir', cache, '--global-cache-dir', zigEnv.ZIG_GLOBAL_CACHE_DIR!, `-femit-bin=${object}`];
        return { source, object, depfile, args, includes: [...includePaths, ...inputs], zig: { cache, inputs, modules, env: zigEnv } };
      }
      const compiler = kind === 'cxx' ? tc.cxxCompiler : tc.cCompiler;
      const userFlags = [...(this.settings.commonFlags ?? []),
        ...(kind === 'cxx' ? [...(this.settings.cxxFlags ?? []), ...(target.cxxFlags ?? [])]
          : [...(this.settings.cFlags ?? []), ...(target.cFlags ?? [])])];
      const flags = [
        ...compileOptions(tc, profile, lto, kind, target.pic ?? target.kind === 'shared', target.threads ?? this.settings.threads ?? false),
        ...(kind !== 'asm' && !hasExplicitCpuTarget(userFlags) ? cpuFlags : []),
        ...(kind === 'asm' ? [] : pgo),
        ...asDefinitions(defines, isMsvc),
        ...(cpuHeader && kind !== 'asm' ? (isMsvc ? [`/FI${cpuHeader}`] : ['-include', cpuHeader]) : []),
        ...includePaths.map(p => isMsvc ? `/I${p}` : `-I${p}`),
        ...(this.settings.commonFlags ?? []),
        ...(kind === 'cxx' ? [...(this.settings.cxxFlags ?? []), ...(target.cxxFlags ?? [])]
          : kind === 'asm' ? [...(this.settings.asmFlags ?? []), ...(target.asmFlags ?? [])]
            : [...(this.settings.cFlags ?? []), ...(target.cFlags ?? [])]),
      ];
      const driverArgs = kind === 'cxx' ? (tc.cxxCompilerArgs ?? []) : (tc.cCompilerArgs ?? []);
      const args = isMsvc
        ? [compiler, ...driverArgs, ...flags, '/c', source, `/Fo${object}`]
        : [compiler, ...driverArgs, ...flags, '-MD', '-MF', depfile, '-MT', object, '-c', source, '-o', object];
      return { source, object, depfile, args, includes: includePaths };
    });
  }

  private linkArgs(target: Target, units: BuildUnit[], targetData: Map<string, BuildTargetData>, dir: string, tc: ResolvedCompiler, profile: Profile, lto: LtoMode, pgo: readonly string[] = []): string[] {
    const output = outputPath(dir, target, tc);
    if (target.kind === 'static') {
      if (tc.librarianStyle === 'apple-libtool') return [tc.librarian, '-static', '-D', '-o', output, ...units.map(unit => unit.object)];
      return tc.family === 'msvc'
        ? [tc.librarian, '/NOLOGO', `/OUT:${output}`, ...units.map(x => x.object)]
        : [tc.librarian, ...(tc.librarianArgs ?? []), 'rcs', output, ...units.map(x => x.object)];
    }
    const dependencyOutputs: string[] = [];
    const seen = new Set<string>();
    const queue = [...(target.dependencies ?? [])];
    for (let i = 0; i < queue.length; i++) {
      const name = queue[i];
      if (seen.has(name)) continue;
      seen.add(name);
      const data = targetData.get(name);
      if (!data) throw new Error(`Unknown target dependency: ${name}`);
      if (data.target.kind === 'executable') throw new Error(`Cannot link an executable as a dependency: ${name}`);
      queue.push(...(data.target.dependencies ?? []));
    }
    // Consumers must precede providers for single-pass archive linkers.
    const incoming = new Map([...seen].map(name => [name, 0]));
    for (const name of seen) for (const child of new Set(targetData.get(name)!.target.dependencies ?? [])) {
      incoming.set(child, incoming.get(child)! + 1);
    }
    const ordered = [...seen].filter(name => incoming.get(name) === 0);
    for (let i = 0; i < ordered.length; i++) {
      const name = ordered[i];
      const data = targetData.get(name)!;
      dependencyOutputs.push(data.target.kind === 'shared' && (tc.targetPlatform ?? process.platform) === 'win32'
        ? join(dir, 'lib', validateName(data.target.outputName ?? data.target.name) + (tc.family === 'msvc' ? '.lib' : '.dll.a'))
        : data.output);
      for (const child of new Set(data.target.dependencies ?? [])) {
        const count = incoming.get(child)! - 1;
        incoming.set(child, count);
        if (!count) ordered.push(child);
      }
    }
    const libs = new Set([...(this.settings.libraries ?? []), ...(target.libraries ?? [])]);
    for (const name of ordered) for (const lib of targetData.get(name)!.target.libraries ?? []) libs.add(lib);
    const threadEnabled = target.threads ?? this.settings.threads ?? false;
    const isCxx = units.some(x => compileKind(x.source) === 'cxx') || [...seen].some(n => targetData.get(n)?.sources.some(s => compileKind(s) === 'cxx'));
    if (tc.family === 'msvc') {
      const flags = ['/NOLOGO', `/OUT:${output}`, ...units.map(x => x.object), ...dependencyOutputs,
        ...[...libs].flatMap(l => systemLib(l, tc)), ...(this.settings.linkFlags ?? []), ...(target.linkFlags ?? [])];
      if (target.kind === 'shared') flags.push('/DLL', `/IMPLIB:${join(dir, 'lib', validateName(target.outputName ?? target.name) + '.lib')}`);
      if (profile !== 'release') flags.push('/DEBUG');
      if (lto && profile !== 'debug') flags.push('/LTCG');
      return [tc.linker, ...flags];
    }
    const driver = isCxx ? tc.cxxCompiler : tc.cCompiler;
    const dependentShared = [...seen].some(n => targetData.get(n)?.target.kind === 'shared');
    const platform = tc.targetPlatform ?? process.platform;
    const rpath = dependentShared && platform !== 'win32'
      ? [platform === 'darwin' ? `-Wl,-rpath,${target.kind === 'shared' ? '@loader_path' : '@loader_path/../lib'}`
        : `-Wl,-rpath,${target.kind === 'shared' ? '$ORIGIN' : '$ORIGIN/../lib'}`] : [];
    return [driver, ...(isCxx ? (tc.cxxCompilerArgs ?? []) : (tc.cCompilerArgs ?? [])), ...units.map(x => x.object), ...dependencyOutputs,
      ...[...libs].flatMap(l => systemLib(l, tc)),
      ...((target.kind === 'shared') ? [platform === 'darwin' ? '-dynamiclib' : '-shared',
        ...(platform === 'darwin' ? [`-Wl,-install_name,@rpath/${basename(output)}`] :
          platform === 'linux' ? [`-Wl,-soname,${basename(output)}`] : [])] : []),
      // GNU Windows drivers use winpthreads too (MSVC returned above).
      ...(threadEnabled ? ['-pthread'] : []), ...ltoFlags(lto, tc), ...pgo, ...(tc.name === 'clang' && lto && platform === 'linux' ? ['-fuse-ld=lld'] : []), ...rpath,
      ...(target.kind === 'shared' && (tc.targetPlatform ?? process.platform) === 'win32' ? [`-Wl,--out-implib,${join(dir, 'lib', validateName(target.outputName ?? target.name) + '.dll.a')}`] : []),
      ...(this.settings.linkFlags ?? []), ...(target.linkFlags ?? []), '-o', output];
  }

  private async responseCommand(command: readonly string[], dir: string, target: Target, tc: ResolvedCompiler): Promise<string[]> {
    const threshold = this.settings.responseFileThreshold ?? (process.platform === 'win32' ? 12000 : 32000);
    if (command.join(' ').length < threshold) return [...command];
    const filename = join(dir, 'rsp', `${target.name}.rsp`);
    await mkdir(dirname(filename), { recursive: true });
    if (target.kind === 'static' && tc.librarianStyle === 'apple-libtool') {
      const objects = command.slice(5);
      if (objects.some(path => /[\r\n]/.test(path))) throw new Error('Apple libtool filelists cannot contain newline characters in object paths');
      await writeFile(filename, objects.join('\n') + '\n');
      return [...command.slice(0, 5), '-filelist', filename];
    }
    // GCC, MinGW and GNU ar parse @files with libiberty's buildargv(): a backslash
    // escapes the next character, so Windows paths must have them doubled. MSVC
    // tools and the LLVM-based drivers (Clang, Zig) on Windows use
    // CommandLineToArgvW-style rules instead.
    const gnuQuoting = tc.family !== 'msvc' &&
      !(process.platform === 'win32' && (tc.name.startsWith('clang') || tc.name === 'zig'));
    const quote = (value: string): string => {
      if (gnuQuoting) {
        const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        return /[\s'"]/u.test(value) ? `"${escaped}"` : escaped;
      }
      if (!/[\s"']/u.test(value)) return value;
      if (process.platform === 'win32') {
        return `"${value.replace(/(\\*)"/g, (_full, slashes: string) => slashes + slashes + '\\"').replace(/(\\+)$/g, '$1$1')}"`;
      }
      return JSON.stringify(value);
    };
    // Zig is a multi-call driver: cc/c++/ar must remain before the response file.
    // A response like `zig @args.rsp` would interpret @args.rsp as a Zig command.
    const prefixLength = tc.name === 'zig' && ['cc', 'c++', 'ar'].includes(command[1]) ? 2 : 1;
    const content = command.slice(prefixLength).map(quote).join('\n') + '\n';
    if (process.platform === 'win32' && tc.family === 'msvc') {
      // MSVC link.exe and lib.exe accept UTF-16LE response files. GNU uses UTF-8.
      await writeFile(filename, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, 'utf16le')]));
    } else await writeFile(filename, content, 'utf8');
    return [...command.slice(0, prefixLength), `@${filename}`];
  }

  async clean(): Promise<void> {
    const release = await acquireBuildLock(this.outputBase);
    try { await this.cleanUnlocked(); } finally { await release(); }
  }

  private async cleanUnlocked(): Promise<void> {
    if (!isSubPath(this.root, this.outputBase)) throw new Error('Unsafe clean path');
    if (!(await validFile(join(this.outputBase, '.bruga-build.json')))) {
      if (!existsSync(this.outputBase)) return;
      throw new Error(`Refusing to clean non-Bruga directory: ${this.outputBase}`);
    }
    const marker: unknown = JSON.parse(await readFile(join(this.outputBase, '.bruga-build.json'), 'utf8'));
    if (!marker || typeof marker !== 'object' || (marker as { root?: string }).root !== this.root) {
      throw new Error(`Refusing to clean a build directory belonging to another project: ${this.outputBase}`);
    }
    await rm(this.outputBase, { recursive: true, force: true });
  }

  private cacheDirectory(options: BuildOverrides = {}): string {
    return resolve(this.root, ((options.cache || {}).directory ?? (this.settings.cache || {}).directory) || '.clank-cache');
  }

  private configurationCache(dir: string, options: BuildOverrides): string {
    return join(this.cacheDirectory(options), 'builds', stableHash(this.outputBase).slice(0, 16), basename(dir));
  }

  /** Build all registered platform targets, or a normal native build when none exist. */
  async build(options: BuildOverrides = {}): Promise<BuildResult> {
    if (options.dryRun) return await this.buildUnlocked(options);
    const release = await acquireBuildLock(this.outputBase);
    let workers: WorkerPool | undefined;
    try {
      workers = new WorkerPool(options.jobs ?? this.settings.jobs ?? defaultJobs());
      const result = await this.buildUnlocked(options, workers);
      return { ...result, workers: workers.report };
    } finally { try { await workers?.close(); } finally { await release(); } }
  }

  private async claimOutput(): Promise<void> {
    await mkdir(this.outputBase, { recursive: true });
    const markerPath = join(this.outputBase, '.bruga-build.json');
    if (await validFile(markerPath)) {
      const existing: unknown = JSON.parse(await readFile(markerPath, 'utf8'));
      if (!existing || typeof existing !== 'object' || (existing as { root?: string }).root !== this.root) {
        throw new Error(`Build directory belongs to a different project: ${this.outputBase}`);
      }
    } else if ((await (await import('node:fs/promises')).readdir(this.outputBase)).length > 0) {
      throw new Error(`Refusing to use an existing unowned build directory: ${this.outputBase}`);
    } else await writeAtomic(markerPath, JSON.stringify({ root: this.root, version: 1 }) + '\n');
  }

  private async buildUnlocked(options: BuildOverrides, workers?: WorkerPool): Promise<BuildResult> {
    const explicitHost = options.only?.filter(name => this.hostExecutables.has(name)) ?? [];
    const productOnly = options.only?.filter(name => !this.hostExecutables.has(name));
    const productTargets = productOnly && !productOnly.length ? [] : this.graph(productOnly);
    const required = new Set(explicitHost);
    if (!productTargets.length && !options.only) for (const name of this.hostExecutables.keys()) required.add(name);
    for (const target of productTargets) for (const taskName of this.taskNames(target.tasks ?? [])) {
      const tool = this.generators.get(taskName)?.tool;
      if (tool && typeof tool === 'object' && 'target' in tool && this.hostExecutables.has(tool.target)) required.add(tool.target);
    }
    let hostResult: BuildResult | undefined;
    const hostTools: Record<string, string> = {};
    if (required.size) {
      if (!options.dryRun) await this.claimOutput();
      const host = new ProjectBuilder({ ...this.settings, ...this.settings.host,
        host: undefined, rootDir: this.root, buildDir: relative(this.root, join(this.outputBase, 'host-tools')),
        toolchain: this.settings.host?.toolchain ?? 'auto', toolchainDir: this.settings.host?.toolchainDir,
        profile: this.settings.host?.profile ?? 'release', lto: this.settings.host?.lto ?? false,
        pgo: false, pgoTraining: undefined });
      host.outputScanBase = this.outputScanBase ?? this.outputBase;
      for (const [name, target] of this.targets) host.targets.set(name, target);
      for (const [name, target] of this.hostExecutables) host.targets.set(name, target);
      for (const [name, task] of this.tasks) host.tasks.set(name, task);
      for (const [name, generator] of this.generators) host.generators.set(name, generator);
      const release = options.dryRun ? undefined : await acquireBuildLock(host.outputBase);
      try { hostResult = await host.buildUnlocked({ only: [...required], jobs: options.jobs,
        scheduler: options.scheduler, cache: options.cache, rebuild: options.rebuild,
        verbose: options.verbose, explain: options.explain, dryRun: options.dryRun }, workers); }
      finally { await release?.(); }
      for (const name of this.hostExecutables.keys()) if (hostResult.outputs[name]) hostTools[name] = hostResult.outputs[name];
    }
    if (!productTargets.length && hostResult) return { ...hostResult, hostTools };
    const result = await this.buildProducts({ ...options, only: productOnly }, workers, hostTools);
    return hostResult ? { ...result, hostTools,
      compiled: result.compiled + hostResult.compiled, reused: result.reused + hostResult.reused,
      linked: result.linked + hostResult.linked, durationMs: result.durationMs + hostResult.durationMs,
      scheduler: mergeReports(hostResult.scheduler, result.scheduler),
      incremental: mergeIncremental(hostResult.incremental, result.incremental) } : result;
  }

  private async buildProducts(options: BuildOverrides, workers?: WorkerPool, hostTools: Readonly<Record<string, string>> = {}): Promise<BuildResult> {
    if (!this.crossTargets.size) return await this.buildOne(options, undefined, undefined, undefined, workers, hostTools);
    if (options.pgo ?? this.settings.pgo) throw new Error('PGO is not supported for cross-target matrices; use a native GCC or Clang build.');
    if (options.toolchain && options.toolchain !== 'zig' && options.toolchain !== 'auto') {
      throw new Error('Registered cross targets require Zig; remove --compiler or choose zig.');
    }
    const started = performance.now();
    const results: Record<string, BuildResult> = Object.create(null) as Record<string, BuildResult>;
    const outputs: Record<string, string> = {};
    let compiled = 0, reused = 0, linked = 0;
    let scheduler = mergeReports();
    for (const [triple, configuration] of this.crossTargets) {
      console.log(`[cross] ${triple}`);
      const result = await this.buildOne({ ...options, toolchain: 'zig' }, triple, configuration, undefined, workers, hostTools);
      results[triple] = result;
      scheduler = mergeReports(scheduler, result.scheduler);
      compiled += result.compiled;
      reused += result.reused;
      linked += result.linked;
      for (const [name, path] of Object.entries(result.outputs)) outputs[`${triple}:${name}`] = path;
    }
    return {
      outputs, compiled, reused, linked, durationMs: performance.now() - started,
      toolchain: 'zig', arch: 'unknown', buildDir: this.outputBase,
      crossTargets: results, scheduler, incremental: mergeIncremental(...Object.values(results).map(result => result.incremental)),
    };
  }

  private async buildWithPgo(
    options: BuildOverrides, tc: ResolvedCompiler, targets: readonly Target[], dir: string, pgoDir: string, workers?: WorkerPool, hostTools: Readonly<Record<string, string>> = {},
  ): Promise<BuildResult> {
    const started = performance.now();
    // Validate the compiler before compiling anything or executing training inputs.
    pgoFlags('generate', tc, pgoDir);
    if (tc.hostArch !== normalizeArchitecture(process.arch) || (tc.targetPlatform && tc.targetPlatform !== process.platform)) {
      throw new Error('Automatic PGO training requires a native executable for this host.');
    }
    const training = options.pgoTraining ?? this.settings.pgoTraining;
    if (!training) throw new Error('Automatic PGO requires setPGOTraining([...]) or pgoTraining.inputs.');
    const executables = targets.filter(target => target.kind === 'executable');
    const target = training.target ? executables.find(target => target.name === training.target) :
      executables.length === 1 ? executables[0] : undefined;
    if (!target) throw new Error('PGO training requires one selected executable; specify pgoTraining.target when there are multiple.');
    if (training.timeoutMs !== undefined && (!Number.isSafeInteger(training.timeoutMs) || training.timeoutMs < 1)) {
      throw new Error('PGO training timeoutMs must be a positive integer.');
    }
    if (training.jobs !== undefined && (!Number.isSafeInteger(training.jobs) || training.jobs < 1)) {
      throw new Error('PGO training jobs must be a positive integer.');
    }
    if (training.memoryMiB !== undefined && (!Number.isFinite(training.memoryMiB) || training.memoryMiB <= 0)) {
      throw new Error('PGO training memoryMiB must be positive.');
    }
    const jobs = options.jobs ?? this.settings.jobs ?? defaultJobs();
    const schedulerSettings: SchedulerOptions = {
      ...this.settings.scheduler, ...options.scheduler,
      pools: { ...this.settings.scheduler?.pools, ...options.scheduler?.pools },
    };
    const policy = resourcePolicy(jobs, schedulerSettings);
    const trainingPolicy = { ...policy, pools: { ...policy.pools,
      profile: Math.min(policy.pools.profile, training.jobs ?? jobs) } };
    const cwd = resolve(this.root, training.cwd ?? '.');
    if (!(await lstat(cwd)).isDirectory()) throw new Error(`PGO training cwd is not a directory: ${cwd}`);
    const cacheDirectory = resolve(this.root, (options.cache && options.cache.directory) ||
      (this.settings.cache && this.settings.cache.directory) || '.clank-cache');
    const files = await trainingFiles(this.root, this.outputBase, training, [cacheDirectory]);
    const runs = files.map(file => ({ file, args: typeof training.args === 'function' ? [...training.args(file)] : [...(training.args ?? []), file] }));
    const clang = isClangDriver(tc);
    const valueCounters = validatePgoValueCountersPerSite(options.pgoValueCountersPerSite ?? this.settings.pgoValueCountersPerSite ?? DEFAULT_PGO_VALUE_COUNTERS_PER_SITE);
    const profdata = clang ? await findProfdata(tc, this.root, training.profdata) : undefined;
    const gcovTool = !clang && runs.length > 1 && jobs > 1 && trainingPolicy.pools.profile > 1
      ? await findGcovTool(tc, this.root, training.gcovTool) : undefined;
    // Keep compiler selection stable across both phases, even when configured as auto.
    const phaseOptions = { ...options, toolchain: tc.name, toolchainDir: dirname(tc.cCompiler), rebuild: true };
    const completedTasks = new Set<string>();
    console.log('[PGO 1/4] Building instrumented executable');
    if (clang) console.log(`[PGO] Clang static value-profile reservation: ${valueCounters} counters/site (average)`);
    const generated = await this.buildOne({ ...phaseOptions, pgo: 'generate' }, undefined, undefined, completedTasks, workers, hostTools);
    let rawDir = join(pgoDir, 'training-<run>');
    if (!options.dryRun) {
      await mkdir(pgoDir, { recursive: true });
      rawDir = await mkdtemp(join(pgoDir, 'training-'));
      if (!clang) for (const file of await collectFiles(join(dir, 'obj'), '.gcda')) await rm(file);
    }
    const env = { ...tc.env };
    // Ambient profiling overrides must not redirect this build's training data.
    for (const key of Object.keys(env)) {
      if (/^(LLVM_PROFILE_FILE|GCOV_PREFIX|GCOV_PREFIX_STRIP|GCOV_ERROR_FILE)$/i.test(key)) delete env[key];
    }
    if (!clang) env.GCOV_EXIT_AT_ERROR = '1';
    console.log(`[PGO 2/4] Training with ${runs.length} files`);
    const trainingGraph = new BuildGraph();
    const abort = new AbortController();
    const gccDirectories = new Set<string>();
    // A serial GCC workload uses one shared prefix even if successive leases use
    // different workers; parallel workloads must isolate each worker's counters.
    const parallelGcc = jobs > 1 && trainingPolicy.pools.profile > 1;
    for (const [index, run] of runs.entries()) {
      const command = [generated.outputs[target.name], ...run.args];
      if (options.dryRun) { console.log(`[dry-run] ${displayCommand(command)}`); continue; }
      trainingGraph.add({ id: `profile:${index}`, kind: 'profile', label: run.file,
        inputs: [run.file, generated.outputs[target.name]], outputs: [], dependencies: [],
        estimateMs: 1000, resources: { pool: 'profile', cpu: 1, memoryMiB: training.memoryMiB ?? DEFAULT_ACTION_MEMORY_MIB },
        run: async () => {
          const lease = await workers!.acquire(abort.signal);
          try {
            const runEnv = { ...env };
            if (clang) runEnv.LLVM_PROFILE_FILE = join(rawDir, `${index}-%m-%p.profraw`);
            else {
              const prefix = join(rawDir, parallelGcc ? `worker-${lease.id}` : 'serial');
              await mkdir(prefix, { recursive: true });
              gccDirectories.add(prefix);
              runEnv.GCOV_PREFIX = prefix;
              runEnv.GCOV_PREFIX_STRIP = '0';
            }
            console.log(`[PGO] ${index + 1}/${runs.length}: ${relative(this.root, run.file)}`);
            const result = await lease.run({ argv: command, cwd, env: runEnv, timeoutMs: training.timeoutMs },
              { signal: abort.signal, printOutput: true });
            if (clang && hasValueProfileCounterExhaustion(result.stderr)) {
              const advice = valueCounters < 256
                ? `Retry with --pgo-value-counters-per-site ${Math.min(valueCounters * 2, 256)}.`
                : 'The configured maximum is already in use; investigate the LLVM runtime and training environment.';
              throw new Error(`Clang PGO value-profile counters exhausted while training ${run.file} (reservation: ${valueCounters}/site). ${advice} The incomplete profile was not merged; optimized build was not started.`);
            }
            return result.durationMs;
          } catch (error) {
            abort.abort();
            throw new Error(`PGO training failed for ${run.file}; optimized build was not started. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
          } finally { lease.release(); }
        } });
    }
    let trainingReport = mergeReports(), mergingReport = mergeReports();
    if (!options.dryRun) {
      const server = openJobserver(policy.jobserver, tc.env, message => console.warn(`[scheduler] ${message}`));
      try { trainingReport = await schedule(trainingGraph.plan(), trainingPolicy, server); }
      finally { server.close(); }
    }
    console.log('[PGO 3/4] Combining training profiles');
    if (options.dryRun) {
      console.log(clang ? `[dry-run] ${profdata} merge ${rawDir} -o ${join(pgoDir, CLANG_MERGED_PROFILE)}` :
        '[dry-run] Merge isolated GCC counters with gcov-tool');
    } else {
      const profiles = await collectFiles(rawDir, clang ? '.profraw' : '.gcda');
      if (!profiles.length || !(await Promise.all(profiles.map(hasProfileData))).every(Boolean)) {
        throw new Error('PGO training produced no usable profiles; optimized build was not started.');
      }
      if (profdata) {
        const completedInputs = new Set(profiles.map(file => Number(basename(file).split('-')[0])));
        if (runs.some((_, index) => !completedInputs.has(index))) {
          throw new Error('A PGO training input produced no usable profiles; optimized build was not started.');
        }
        // A directory input avoids command-line length limits for large corpora.
        const merged = join(rawDir, CLANG_MERGED_PROFILE);
        const graph = new BuildGraph();
        graph.add({ id: 'merge:llvm', kind: 'profile', label: 'Merge LLVM profiles',
          inputs: profiles, outputs: [merged], dependencies: [], estimateMs: 200,
          resources: { pool: 'profile', cpu: 1, memoryMiB: DEFAULT_ACTION_MEMORY_MIB },
          run: async () => (await workers!.run({ argv: [profdata, 'merge', rawDir, '-o', merged],
            cwd: this.root, env: tc.env }, { printOutput: true })).durationMs });
        const server = openJobserver(policy.jobserver, tc.env, message => console.warn(`[scheduler] ${message}`));
        try { mergingReport = await schedule(graph.plan(), policy, server); } finally { server.close(); }
        if (!(await hasProfileData(merged))) throw new Error('llvm-profdata did not produce a merged profile.');
        await rename(merged, join(pgoDir, CLANG_MERGED_PROFILE));
      } else {
        mergingReport = await mergeGccProfiles({ directories: [...gccDirectories], sessionDir: rawDir,
          objectDir: join(dir, 'obj'), gcovTool, root: this.root, env: tc.env, workers: workers!, policy });
        await rm(rawDir, { recursive: true, force: true });
      }
    }
    console.log('[PGO 4/4] Building optimized executable');
    const optimized = await this.buildOne({ ...phaseOptions, pgo: 'use' }, undefined, undefined, completedTasks, workers, hostTools);
    return { ...optimized, compiled: generated.compiled + optimized.compiled,
      reused: generated.reused + optimized.reused, linked: generated.linked + optimized.linked,
      durationMs: performance.now() - started,
      scheduler: mergeReports(generated.scheduler, trainingReport, mergingReport, optimized.scheduler),
      pgo: { inputs: runs.length, training: trainingReport, merging: mergingReport },
      incremental: mergeIncremental(generated.incremental, optimized.incremental) };
  }

  private async buildOne(
    options: BuildOverrides,
    crossTarget?: string,
    crossOptions?: CrossTargetOptions,
    completedTasks = new Set<string>(),
    workers?: WorkerPool,
    hostTools: Readonly<Record<string, string>> = {},
  ): Promise<BuildResult> {
    const started = performance.now();
    const tc = detectToolchain(options.toolchain ?? this.settings.toolchain ?? 'auto', {
      toolchainDir: options.toolchainDir ?? this.settings.toolchainDir,
      crossTarget,
    });
    const profile = options.profile ?? this.settings.profile ?? 'debug';
    const lto = options.lto ?? this.settings.lto ?? false;
    if (profile === 'debug' && lto) throw new Error('LTO in debug mode is unsupported; use release or relwithdebinfo.');
    const pgo = options.pgo ?? this.settings.pgo ?? false;
    if (profile === 'debug' && pgo) throw new Error('PGO in debug mode is unsupported; use release or relwithdebinfo.');
    const jobs = options.jobs ?? this.settings.jobs ?? defaultJobs();
    if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error(`Invalid job count: ${jobs}`);
    const verbose = options.verbose ?? this.settings.verbose ?? false;
    if (this.legacyIcon) throw new Error('Embedding icons requires an .rc resource; .webp is not a native executable icon.');
    if (this.targets.size === 0 && this.legacySources.length) {
      this.addExecutable(this.legacyName, { sources: this.legacySources });
    }
    const targets = this.graph(options.only).map(target => {
      const replacement: CrossTargetOverride | undefined = crossOptions?.targets?.[target.name];
      if (!replacement) return target;
      return {
        ...target, ...replacement,
        defines: { ...target.defines, ...replacement.defines },
        cFlags: [...(target.cFlags ?? []), ...(replacement.cFlags ?? [])],
        cxxFlags: [...(target.cxxFlags ?? []), ...(replacement.cxxFlags ?? [])],
        asmFlags: [...(target.asmFlags ?? []), ...(replacement.asmFlags ?? [])],
        zigFlags: [...(target.zigFlags ?? []), ...(replacement.zigFlags ?? [])],
        zigInputs: [...(target.zigInputs ?? []), ...(replacement.zigInputs ?? [])],
        zigModules: { ...target.zigModules, ...replacement.zigModules },
        linkFlags: [...(target.linkFlags ?? []), ...(replacement.linkFlags ?? [])],
        libraries: [...(target.libraries ?? []), ...(replacement.libraries ?? [])],
      };
    });
    for (const targetName of Object.keys(crossOptions?.targets ?? {})) {
      if (!this.targets.has(targetName)) throw new Error(`Cross target ${crossTarget}: unknown C/C++ target ${targetName}`);
    }
    if (!targets.length) throw new Error('No build targets were defined');
    const requiredPic = new Set<string>();
    const targetLookup = new Map(targets.map(target => [target.name, target]));
    const picVisited = new Set<string>();
    const picQueue = targets.filter(target => target.kind === 'shared');
    for (let i = 0; i < picQueue.length; i++) {
      const target = picQueue[i];
      if (picVisited.has(target.name)) continue;
      picVisited.add(target.name);
      for (const name of target.dependencies ?? []) {
        const dependency = targetLookup.get(name);
        if (!dependency) throw new Error(`Unknown target dependency: ${name}`);
        if (dependency.kind === 'static') requiredPic.add(name);
        picQueue.push(dependency);
      }
    }
    for (const name of requiredPic) {
      if (targetLookup.get(name)?.pic === false && (tc.targetPlatform ?? process.platform) !== 'win32') {
        throw new Error(`Static library ${name} must be compiled as PIC because a shared library depends on it`);
      }
    }
    const targetLabel = (tc.name === 'zig' ? (tc.targetTriple ?? tc.hostArch) : tc.hostArch).replace(/[^a-zA-Z0-9_.-]/g, '_');
    // Both PGO phases share one directory: GCC keys its profiles by object path.
    const dir = join(this.outputBase, `${profile}-${tc.name}-${targetLabel}${lto ? `-${lto}lto` : ''}${pgo ? '-pgo' : ''}`);
    const cacheDirectory = this.cacheDirectory(options);
    const cacheDir = this.configurationCache(dir, options);
    const pgoDir = resolve(this.root, options.pgoDir ?? this.settings.pgoDir ?? join(cacheDir, 'pgo-data'));
    if (pgo === true) return await this.buildWithPgo(options, tc, targets, dir, pgoDir, workers, hostTools);
    const pgoArgs = pgoFlags(pgo, tc, pgoDir);
    if (!options.dryRun && await validFile(join(this.outputBase, '.bruga-build.json'))) {
      await this.claimOutput();
      await migrateConfigurationCache(dir, cacheDir, !options.pgoDir && !this.settings.pgoDir);
    }
    // Reserve more value-profile nodes only while compiling instrumented C/C++.
    // IR instrumentation is emitted by Clang before LTO linking, so the linker
    // must not receive the frontend's -mllvm option.
    const valueCounters = validatePgoValueCountersPerSite(options.pgoValueCountersPerSite ?? this.settings.pgoValueCountersPerSite ?? DEFAULT_PGO_VALUE_COUNTERS_PER_SITE);
    const compilePgoArgs = pgo === 'generate' && isClangDriver(tc)
      ? [...pgoArgs, ...clangValueProfileFlags(valueCounters)] : pgoArgs;
    const profileInputs = pgo === 'use' && !options.dryRun ? (isClangDriver(tc) ?
      [join(pgoDir, CLANG_MERGED_PROFILE)] : await collectFiles(join(dir, 'obj'), '.gcda')) : [];
    if (pgo === 'use' && !options.dryRun && (!profileInputs.length || !(await Promise.all(profileInputs.map(hasProfileData))).every(Boolean))) {
      throw new Error(`No usable PGO profiles; run an instrumented (--pgo generate) build and train it first.`);
    }
    if (!options.dryRun) {
      await this.claimOutput();
      await migrateConfigurationCache(dir, cacheDir, !options.pgoDir && !this.settings.pgoDir);
      // Claim/validate the output directory before creating any PGO children.
      // Otherwise a fresh Clang build rejects its own pgo-data as unowned.
      if (pgo === 'generate' && isClangDriver(tc)) await mkdir(pgoDir, { recursive: true });
    }
    if (tc.name === 'zig') {
      // Compiler capability probes use the same project-local caches as builds.
      tc.env.ZIG_GLOBAL_CACHE_DIR ??= join(cacheDirectory, 'zig-global');
      tc.env.ZIG_LOCAL_CACHE_DIR ??= join(cacheDir, 'zig', 'c');
    }
    const cpuHeader = (options.cpuFeatures ?? this.settings.cpuFeatures ?? true) ? join(dir, 'clank-cpu-features.h') : undefined;
    let cpuDefinitions: Definitions = {};
    let cpuFlags: readonly string[] = [];
    if (cpuHeader) {
      const definitions = await cpuFeaturesForTarget({ architecture: tc.hostArch,
        platform: tc.targetPlatform ?? process.platform, cross: !!crossTarget },
        this.settings.crossCpuFeatures ?? {}, options.crossCpuFeatures ?? {}, crossOptions?.crossCpuFeatures ?? {});
      cpuDefinitions = definitions;
      const compilerFlags = await cpuCompilerFlags(tc, definitions, { probe: !options.dryRun });
      cpuFlags = compilerFlags.flags;
      if (verbose && compilerFlags.unsupported.length)
        console.log(`[cpu] ${tc.name} has no accepted ISA option for: ${compilerFlags.unsupported.join(', ')}`);
      if (!options.dryRun) await writeIfChanged(cpuHeader, cpuFeaturesHeader(definitions));
    }
    const cachePath = join(cacheDir, 'cache.json');
    const journalPath = join(cacheDir, 'cache.in-progress');
    const interrupted = await validFile(journalPath);
    // Never trust a previous fingerprint after a process died while replacing an artifact.
    const cache = interrupted ? EMPTY_CACHE() : await loadCache(cachePath);
    if (interrupted) console.warn('[cache] Interrupted build detected; rebuilding this configuration.');
    const cacheOptions = options.cache === false || (options.cache === undefined && this.settings.cache === false)
      ? false : { ...(this.settings.cache || {}), ...(options.cache || {}) };
    const cacheEnabled = cacheOptions !== false;
    const hash = new ContentFingerprints(cache.files, cacheEnabled && (cacheOptions ? cacheOptions.trustFileMetadata !== false : true));
    const includeState = new IncludeState(new Set([this.outputScanBase ?? this.outputBase, this.outputBase, cacheDirectory,
      buildLockDirectory(this.outputBase), pgoDir,
      ...['obj', 'lib', 'bin', '.configure', '.zig-cache', 'cache.json', 'cache.in-progress', 'compile_commands.json'].map(name => join(dir, name))]), cache.directories,
      cacheEnabled && cacheOptions.trustFileMetadata !== false, new Map([[dir, ['.preprocess-']]]));
    const artifacts = cacheEnabled && !pgo && tc.family === 'gnu' ? new ArtifactCache(cacheDirectory) : undefined;
    const envKey = environmentKey(tc.env, [...COMPILER_ENV, ...(cacheOptions ? cacheOptions.envInputs ?? [] : [])]);
    const toolFiles = [...new Set([tc.cCompiler, tc.cxxCompiler, tc.linker, tc.librarian])];
    let toolKey = await hash.group(toolFiles, ['incremental-v3', this.root, tc.identity, envKey]);
    let restoredObjects = 0, restoredLinks = 0;
    const explain = (label: string, reason: string): void => {
      if (options.explain ?? this.settings.explain ?? verbose) console.log(`[explain] ${label}: ${reason}`);
    };
    // Hash the profile set once, not once per translation unit in large GCC builds.
    const profileKey = profileInputs.length ? [await hash.group(profileInputs, [])] : [];
    const targetData = new Map<string, BuildTargetData>();
    if (!cache.timings || typeof cache.timings !== 'object' || Array.isArray(cache.timings)) cache.timings = {};
    const timings = cache.timings;
    const schedulerSettings: SchedulerOptions = {
      ...this.settings.scheduler, ...options.scheduler,
      pools: { ...this.settings.scheduler?.pools, ...options.scheduler?.pools },
    };
    const policy = resourcePolicy(jobs, schedulerSettings);
    const warn = (message: string): void => console.warn(`[scheduler] ${message}`);
    let dirty = interrupted;
    let journal: Promise<void> | undefined;
    const beforeMutation = (): Promise<void> => {
      journal ??= writeAtomic(journalPath, `${process.pid}\n`);
      return journal;
    };
    const estimate = (id: string, fallback: number): number => {
      const value = timings[id];
      return Number.isFinite(value) && value > 0 ? value : fallback;
    };
    const hooks = { warn, onSample: (id: string, ms: number) => {
      timings[id] = estimate(id, ms) * 0.7 + ms * 0.3;
      dirty = true;
    } };
    const flush = async (): Promise<void> => {
      if ((dirty || hash.changed || includeState.changed) && !options.dryRun) {
        await writeAtomic(cachePath, JSON.stringify(cache, null, 2) + '\n');
        dirty = false;
        hash.changed = false;
        includeState.changed = false;
      }
    };
    const compilationCommands: { directory: string; file: string; arguments: string[]; output: string }[] = [];
    let compiled = 0, reused = 0, linked = 0;
    let report = mergeReports();
    const taskGraph = new BuildGraph();
    const graph = new BuildGraph();
    const resolveInput = (input: FileInput) => resolveBuildPath(this.root, dir, input);
    const executablePaths = { ...hostTools, ...Object.fromEntries(targets.filter(target => target.kind === 'executable').map(target => [target.name, outputPath(dir, target, tc)])) };
    const taskOwners = new Map<string, string[]>();
    for (const task of this.tasks.values()) for (const output of task.outputs ?? []) {
      const key = artifactKey(resolveInput(output));
      const names = taskOwners.get(key) ?? [];
      names.push(task.name); taskOwners.set(key, names);
    }
    const selectedTasks = new Set<string>();
    const pendingTasks = targets.flatMap(target => [...(target.tasks ?? [])]);
    // Discover tasks reachable through explicit dependencies or declared file inputs.
    for (let i = 0; i < pendingTasks.length; i++) {
      const name = pendingTasks[i];
      if (selectedTasks.has(name) || completedTasks.has(name)) continue;
      const task = this.tasks.get(name);
      if (!task) throw new Error(`Unknown build task: ${name}`);
      selectedTasks.add(name);
      pendingTasks.push(...(task.dependencies ?? []));
      for (const input of [...(task.inputs ?? []), ...(cache.tasks[name]?.dependencies ?? [])]) {
        pendingTasks.push(...(taskOwners.get(artifactKey(resolveInput(input))) ?? []));
      }
    }
    const taskOutputs = new Set<string>();
    for (const name of selectedTasks) {
      const task = this.tasks.get(name)!;
      const id = `task:${name}`;
      const outputs = (task.outputs ?? []).map(resolveInput);
      for (const output of outputs) taskOutputs.add(artifactKey(output));
      const inputs = [...(task.inputs ?? []), ...(task.tools ?? [])].map(p => resolveBuildPath(this.root, dir, p));
      for (const dep of task.dependencies ?? []) {
        for (const path of this.tasks.get(dep)?.outputs ?? []) inputs.push(resolveInput(path));
      }
      if (task.usesToolchain && cpuHeader) inputs.push(cpuHeader);
      const generator = this.generators.get(name);
      if (generator) {
        if (typeof generator.tool === 'object' && 'target' in generator.tool) {
          const toolName = generator.tool.target;
          if (!hostTools[toolName] && (this.targets.get(toolName)?.kind !== 'executable' ||
            ![normalizeArchitecture(process.arch), hostArchitecture()].includes(tc.hostArch) || (tc.targetPlatform ?? process.platform) !== process.platform)) {
            throw new Error(`Generator ${name}: ${toolName} must be a native executable; use addHostExecutable()`);
          }
          if (!executablePaths[toolName]) throw new Error(`Generator ${name}: unknown executable ${toolName}`);
          inputs.push(executablePaths[toolName]);
        } else inputs.push(resolveInput(generator.tool));
      }
      const discovered = cache.tasks[name]?.dependencies ?? [];
      const dependencyTasks = [...new Set([...(task.dependencies ?? []),
        ...[...inputs, ...discovered].flatMap(input => taskOwners.get(artifactKey(input)) ?? [])])];
      if (task.phase !== 'build' && dependencyTasks.some(dep => this.tasks.get(dep)?.phase === 'build')) {
        throw new Error(`Prepare task ${name} cannot depend on a build-phase task`);
      }
      (task.phase === 'build' ? graph : taskGraph).add({ id, kind: 'generate', label: name, inputs: [...inputs, ...discovered], outputs,
        dependencies: dependencyTasks.filter(dep => !completedTasks.has(dep) && (this.tasks.get(dep)?.phase === 'build') === (task.phase === 'build')).map(dep => `task:${dep}`),
        resources: { pool: 'task', cpu: task.cpuWeight ?? 1, memoryMiB: task.memoryMiB ?? DEFAULT_ACTION_MEMORY_MIB }, estimateMs: estimate(id, 500),
        run: async () => {
          if (options.dryRun) { console.log(`[dry-run] task: ${name}`); completedTasks.add(name); return; }
          const tracked = new Set<string>(), directories = new Set<string>();
          const context: TaskContext = {
            rootDir: this.root, buildDir: dir, cacheDir, cacheBase: cacheDirectory, outputBase: this.outputScanBase ?? this.outputBase, env: tc.env,
            compiler: tc, toolchainKey: await hash.group(task.usesToolchain && cpuHeader ? [cpuHeader] : [], [toolKey, environmentKey(tc.env, task.envInputs ?? [])]), executables: executablePaths,
            resolve: resolveInput,
            trackInputs: paths => { for (const path of paths) tracked.add(resolve(path)); },
            trackDirectories: paths => { for (const path of paths) directories.add(resolve(path)); },
            compileFlags: language => [...compileOptions(tc, profile, false, language, false, this.settings.threads ?? false),
              ...(!hasExplicitCpuTarget([...this.settings.commonFlags ?? [],
                ...(language === 'c' ? this.settings.cFlags ?? [] : this.settings.cxxFlags ?? [])]) ? cpuFlags : []),
              ...(cpuHeader ? tc.family === 'msvc' ? [`/FI${cpuHeader}`] : ['-include', cpuHeader] : []),
              ...asDefinitions(this.settings.defines, tc.family === 'msvc'),
              ...(this.settings.includeDirs ?? []).map(input => `${tc.family === 'msvc' ? '/I' : '-I'}${resolveInput(input)}`),
              ...(this.settings.commonFlags ?? []), ...(language === 'c' ? this.settings.cFlags ?? [] : this.settings.cxxFlags ?? [])],
            linkFlags: () => [...(this.settings.linkFlags ?? []), ...(this.settings.libraries ?? []).flatMap(library => systemLib(library, tc))],
            capture: (argv, cwd) => runCommand(workers, argv, { cwd: cwd ?? this.root, env: tc.env }),
            run: async (argv, cwd) => { await runCommand(workers, argv, { cwd: cwd ?? this.root, env: tc.env, printOutput: verbose }); },
          };
          const extras = [task.name, task.version ?? '0', task.action.toString(),
            environmentKey(tc.env, [...COMPILER_ENV, ...(task.envInputs ?? [])]), ...outputs,
            ...(task.signature?.(context) ?? []),
            ...(task.usesToolchain ? [toolKey, ...context.compileFlags('c'), ...context.compileFlags('cxx'), ...context.linkFlags()] : [])];
          const previousTask = cache.tasks[name];
          let fingerprint = await hash.group(inputs, extras);
          try { fingerprint = await hash.group([...inputs, ...(previousTask?.dependencies ?? [])], extras); } catch { fingerprint = ''; /* Missing discovered input. */ }
          let outputFingerprint = '';
          try { if (outputs.length) outputFingerprint = await hash.outputs(outputs); } catch { /* Missing output. */ }
          const searchMatches = !previousTask?.searchPaths?.length ||
            await includeState.fingerprint(previousTask.searchPaths) === previousTask.searchFingerprint;
          const validOutputs = outputFingerprint !== '' && previousTask?.outputFingerprint === outputFingerprint && searchMatches;
          if (options.rebuild || !validOutputs || previousTask?.fingerprint !== fingerprint) {
            explain(`task ${name}`, options.rebuild ? 'forced rebuild' : !validOutputs ? 'output missing, modified, or not cached' : 'callback, inputs, tools, version, or environment changed');
            await beforeMutation();
            delete cache.tasks[name]; dirty = true;
            if (verbose) console.log(`[task] ${name}`);
            const started = performance.now();
            await task.action(context);
            const elapsed = performance.now() - started;
            await hash.assertUnchanged(inputs);
            for (const output of outputs) {
              if (!(await validFile(output))) throw new Error(`Task ${name} did not produce ${output}`);
              hash.invalidate(output);
            }
            const dependencies = [...tracked].sort(), searchPaths = [...directories].sort();
            cache.tasks[name] = { fingerprint: await hash.group([...inputs, ...dependencies], extras),
              outputFingerprint: outputs.length ? await hash.outputs(outputs) : '', dependencies, searchPaths,
              searchFingerprint: await includeState.fingerprint(searchPaths) };
            completedTasks.add(name);
            return elapsed;
          }
          if (task.verify) await task.verify(context);
          completedTasks.add(name);
        },
      });
    }
    const unitsByTarget = new Map<string, BuildUnit[]>();
    const linkInputs = (target: Target, units: BuildUnit[]): string[] => {
      const inputs = units.map(x => x.object);
      if (target.kind === 'static') return inputs;
      const visited = new Set<string>();
      const queue = [...(target.dependencies ?? [])];
      for (let i = 0; i < queue.length; i++) {
        const name = queue[i];
        if (visited.has(name)) continue;
        visited.add(name);
        const dep = targetData.get(name)!;
        inputs.push(dep.target.kind === 'shared' && (tc.targetPlatform ?? process.platform) === 'win32'
          ? join(dir, 'lib', validateName(dep.target.outputName ?? dep.target.name) + (tc.family === 'msvc' ? '.lib' : '.dll.a'))
          : dep.output);
        queue.push(...(dep.target.dependencies ?? []));
      }
      return inputs;
    };
    const server = openJobserver(policy.jobserver && !options.dryRun, tc.env, warn);
    try {
      // Arbitrary task callbacks may generate files discovered through sourceTree.
      // Complete the preparation DAG before source discovery, including on cold builds.
      report = mergeReports(report, await schedule(taskGraph.plan(), policy, server, hooks));
      await flush();
      const discovered = new Map<string, string[]>();
      for (const target of targets) discovered.set(target.name,
        await discoverSources(this.root, target.sources, this.outputScanBase ?? this.outputBase, dir, [cacheDirectory]));
      let zig: ResolvedCompiler | undefined, zigEnv: NodeJS.ProcessEnv | undefined;
      if ([...discovered.values()].some(sources => sources.some(source => compileKind(source) === 'zig'))) {
        zig = tc.name === 'zig' ? tc : detectToolchain('zig', {
          toolchainDir: options.zigToolchainDir ?? this.settings.zigToolchainDir, env: tc.env,
        });
        zigEnv = { ...zig.env, ZIG_GLOBAL_CACHE_DIR: zig.env.ZIG_GLOBAL_CACHE_DIR ?? join(cacheDirectory, 'zig-global'),
          ZIG_LOCAL_CACHE_DIR: join(cacheDir, 'zig') };
        if (!toolFiles.includes(zig.cCompiler)) toolFiles.push(zig.cCompiler);
        toolKey = await hash.group(toolFiles, ['incremental-v3', this.root, tc.identity, envKey, zig.identity,
          environmentKey(zigEnv, COMPILER_ENV)]);
      }
      for (const target of targets) {
        const sources = discovered.get(target.name)!;
        if (!sources.length) throw new Error(`Target ${target.name}: no source files matched`);
        const units = this.makeUnits(requiredPic.has(target.name) && target.pic === undefined ? { ...target, pic: true } : target,
          sources, dir, tc, profile, lto, compilePgoArgs, cpuHeader, zig, zigEnv, cpuDefinitions, cacheDir, cpuFlags);
        unitsByTarget.set(target.name, units);
        targetData.set(target.name, { target, sources, objects: units.map(x => x.object), output: outputPath(dir, target, tc) });
        for (const unit of units) compilationCommands.push({ directory: this.root, file: unit.source, arguments: unit.args, output: unit.object });
      }
      for (const target of targets) {
        const units = unitsByTarget.get(target.name)!;
        const output = targetData.get(target.name)!.output;
        for (const unit of units) {
          const id = `compile:${unit.object}`;
          const previous = cache.units[unit.object];
          const kind = compileKind(unit.source);
          graph.add({ id, kind: kind === 'asm' ? 'assemble' : 'compile', label: relative(this.root, unit.source),
            inputs: [...new Set([unit.source, ...(unit.zig?.inputs ?? []), ...Object.values(unit.zig?.modules ?? {}), ...(previous?.dependencies ?? [])])],
            outputs: tc.family === 'gnu' || unit.zig ? [unit.object, unit.depfile] : [unit.object],
            dependencies: [...this.taskNames(target.tasks ?? [])].filter(name => this.tasks.get(name)?.phase === 'build' && !completedTasks.has(name)).map(name => `task:${name}`),
            resources: { pool: 'compile', cpu: 1, memoryMiB: target.compileMemoryMiB ?? (kind === 'zig' ? 1024 : kind === 'cxx' ? 768 : kind === 'asm' ? 64 : DEFAULT_ACTION_MEMORY_MIB) },
            estimateMs: estimate(id, kind === 'cxx' ? 2000 : 500),
            run: async () => {
              const outputs = tc.family === 'gnu' || unit.zig ? [unit.object, unit.depfile] : [unit.object];
              let reason = options.rebuild ? 'forced rebuild' : interrupted ? 'previous build was interrupted' : 'no previous successful compilation';
              if (!options.rebuild && previous) {
                try {
                  const fingerprint = await hash.group(previous.dependencies, [toolKey, ...profileKey, ...unit.args]);
                  const searchFingerprint = await includeState.fingerprint(previous.searchPaths);
                  if (fingerprint !== previous.fingerprint) {
                    const changed = previous.dependencies.find(path => hash.changedFiles.has(path));
                    reason = changed ? `input content changed: ${relative(this.root, changed)}` : 'compiler, flags, or environment changed';
                  }
                  else if (searchFingerprint !== previous.searchFingerprint) reason = 'include search tree changed';
                  else if (await hash.outputs(outputs) !== previous.outputFingerprint) reason = 'compiled output was modified';
                  else { reused++; return; }
                } catch { reason = 'dependency or output missing/unreadable'; }
              }
              explain(relative(this.root, unit.source), reason);
              if (options.dryRun) { console.log(`  [dry-run] ${displayCommand(unit.args)}`); compiled++; return; }
              await beforeMutation();
              delete cache.units[unit.object]; dirty = true;
              await mkdir(dirname(unit.object), { recursive: true });
              if (verbose) console.log(displayCommand(unit.args));
              let temporary: string | undefined;
              const lease = await workers?.acquire();
              try {
                let artifactKey: string | undefined;
                let preprocessedDependencies: string[] | undefined;
                const searchPaths = [...unit.includes, dirname(unit.source)];
                // Cache only ordinary GNU C/C++ actions. Instrumentation, modules and
                // flags producing undeclared side files must run the real compiler.
                const sideOutputs = /^(-g(?:split-dwarf)|-save-temps|--coverage|-f(?:profile|test-coverage|coverage|modules|plugin|pch|dump|stack-usage|callgraph-info|diagnostics-file|optimization-record|save-optimization-record)|-ftime-trace|-MJ|-serialize-diagnostics|-emit-pch|-include-pch|-include-pth)/;
                if (artifacts && kind !== 'asm' && kind !== 'zig' && !unit.args.some(arg => sideOutputs.test(arg))) {
                  temporary = await mkdtemp(join(cacheDir, 'preprocess-'));
                  const preprocessed = join(temporary, 'source.i');
                  const depfile = join(temporary, 'source.d');
                  const args: string[] = [];
                  for (let i = 0; i < unit.args.length; i++) {
                    if (['-o', '-MF', '-MT'].includes(unit.args[i])) { i++; continue; }
                    if (unit.args[i] !== '-c') args.push(unit.args[i]);
                  }
                  args.push('-E', '-v', '-Werror=date-time', '-o', preprocessed, '-MF', depfile, '-MT', unit.object);
                  let preprocessedResult;
                  try { preprocessedResult = await runCommand(lease, args, { cwd: this.root, env: tc.env }); }
                  catch (error) {
                    // A second preprocessing pass can expand clock macros differently.
                    // Such sources always use the real compiler when rebuilding.
                    if (!(error instanceof CommandError) || !/-Wdate-time/.test(error.stderr)) throw error;
                    searchPaths.push(...parseIncludeSearch(error.stderr));
                    explain(relative(this.root, unit.source), 'clock macros require native compilation');
                  }
                  if (preprocessedResult) {
                    searchPaths.push(...parseIncludeSearch(preprocessedResult.stderr));
                    // GCC before 14 handles target/optimization pragmas differently
                    // under -E, so feature macros and even included headers can differ
                    // from native compilation (PR preprocessor/87299). Inspect expanded
                    // output to cover pragmas in headers and _Pragma expansions too.
                    const targetPragmas = (tc.name === 'gcc' || tc.name === 'mingw') &&
                      /^[ \t]*#[ \t]*pragma[ \t]+GCC[ \t]+(?:target|optimize|push_options|pop_options|reset_options)\b/m.test(await readFile(preprocessed, 'utf8'));
                    if (targetPragmas) {
                      explain(relative(this.root, unit.source), 'GCC target/optimization pragmas require native compilation');
                    } else {
                      const preprocessedHash = await new ContentFingerprints().file(preprocessed);
                      preprocessedDependencies = [...new Set([unit.source, ...parseDepfile(await readFile(depfile, 'utf8'), this.root)])];
                      // Raw dependencies preserve debug checksums and macro information
                      // even when a header edit leaves preprocessed C/C++ unchanged.
                      artifactKey = await hash.group(preprocessedDependencies, ['object-v2', toolKey, ...unit.args, preprocessedHash]);
                    }
                  }
                  const restored = artifactKey && !options.rebuild && !interrupted ? await artifacts.restore(artifactKey, outputs) : undefined;
                  if (restored) {
                    const dependencies = [...new Set([unit.source, ...parseDepfile(await readFile(unit.depfile, 'utf8'), this.root)])];
                    await hash.assertUnchanged([...preprocessedDependencies!, ...toolFiles]);
                    hash.invalidate(unit.object); hash.invalidate(unit.depfile);
                    cache.units[unit.object] = {
                      fingerprint: await hash.group(dependencies, [toolKey, ...profileKey, ...unit.args]), dependencies,
                      outputFingerprint: await hash.outputs(outputs), searchPaths,
                      searchFingerprint: await includeState.fingerprint(searchPaths),
                    };
                    if (restored.stdout.trim()) process.stdout.write(restored.stdout);
                    if (restored.stderr.trim()) process.stderr.write(restored.stderr);
                    restoredObjects++; reused++;
                    explain(relative(this.root, unit.source), 'restored from Clank artifact cache');
                    return;
                  }
                }
                const zigInputs = unit.zig ? await zigDependencies(unit.source, unit.zig.inputs, this.root,
                  unit.includes, this.outputScanBase ?? this.outputBase, unit.zig.modules) : undefined;
                if (zigInputs) {
                  searchPaths.push(...zigInputs.searchPaths);
                  await hash.group(zigInputs.dependencies, []);
                  // This unit has already missed Clank's cache. Discard its old
                  // C-import depfiles so obsolete headers cannot survive in them.
                  await rm(unit.zig!.cache, { recursive: true, force: true });
                }
                const started = performance.now();
                const result = await runCommand(lease, unit.args, { cwd: this.root, env: unit.zig?.env ?? tc.env });
                const elapsed = performance.now() - started;
                let dependencies: string[];
                if (unit.zig) {
                  dependencies = [...zigInputs!.dependencies, ...await zigCImportDependencies(unit.zig.cache, this.root)];
                  await hash.assertUnchanged([...zigInputs!.dependencies, ...toolFiles]);
                  const escape = (path: string) => path.replace(/([\\\s#:])/g, '\\$1');
                  await writeAtomic(unit.depfile, `${escape(unit.object)}: ${[...new Set(dependencies)].map(escape).join(' ')}\n`);
                  if (result.stdout.trim()) process.stdout.write(result.stdout);
                  if (result.stderr.trim()) process.stderr.write(result.stderr);
                } else if (tc.family === 'gnu') {
                  if (!(await validFile(unit.depfile))) throw new Error(`Compiler did not create dependency file: ${unit.depfile}`);
                  dependencies = parseDepfile(await readFile(unit.depfile, 'utf8'), this.root);
                  if (result.stdout.trim()) process.stdout.write(result.stdout);
                  if (result.stderr.trim()) process.stderr.write(result.stderr);
                } else {
                  const stdout = parseMsvcIncludes(result.stdout);
                  const stderr = parseMsvcIncludes(result.stderr);
                  if (stdout.diagnostic) console.log(stdout.diagnostic);
                  if (stderr.diagnostic) console.error(stderr.diagnostic);
                  const found = [...stdout.dependencies, ...stderr.dependencies];
                  dependencies = found.length ? found : await scanHeaders(this.root, [...unit.includes, dirname(unit.source)], this.outputScanBase ?? this.outputBase);
                }
                if (!(await validFile(unit.object))) throw new Error(`Compiler did not create ${unit.object}`);
                dependencies = [...new Set([...dependencies, unit.source, ...(cpuHeader && kind !== 'asm' ? [cpuHeader] : [])])];
                if (preprocessedDependencies) {
                  await hash.assertUnchanged([...preprocessedDependencies, ...toolFiles]);
                  if (JSON.stringify([...preprocessedDependencies].sort()) !== JSON.stringify([...dependencies].sort())) {
                    throw new Error(`Dependencies changed during compilation; retry: ${unit.source}`);
                  }
                }
                const fingerprint = await hash.group(dependencies, [toolKey, ...profileKey, ...unit.args]);
                hash.invalidate(unit.object); hash.invalidate(unit.depfile);
                // This generated header contains no includes. Its content is a
                // dependency, but its directory also contains changing objects,
                // caches and PGO sessions; those are not include-search roots.
                if (!artifactKey) searchPaths.push(...dependencies.filter(path =>
                  !cpuHeader || path !== cpuHeader).map(path => dirname(path)));
                cache.units[unit.object] = { fingerprint, dependencies, outputFingerprint: await hash.outputs(outputs),
                  searchPaths, searchFingerprint: await includeState.fingerprint(searchPaths) };
                if (artifactKey) await artifacts!.store(artifactKey, outputs, result.stdout, result.stderr);
                compiled++;
                if (!verbose) console.log(`  [${kind === 'zig' ? 'Zig' : 'C/C++'}] ${relative(this.root, unit.source)}`);
                return elapsed;
              } catch (error) {
                await Promise.all([rm(unit.object, { force: true }), rm(unit.depfile, { force: true })]);
                throw error;
              } finally {
                lease?.release();
                if (temporary) await rm(temporary, { recursive: true, force: true });
              }
            },
          });
        }
        const command = this.linkArgs(target, units, targetData, dir, tc, profile, lto, pgoArgs);
        const inputs = linkInputs(target, units);
        if (target.kind !== 'static') {
          for (const library of [...(this.settings.libraries ?? []), ...(target.libraries ?? [])]) {
            const candidate = resolve(this.root, library);
            if (await validFile(candidate)) inputs.push(candidate);
          }
        }
        const importLibrary = target.kind === 'shared' && (tc.targetPlatform ?? process.platform) === 'win32'
          ? join(dir, 'lib', validateName(target.outputName ?? target.name) + (tc.family === 'msvc' ? '.lib' : '.dll.a'))
          : undefined;
        const id = `link:${target.name}`;
        const archive = target.kind === 'static';
        graph.add({ id, kind: archive ? 'archive' : 'link', label: target.name, inputs,
          outputs: importLibrary ? [output, importLibrary] : [output], dependencies: [],
          resources: { pool: archive ? 'archive' : 'link', cpu: target.linkCpuWeight ?? (!archive && lto ? 2 : 1),
            memoryMiB: target.linkMemoryMiB ?? (archive ? 128 : lto ? 2048 : 1024) },
          estimateMs: estimate(id, archive ? 200 : lto ? 5000 : 1000),
          run: async () => {
            const outputs = importLibrary ? [output, importLibrary] : [output];
            const linkFingerprint = options.dryRun ? '' : await hash.group(inputs, [toolKey, ...profileKey, ...command]);
            let reason = options.rebuild ? 'forced rebuild' : 'inputs, command, toolchain, or output changed';
            if (!options.rebuild && !options.dryRun && cache.links[output]?.fingerprint === linkFingerprint) {
              try {
                if (await hash.outputs(outputs) === cache.links[output].outputFingerprint) {
                  if (verbose) console.log(`  [cached] ${relative(this.root, output)}`);
                  return;
                }
                reason = 'linked output was modified';
              } catch { reason = 'linked output missing/unreadable'; }
            }
            explain(target.name, reason);
            if (options.dryRun) { console.log(`[dry-run] ${displayCommand(command)}`); return; }
            await beforeMutation();
            delete cache.links[output]; dirty = true;
            await mkdir(dirname(output), { recursive: true });
            if (importLibrary) await mkdir(dirname(importLibrary), { recursive: true });
            const artifactKey = stableHash(`archive-v1:${linkFingerprint}`);
            if (archive && artifacts && !options.rebuild && !interrupted) {
              const restored = await artifacts.restore(artifactKey, outputs);
              if (restored) {
                hash.invalidate(output);
                cache.links[output] = { fingerprint: linkFingerprint, outputFingerprint: await hash.outputs(outputs) };
                if (restored.stdout.trim()) process.stdout.write(restored.stdout);
                if (restored.stderr.trim()) process.stderr.write(restored.stderr);
                restoredLinks++;
                explain(target.name, 'restored from Clank artifact cache');
                return;
              }
            }
            if (archive) await rm(output, { force: true });
            if (verbose) console.log(displayCommand(command));
            const actualCommand = await this.responseCommand(command, cacheDir, target, tc);
            try {
              const started = performance.now();
              const result = await runCommand(workers, actualCommand, { cwd: this.root, env: tc.env });
              const elapsed = performance.now() - started;
              if (result.stdout.trim()) process.stdout.write(result.stdout);
              if (result.stderr.trim()) process.stderr.write(result.stderr);
              if (!(await validFile(output))) throw new Error(`Linker did not produce ${output}`);
              if (importLibrary && !(await validFile(importLibrary))) throw new Error(`Linker did not produce Windows import library: ${importLibrary}`);
              hash.invalidate(output);
              if (importLibrary) hash.invalidate(importLibrary);
              cache.links[output] = { fingerprint: linkFingerprint, outputFingerprint: await hash.outputs(outputs) };
              if (archive && artifacts) await artifacts.store(artifactKey, outputs, result.stdout, result.stderr);
              linked++;
              console.log(`  [${target.kind}] ${relative(this.root, output)}`);
              return elapsed;
            } catch (error) {
              await rm(output, { force: true });
              if (importLibrary) await rm(importLibrary, { force: true });
              throw error;
            }
          },
        });
      }
      const plan = graph.plan();
      for (const node of plan.nodes.values()) for (const output of node.action.outputs) {
        if (node.action.id.startsWith('task:')) continue;
        if (taskOutputs.has(artifactKey(output))) {
          // A preparation callback may already have overwritten an old artifact.
          cache.units = {}; cache.links = {}; dirty = true;
          throw new Error(`Build task and compiler both produce ${output}`);
        }
      }
      console.log(`[scheduler] ${plan.nodes.size} actions, ${jobs} CPU slots, ${Math.floor(policy.memoryMiB)} MiB budget (${server.mode})`);
      report = mergeReports(report, await schedule(plan, policy, server, hooks));
      if (!options.dryRun) await writeIfChanged(join(dir, 'compile_commands.json'), JSON.stringify(compilationCommands, null, 2) + '\n');
    } finally {
      try {
        await flush();
        if (!options.dryRun && (journal || interrupted)) await rm(journalPath, { force: true });
      } finally { server.close(); }
    }
    if (verbose) console.log(`[scheduler] Peak: ${report.peakActive} active actions, ${report.peakCpu} CPU slots, ${report.peakReservedMiB} MiB reserved`);
    const durationMs = performance.now() - started;
    console.log(`Build ${options.dryRun ? 'plan' : 'complete'}: ${compiled} compiled, ${reused} reused, ${linked} linked in ${(durationMs / 1000).toFixed(2)}s`);
    const incremental = { ...hash.statistics, restoredObjects, restoredLinks };
    if (verbose) console.log(`[cache] ${incremental.reusedHashes} file hashes reused, ${incremental.bytesRead} bytes hashed, ${restoredObjects} objects and ${restoredLinks} archives restored`);
    return { outputs: Object.fromEntries([...targetData].map(([name, data]) => [name, data.output])),
      importLibraries: Object.fromEntries([...targetData].filter(([, data]) =>
        data.target.kind === 'shared' && (tc.targetPlatform ?? process.platform) === 'win32').map(([name, data]) =>
        [name, join(dir, 'lib', validateName(data.target.outputName ?? name) + (tc.family === 'msvc' ? '.lib' : '.dll.a'))])),
      compiled, reused, linked, durationMs, scheduler: report, incremental,
      toolchain: tc.name, arch: tc.hostArch, buildDir: dir, cacheDir,
      configuration: { profile, lto, pgo, profileFiles: profileInputs },
      compiler: { path: tc.cCompiler, args: tc.cCompilerArgs ?? [], identity: tc.identity, version: tc.version },
      dryRun: options.dryRun ?? false,
      runtimeBinDir: tc.runtimeBinDir, targetTriple: tc.targetTriple, targetPlatform: tc.targetPlatform };
  }

  async compileProject(buildDir?: string, _llvmBinFolder?: string): Promise<BuildResult> {
    if (buildDir && resolve(this.root, buildDir) !== this.outputBase) {
      throw new Error('Specify buildDir in the ProjectBuilder constructor, not compileProject().');
    }
    return await this.build();
  }
}

export { CommandError } from './src/process.ts';
