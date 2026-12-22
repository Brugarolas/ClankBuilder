import { delimiter } from 'node:path';
import ProjectBuilder, { type BuildOverrides, type BuildResult, type LtoMode, type PgoMode, type Profile, type ToolchainName, type SchedulerOptions, type IncrementalCacheOptions } from './main-builder.ts';
import { runProcess } from './src/process.ts';
import { validatePgoValueCountersPerSite } from './src/pgo.ts';
import { toolchainDoctor } from './src/toolchains.ts';

export function usage(): string {
  return `Clank Builder: TypeScript-driven C/C++ builds

  bun run builder/<project>.build.ts [options] [-- program-args]\n  node --experimental-strip-types builder/<project>.build.ts [options]

  --debug                  Unoptimized debug build
  --release                Optimized build
  --relwithdebinfo         Optimized build with debug symbols
  --compiler NAME          auto | zig | clang-mingw | mingw | msvc | clang-cl | clang | gcc
  --toolchain-dir PATH     Explicit toolchain bin directory or installation prefix
  --doctor                 Diagnose compiler discovery without compiling
  --jobs N                 Maximum global CPU slots
  --compile-jobs N         Maximum concurrent compilations
  --archive-jobs N         Maximum concurrent archive actions
  --link-jobs N            Maximum concurrent link actions
  --task-jobs N            Maximum concurrent preparation tasks
  --pgo-jobs N             Maximum concurrent PGO training/merge actions
  --memory-mib N           Soft memory reservation budget
  --max-load N             Optional system load threshold (POSIX)
  --no-adaptive            Disable live memory/load feedback
  --no-jobserver           Ignore the parent GNU make jobserver
  --no-cpu-features        Disable automatic CPU macros and ISA flags
  --cpu-features           Enable automatic CPU macros and ISA flags (default)
  --no-cache               Disable persistent hashes and artifact restoration
  --cache-dir PATH         Clank artifact store (default: .clank-cache)
  --hash-all               Rehash file contents instead of trusting file metadata
  --explain                Explain rebuilds and artifact restorations
  --lto MODE               off | thin | full
  --pgo MODE               auto | off | generate | use (auto uses configured training)
  --pgo-value-counters-per-site N  Clang PGO static reservation (default: 256; range: 1-256)
  --pgo-dir PATH           Clang profile directory (default: <configuration cache>/pgo-data)
  --target NAME            Only build a selected target and its dependencies
  --rebuild                Recompile and relink everything
  --clean                  Remove builder-owned outputs and stop
  --dry-run                Display build commands without executing
  --verbose                Print compiler/linker commands
  --run                    Run the selected executable after successful build
  --help                   Show this help

  Windows auto mode: CLANG64 / GNU Clang -> MinGW-w64 -> MSVC -> clang-cl.
  Use --doctor even before installing any compilers.
`;
}

export interface CliOptions extends BuildOverrides {
  clean: boolean;
  run: boolean;
  doctor: boolean;
  programArgs: string[];
}

