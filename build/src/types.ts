import type { Architecture } from '../arch.ts';
import type { CpuFeatureOverrides } from './cpu-feature-names.ts';

export type Profile = 'debug' | 'release' | 'relwithdebinfo';
export type LtoMode = false | 'thin' | 'full';
/** true runs instrumentation, training, merging and optimization automatically. */
export type PgoMode = boolean | 'generate' | 'use';

export interface PgoTrainingOptions {
  /** Required when the selected build contains more than one executable. */
  readonly target?: string;
  /** Prefix arguments, or a callback returning the complete argv for one input. */
  readonly args?: readonly string[] | ((file: string) => readonly string[]);
  /** Training working directory, relative to the project root. */
  readonly cwd?: string;
  /** Optional file extension filter, e.g. ['.py']. Directories are recursive. */
  readonly extensions?: readonly string[];
  /** Optional timeout for each training invocation. */
  readonly timeoutMs?: number;
  /** Override llvm-profdata discovery (Clang only). */
  readonly profdata?: string;
  /** Override gcov-tool discovery (GCC only). Must match the compiler version. */
  readonly gcovTool?: string;
  /** Maximum concurrent training inputs (defaults to the global job limit). */
  readonly jobs?: number;
  /** Memory reservation per training process in MiB (default: 512; not an RSS cap). */
  readonly memoryMiB?: number;
}

export interface PgoTraining extends PgoTrainingOptions {
  readonly inputs: readonly string[];
}
export type ToolchainName = 'auto' | 'zig' | 'clang' | 'gcc' | 'clang-mingw' | 'mingw' | 'msvc' | 'clang-cl';
export type TargetKind = 'executable' | 'static' | 'shared';
export type Definition = string | number | boolean | null;
export type Definitions = Readonly<Record<string, Definition>>;
export interface BuildPath { readonly kind: 'build-path'; readonly path: string; }
export type FileInput = string | BuildPath;
/** A path relative to the active build configuration, isolated per destination. */
export function buildPath(path: string): BuildPath {
  if (!path || /^(?:[/\\]|[a-zA-Z]:)/.test(path) || path.split(/[/\\]/).includes('..')) {
    throw new Error(`Build path must stay inside its configuration: ${path}`);
  }
  return { kind: 'build-path', path };
}

export interface SourceTree {
  readonly kind: 'source-tree';
  readonly directory: string;
  readonly extensions: readonly string[];
  readonly exclude: readonly string[];
}

export type SourceInput = FileInput | SourceTree;

export function sourceTree(directory: string, options: { extensions?: readonly string[]; exclude?: readonly string[] } = {}): SourceTree {
  return {
    kind: 'source-tree', directory,
    extensions: options.extensions ?? ['.c', '.cc', '.cpp', '.cxx', '.s', '.S', '.m', '.mm', '.zig'],
    exclude: options.exclude ?? [],
  };
}

export interface Target {
  readonly name: string;
  readonly kind: TargetKind;
  readonly sources: readonly SourceInput[];
  readonly includeDirs?: readonly FileInput[];
  readonly defines?: Definitions;
  readonly cFlags?: readonly string[];
  readonly cxxFlags?: readonly string[];
  readonly asmFlags?: readonly string[];
  /** Zig build-obj options. C/C++ commonFlags are not passed to Zig. */
  readonly zigFlags?: readonly string[];
  /** Extra files/directories used by computed @import/@embedFile expressions. */
  readonly zigInputs?: readonly FileInput[];
  /** Named Zig modules, e.g. @import("math") -> zigModules: { math: 'math/root.zig' }. */
  readonly zigModules?: Readonly<Record<string, FileInput>>;
  readonly linkFlags?: readonly string[];
  readonly libraries?: readonly string[];
  readonly dependencies?: readonly string[];
  readonly outputName?: string;
  readonly pic?: boolean;
  readonly threads?: boolean;
  readonly tasks?: readonly string[];
  /** Soft compilation reservation in MiB (C: 512, C++: 768, Zig: 1024, assembly: 64). */
  readonly compileMemoryMiB?: number;
  /** Soft link reservation in MiB (archive: 128, link: 1024, LTO link: 2048). */
  readonly linkMemoryMiB?: number;
  readonly linkCpuWeight?: number;
}

export interface TaskContext {
  readonly rootDir: string;
  readonly buildDir: string;
  /** Configuration-specific state inside the common project cache. */
  readonly cacheDir: string;
  readonly cacheBase: string;
  readonly env: NodeJS.ProcessEnv;
  readonly compiler: ResolvedCompiler;
  readonly toolchainKey: string;
  readonly outputBase: string;
  readonly executables: Readonly<Record<string, string>>;
  resolve(path: FileInput): string;
  compileFlags(language: 'c' | 'cxx'): readonly string[];
  linkFlags(): readonly string[];
  capture(argv: readonly string[], cwd?: string): Promise<ProcessResult>;
  /** Declare dependencies discovered while a task runs, e.g. a generator depfile. */
  trackInputs(paths: readonly string[]): void;
  trackDirectories(paths: readonly string[]): void;
  run(argv: readonly string[], cwd?: string): Promise<void>;
}