export function parseCli(argv: readonly string[]): CliOptions | 'help' {
  const result: {
    toolchain?: ToolchainName; toolchainDir?: string; profile?: Profile; lto?: LtoMode;
    pgo?: PgoMode; pgoDir?: string; pgoValueCountersPerSite?: number;
    cpuFeatures?: boolean; jobs?: number; scheduler?: SchedulerOptions; rebuild?: boolean; dryRun?: boolean; verbose?: boolean;
    cache?: false | IncrementalCacheOptions; explain?: boolean;
    only: string[]; clean: boolean; run: boolean; doctor: boolean; programArgs: string[];
  } = { only: [], clean: false, run: false, doctor: false, programArgs: [] };
  const requiredValue = (index: number, name: string): string => {
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value after ${name}`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { result.programArgs = argv.slice(i + 1); break; }
    const split = arg.indexOf('=');
    const key = split >= 0 ? arg.slice(0, split) : arg;
    const inline = split >= 0 ? arg.slice(split + 1) : undefined;
    if (key === '--help' || key === '-h') return 'help';
    if (key === '--debug') result.profile = 'debug';
    else if (key === '--release') result.profile = 'release';
    else if (key === '--relwithdebinfo') result.profile = 'relwithdebinfo';
    else if (key === '--rebuild') result.rebuild = true;
    else if (key === '--dry-run') result.dryRun = true;
    else if (key === '--verbose') result.verbose = true;
    else if (key === '--explain') result.explain = true;
    else if (key === '--cpu-features') result.cpuFeatures = true;
    else if (key === '--no-cpu-features') result.cpuFeatures = false;
    else if (key === '--no-cache') result.cache = false;
    else if (key === '--hash-all') result.cache = { ...(result.cache || {}), trustFileMetadata: false };
    else if (key === '--clean') result.clean = true;
    else if (key === '--run') result.run = true;
    else if (key === '--doctor') result.doctor = true;
    else if (key === '--no-adaptive') result.scheduler = { ...result.scheduler, adaptive: false };
    else if (key === '--no-jobserver') result.scheduler = { ...result.scheduler, jobserver: false };
    else if (['--compiler', '--toolchain-dir', '--cache-dir', '--jobs', '--lto', '--pgo', '--pgo-dir', '--pgo-value-counters-per-site', '--target', '--compile-jobs', '--archive-jobs', '--link-jobs', '--task-jobs', '--pgo-jobs', '--memory-mib', '--max-load'].includes(key)) {
      const value = inline ?? requiredValue(i++, key);
      if (!value) throw new Error(`Empty value for ${key}`);
      if (key === '--compiler') {
        if (!['auto', 'zig', 'clang-mingw', 'mingw', 'msvc', 'clang-cl', 'clang', 'gcc'].includes(value)) {
          throw new Error(`Invalid compiler: ${value}`);
        }
        result.toolchain = value as ToolchainName;
      } else if (key === '--toolchain-dir') result.toolchainDir = value;
      else if (key === '--cache-dir') result.cache = { ...(result.cache || {}), directory: value };
      else if (key === '--jobs') {
        const jobs = Number(value);
        if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error(`Invalid jobs: ${value}`);
        result.jobs = jobs;
      } else if (['--compile-jobs', '--archive-jobs', '--link-jobs', '--task-jobs', '--pgo-jobs'].includes(key)) {
        const count = Number(value);
        if (!Number.isSafeInteger(count) || count < 1) throw new Error(`Invalid ${key}: ${value}`);
        const pool = key === '--pgo-jobs' ? 'profile' : key.slice(2, -5);
        result.scheduler = { ...result.scheduler, pools: { ...result.scheduler?.pools, [pool]: count } };
      } else if (key === '--memory-mib' || key === '--max-load') {
        const number = Number(value);
        if (!Number.isFinite(number) || number <= 0) throw new Error(`Invalid ${key}: ${value}`);
        result.scheduler = { ...result.scheduler, [key === '--memory-mib' ? 'memoryMiB' : 'maxLoad']: number };
      } else if (key === '--lto') {
        if (!['off', 'thin', 'full'].includes(value)) throw new Error(`Invalid LTO mode: ${value}`);
        result.lto = value === 'off' ? false : value as LtoMode;
      } else if (key === '--pgo') {
        if (!['auto', 'off', 'generate', 'use'].includes(value)) throw new Error(`Invalid PGO mode: ${value}`);
        result.pgo = value === 'auto' ? true : value === 'off' ? false : value as PgoMode;
      } else if (key === '--pgo-dir') result.pgoDir = value;
      else if (key === '--pgo-value-counters-per-site') result.pgoValueCountersPerSite = validatePgoValueCountersPerSite(Number(value));
      else result.only.push(value);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return result;
}

/** Small opt-in CLI adapter. Project scripts may call builder.build() directly. */
export async function runBuildCli(
  builder: ProjectBuilder,
  defaultExecutable?: string,
  argv: readonly string[] = process.argv.slice(2),
  additionalHelp = '',
): Promise<BuildResult | undefined> {
  const options = parseCli(argv);
  if (options === 'help') { console.log(usage() + additionalHelp); return; }
  if (options.doctor) { console.log(toolchainDoctor({ toolchainDir: options.toolchainDir })); return; }
  if (options.clean) { await builder.clean(); console.log('Build directory removed.'); return; }
  if (options.run && builder.hasCrossTargets()) {
    throw new Error('--run is not available for a cross-target matrix; test binaries on their target system.');
  }
  const result = await builder.build(options);
  if (options.run && !options.dryRun) {
    const selected = options.only ?? [];
    const name = selected.find(n => result.outputs[n] && n === defaultExecutable) ?? defaultExecutable ?? selected[0];
    const executable = name && result.outputs[name];
    if (!executable) throw new Error('Cannot select executable to run; specify --target NAME.');
    const env = { ...process.env };
    if (result.runtimeBinDir && process.platform === 'win32') {
      for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
      env.PATH = result.runtimeBinDir + delimiter + (process.env.PATH ?? process.env.Path ?? '');
    }
    const status = await runProcess([executable, ...options.programArgs], {
      cwd: builder.projectRoot(), env, printOutput: true,
    });
    if (status.code !== 0) process.exitCode = status.code;
  }
  return result;
}