export interface GitCheckoutOptions {
  readonly name: string;
  readonly repository: string;
  readonly ref: string;
  readonly commit: string;
  readonly directory: string;
}

export interface BuildTask {
  readonly name: string;
  readonly dependencies?: readonly string[];
  readonly inputs?: readonly FileInput[];
  readonly outputs?: readonly FileInput[];
  readonly version?: string;
  /** Additional tool/configuration files and environment variables affecting this callback. */
  readonly tools?: readonly FileInput[];
  readonly envInputs?: readonly string[];
  /** Soft memory reservation in MiB (default: 512). */
  readonly memoryMiB?: number;
  readonly cpuWeight?: number;
  /** prepare is the legacy pre-discovery phase; build tasks share the compilation DAG. */
  readonly phase?: 'prepare' | 'build';
  readonly usesToolchain?: boolean;
  readonly signature?: (context: TaskContext) => readonly string[];
  readonly action: (context: TaskContext) => void | Promise<void>;
  /** Called for cached tasks to validate external state before continuing. */
  readonly verify?: (context: TaskContext) => void | Promise<void>;
}

export interface GeneratorContext extends TaskContext {
  readonly tool: string;
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
}
export interface BuildGenerator {
  readonly name: string;
  /** Registered host/native executable, or a path to an existing native program. */
  readonly tool: FileInput | { readonly target: string };
  readonly args: readonly FileInput[] | ((context: GeneratorContext) => readonly string[]);
  readonly inputs: readonly FileInput[];
  readonly outputs: readonly FileInput[];
  readonly depfile?: FileInput;
  readonly dependencies?: readonly string[];
  readonly version?: string;
  readonly envInputs?: readonly string[];
  readonly cpuWeight?: number;
  readonly memoryMiB?: number;
}

/** Global action scheduler settings. Memory estimates are soft reservations, not RSS limits. */
export interface SchedulerOptions {
  readonly pools?: Partial<Readonly<Record<'compile' | 'archive' | 'link' | 'task' | 'profile', number>>>;
  readonly memoryMiB?: number;
  readonly reserveMiB?: number;
  readonly adaptive?: boolean;
  /** Optional one-minute system load threshold (POSIX). */
  readonly maxLoad?: number;
  /** Honor GNU make's jobserver when available (default: true). */
  readonly jobserver?: boolean;
}

export interface IncrementalCacheOptions {
  /** Project-local artifact store, relative to rootDir (default: .clank-cache). */
  readonly directory?: string;
  /** Reuse digests when size, inode, nanosecond mtime/ctime and mode match (default: true). */
  readonly trustFileMetadata?: boolean;
  /** Extra environment variables understood by custom compiler wrappers. */
  readonly envInputs?: readonly string[];
}

export interface IncrementalReport {
  readonly hashedFiles: number;
  readonly reusedHashes: number;
  readonly bytesRead: number;
  readonly restoredObjects: number;
  /** Static archives restored instead of invoking the archiver. */
  readonly restoredLinks: number;
}

export interface ProjectSettings {
  rootDir?: string;
  /** Output directory relative to rootDir (default: build); keep separate from sources. */
  buildDir?: string;
  toolchain?: ToolchainName;
  toolchainDir?: string;
  /** Zig installation directory for .zig sources when using another C/C++ toolchain. */
  zigToolchainDir?: string;
  profile?: Profile;
  lto?: LtoMode;
  pgo?: PgoMode;
  pgoDir?: string;
  /** Average static value-profile counters per site for Clang PGO generation (default: 256). */
  pgoValueCountersPerSite?: number;
  pgoTraining?: PgoTraining;
  /** Inject CPU macros and supported C/C++ ISA flags (default: true). Cross builds use assumed profiles. */
  cpuFeatures?: boolean;
  /** Override cross-compilation CPU defaults; native detection is unaffected. */
  crossCpuFeatures?: CpuFeatureOverrides;
  /** Native tool settings; generators are built for the machine executing Clank. */
  host?: Pick<ProjectSettings, 'toolchain' | 'toolchainDir' | 'profile' | 'lto' | 'cpuFeatures' |
    'zigToolchainDir' | 'zigFlags' | 'defines' | 'includeDirs' | 'commonFlags' | 'cFlags' | 'cxxFlags' | 'linkFlags' | 'libraries'>;
  jobs?: number;
  scheduler?: SchedulerOptions;
  cache?: false | IncrementalCacheOptions;
  explain?: boolean;
  defines?: Definitions;
  includeDirs?: readonly FileInput[];
  commonFlags?: readonly string[];
  cFlags?: readonly string[];
  cxxFlags?: readonly string[];
  asmFlags?: readonly string[];
  zigFlags?: readonly string[];
  linkFlags?: readonly string[];
  libraries?: readonly string[];
  threads?: boolean;
  verbose?: boolean;
  responseFileThreshold?: number;
}

export interface BuildOverrides {
  readonly toolchain?: ToolchainName;
  readonly toolchainDir?: string;
  readonly zigToolchainDir?: string;
  readonly profile?: Profile;
  readonly lto?: LtoMode;
  readonly pgo?: PgoMode;
  readonly pgoDir?: string;
  /** Overrides the Clang PGO instrumentation counter reservation. */
  readonly pgoValueCountersPerSite?: number;
  readonly pgoTraining?: PgoTraining;
  readonly cpuFeatures?: boolean;
  readonly crossCpuFeatures?: CpuFeatureOverrides;
  readonly jobs?: number;
  readonly scheduler?: SchedulerOptions;
  readonly cache?: false | IncrementalCacheOptions;
  readonly explain?: boolean;
  readonly rebuild?: boolean;
  readonly dryRun?: boolean;
  readonly verbose?: boolean;
  readonly only?: readonly string[];
}

/** Per-platform overrides for a named C/C++ target. */
export type CrossTargetOverride = Partial<Pick<Target,
  'sources' | 'defines' | 'cFlags' | 'cxxFlags' | 'asmFlags' | 'zigFlags' | 'zigInputs' | 'zigModules' |
  'linkFlags' | 'libraries' | 'pic' | 'threads' | 'outputName'
>>;

/** A registered Zig target; no CLI argument is required to activate it. */
export interface CrossTargetOptions {
  /** Destination-specific CPU profile, applied after project/build overrides. */
  readonly crossCpuFeatures?: CpuFeatureOverrides;
  readonly targets?: Readonly<Record<string, CrossTargetOverride>>;
}

export interface BuildResult {
  readonly outputs: Readonly<Record<string, string>>;
  /** Link-time import libraries for Windows shared targets, keyed by target name. */
  readonly importLibraries?: Readonly<Record<string, string>>;
  readonly compiled: number;
  readonly reused: number;
  readonly linked: number;
  readonly durationMs: number;
  readonly toolchain: string;
  readonly arch: Architecture;
  readonly buildDir: string;
  /** Resolved configuration, rather than a description inferred from directory names. */
  readonly configuration?: {
    readonly profile: Profile;
    readonly lto: LtoMode;
    readonly pgo: PgoMode;
    /** Exact profile inputs consumed by the optimizer (including custom pgoDir). */
    readonly profileFiles: readonly string[];
  };
  readonly compiler?: {
    readonly path: string;
    readonly args: readonly string[];
    readonly identity: string;
    readonly version?: string;
  };
  readonly dryRun?: boolean;
  /** Configuration-specific cache directory; cross results expose it per destination. */
  readonly cacheDir?: string;
  readonly runtimeBinDir?: string;
  readonly hostTools?: Readonly<Record<string, string>>;
  readonly scheduler?: import('./scheduler/scheduler.ts').SchedulerReport;
  readonly incremental?: IncrementalReport;
  readonly workers?: import('./scheduler/worker-pool.ts').WorkerPoolReport;
  readonly pgo?: {
    readonly inputs: number;
    readonly training: import('./scheduler/scheduler.ts').SchedulerReport;
    readonly merging?: import('./scheduler/scheduler.ts').SchedulerReport;
  };
  readonly targetTriple?: string;
  readonly targetPlatform?: NodeJS.Platform;
  /** Present when this result represents multiple programmatically declared platforms. */
  readonly crossTargets?: Readonly<Record<string, BuildResult>>;
}

export interface ResolvedCompiler {
  readonly family: 'gnu' | 'msvc';
  readonly name: Exclude<ToolchainName, 'auto'>;
  readonly cCompiler: string;
  readonly cCompilerArgs?: readonly string[];
  readonly cxxCompilerArgs?: readonly string[];
  readonly librarianArgs?: readonly string[];
  readonly librarianStyle?: 'ar' | 'apple-libtool';
  readonly cxxCompiler: string;
  readonly linker: string;
  readonly librarian: string;
  readonly env: NodeJS.ProcessEnv;
  readonly identity: string;
  readonly version?: string;
  readonly hostArch: Architecture;
  readonly targetPlatform?: NodeJS.Platform;
  readonly runtimeBinDir?: string;
  readonly targetTriple?: string;
}

export interface ProcessResult { stdout: string; stderr: string; code: number; }
