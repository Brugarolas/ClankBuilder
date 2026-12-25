# Clank Build

**C/C++ and Zig builds expressed in ordinary TypeScript.** No CMake, Ninja, Make, or shell scripts are used by the build engine. Bun executes the TypeScript configuration; the engine invokes native compilers directly.

Based on the four original files (`main-builder.ts`, `arch.ts`, `extended.ts`, and `build-project.ts`), rewritten into a complete initial build system rather than incrementally patching the original unsafe command runner.

## Configure your own C/C++ project

```bash
npm install clank-builder
```

```ts
import ProjectBuilder, { sourceTree, runBuildCli } from 'clank-builder';

const build = new ProjectBuilder({
  rootDir: process.cwd(),
  buildDir: 'build-clank',
  includeDirs: ['include'],
  toolchain: 'auto',
  profile: 'release',
  defines: { FEATURE_FAST_MATH: 0 },
});

build.addStaticLibrary('mathcore', {
  sources: [sourceTree('libraries/mathcore', { extensions: ['.c', '.cpp'] })],
  includeDirs: ['libraries/mathcore/include'],
});

build.addExecutable('game', {
  sources: [sourceTree('src', { exclude: ['**/tests/**'] })],
  dependencies: ['mathcore'],
  outputName: 'game',
});

runBuildCli(build, 'game').catch(error => {
  console.error(error);
  process.exitCode = 1;
});
```

TypeScript is the actual project configuration language. You can conditionally add targets/flags, read environment variables, generate C files, perform filesystem operations, or import your own helper modules.

`build/index.ts` is the library entry point. It re-exports Clank's functions,
classes, constants and types. `ProjectBuilder` is available as both the default
export and a named export.

Install the published library with `bun add clank-builder` or `npm install clank-builder`.
When embedding the sources directly, import from `./index.ts` as the example scripts do.

### Zig and mixed-language targets

Executable, static-library and shared-library targets can mix `.zig`, C and C++
sources. Zig roots compile in the same Worker pool and link through the C ABI:

```ts
build.addExecutable('mixed-app', {
  sources: ['src/main.cpp', 'src/helpers.c', 'src/math.zig'],
  zigFlags: ['-O', 'ReleaseSafe'], // optional Zig-specific compiler flags
});
```

Install Zig 0.15.2+ on PATH, or select its installation with `zigToolchainDir`.
You can keep your native Clang/GCC/MSVC C/C++ toolchain. A normal Zig
`pub fn main()` is supported too. Imported modules and embedded resources are
tracked by the incremental cache, and mixed targets support registered cross
destinations. `zigModules` declares named modules; `zigInputs` covers computed
imports and resource paths. List imported modules as dependencies rather than
independent compilation roots.

See [Zig interoperability, modules, profiles and limits](build/README.zig.md).

### Automatic platform macros

Every C/C++ translation unit, including library targets and their headers, receives
these string macros automatically, without additional includes or configuration:

- `CLANK_OPERATING_SYSTEM`: `"windows"`, `"linux"`, `"macos"`, or `"other"`.
- `CLANK_ARCHITECTURE`: `"arm64"`, `"x86_64"`, or `"other"`.

The values describe the compiler's target platform, including registered Zig cross
targets. Clank supplies these definitions after project and target `defines`.

```c
printf("Platform: %s / %s\n", CLANK_OPERATING_SYSTEM, CLANK_ARCHITECTURE);
```

### Code-generation tasks

```ts
build.addTask({
  name: 'generate-version',
  inputs: ['VERSION'],
  outputs: ['include/generated_version.h'],
  version: 'v1',
  async action({ rootDir }) {
    const { readFile, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const version = (await readFile(join(rootDir, 'VERSION'), 'utf8')).trim();
    await writeFile(join(rootDir, 'include/generated_version.h'),
      `#define PROJECT_VERSION "${version}"\n`);
  },
});

build.addExecutable('app', {
  sources: ['src/main.c'],
  tasks: ['generate-version'],
});
```

Tasks can depend on other tasks, cache their input hashes, and must produce declared outputs. An output-less task runs on every build. Each task may invoke a subprocess safely through `context.run(argv)`. Rebuild triggers source/header dependency invalidation automatically.

### Configuration, native tools and code generation

Clank can probe the selected compiler, render configuration headers, build native
helper executables and run generators as dependencies of C/C++ compilation.
Generated paths use `buildPath(...)` and are isolated per build configuration and
cross destination. Compiler checks compile/link without running destination code;
positive and negative results are cached with discovered header dependencies.

```ts
import ProjectBuilder, { buildPath } from './build/index.ts';
const build = new ProjectBuilder({ includeDirs: [buildPath('include')] });
build.addConfigureHeader({
  name: 'configure', output: buildPath('include/config.h'),
  configure: async checks => ({
    HAVE_STDINT_H: await checks.hasHeader('stdint.h'),
    SIZEOF_VOID_P: await checks.sizeofType('void *'),
  }),
});
build.addHostExecutable('generator', { sources: ['tools/generator.cpp'] });
build.addGenerator({
  name: 'generate', tool: { target: 'generator' },
  inputs: ['schema.txt'], outputs: [buildPath('generated/schema.cpp')],
  args: context => [context.inputs[0], context.outputs[0]],
});
build.addExecutable('app', {
  sources: ['src/main.cpp', buildPath('generated/schema.cpp')],
  tasks: ['configure', 'generate'],
});
```

A native-tool phase builds the generators for the machine running Clank. Then
generation actions and destination compilation share the file dependency graph
and Worker pool. Generator depfiles track additional discovered inputs. A warm
build runs no generator/compiler commands; changed outputs invalidate consumers.

A real LLVM 19.1.7 project is included:

```sh
npm run build:llvm-tblgen -- --source /path/to/llvm-19.1.7.src --warm-check
```

It builds LLVM Support, the TableGen libraries, `llvm-min-tblgen` and `llvm-tblgen`,
generates LLVM tables and compiles a C++ consumer. It invokes Clank and the native
compiler directly. See [configuration/generator API and LLVM validation](build/README.configuration.md).

### CPU feature macros, compiler flags and build-script API

Native C/C++ builds automatically receive global `CLANK_CPU_*` feature macros.
They use **1 for true and 0 for false**, so `#if` works in both C and C++ without
including `<stdbool.h>`. The catalog covers every x86/AArch64 feature field in
our vendored Google `cpu_features`, including SSE versions, AVX/AVX2/AVX512
subsets, FMA3/FMA4, AES/VAES, BMI/BMI2, AMX, NEON, SVE/SVE2, SME/SME2,
cryptography, atomics, dot products and matrix extensions.

```c
#if CLANK_CPU_ARM_NEON
/* ARM SIMD implementation */
#elif CLANK_CPU_X86_AVX2
/* x86 AVX2 implementation */
#endif
```

Build scripts can query the same booleans through `cpu_arch.ts` or the public
`index.ts` / NPM entry point:

```ts
import ProjectBuilder, { getCpuFeatures, hasCpuFeature } from './build/index.ts';
// Direct module alternative: import getCpuFeatures from './build/cpu_arch.ts';
const cpu = await getCpuFeatures();
console.log(cpu.CLANK_CPU_ARM_SME2);
console.log(await hasCpuFeature('CLANK_CPU_X86_AVX2'));
const build = new ProjectBuilder({ cpuFeatures: true }); // default
// build.setCPUFeatures(false), build.build({ cpuFeatures: false }),
// or --no-cpu-features disables injection and avoids loading the detector.
```

Bun loads the appropriate shared library through `bun:ffi`; Node uses a small
native probe built from the same C bridge. Capabilities are cached per process.
A generated header is force-included in every C/C++ source, and its content is
tracked by the incremental cache. Assembly sources do not receive that header.
User `defines` can override individual CPU macros.

Clang and GCC (including MinGW) also receive the ISA flags for detected enabled
features: for example `-mavx2`, `-mfma`, or an ARM `-march=armv8-a+...` extension
list. Clank checks code generation and assembler acceptance with both the C and
C++ compilers and omits unsupported options. Fine-grained Clang target features
cover extensions without a driver spelling. Cross-compilation through Zig's
C/C++ driver uses the equivalent `-mcpu=baseline+...` profile, without host ISA
flags. Capabilities without a separate ISA option remain available as macros.

Explicit `-march`, `-mcpu`, `-mfpu`, `--target`/`-target` or `-arch` settings select
the target themselves and suppress automatic ISA flags for that language/target.
Other explicit flags follow automatic flags, so options such as `-mno-avx2`
retain normal compiler precedence. `cpuFeatures: false` / `--no-cpu-features`
disables both macro injection and ISA flags. See the [compiler flag details](build/README.cpu_features.md#compiler-instruction-set-flags).

Cross builds use editable deployment profiles instead of detecting the build
host. x86_64 assumes AES, all SSE variants, AVX, AVX2, BMI/BMI2 and FMA3;
VAES and every AVX512 subset are false. ARM/ARM64 assumes AES and NEON;
SVE/SVE2 and SME/SME2 are false. All other unspecified features are false.

```ts
const build = new ProjectBuilder({
  crossCpuFeatures: { // shared overrides for older deployment CPUs
    CLANK_CPU_X86_AVX: false,
    CLANK_CPU_X86_AVX2: false,
    CLANK_CPU_X86_FMA3: false,
  },
});
build.addCrossTarget('x86_64-linux-musl', {
  crossCpuFeatures: { CLANK_CPU_X86_SSE42: false },
});
```

Precedence is built-in profile, project settings, `build({ crossCpuFeatures })`,
then destination settings. Aliases such as `SSE42`/`SSE4_2` and `BMI`/`BMI1` stay
synchronized. `getCrossCpuFeatures('x64', overrides)` exposes the same assumed
profile to build scripts through `cpu_arch.ts` and `index.ts`. Native CPU detection
is unaffected by cross overrides. Unsupported native hosts use all-false values;
missing/broken native assets on supported hosts report an error.

For a source checkout, bootstrap your local detector with
`npm run build:cpu-features:native` (also run by `npm test`). To build all packaged
variants, use `npm run build:cpu-features`: Clank cross-compiles with Zig for
Windows/Linux/macOS on x86_64/ARM64, including separate Linux glibc and musl
variants. The cpu_features build sets **cpuFeatures: false** to break the bootstrap
dependency. NPM packaging builds and includes these native assets and their
Apache-2.0 license automatically; consumers need no C compiler or Zig.

See [the full CPU feature catalog and API](build/README.cpu_features.md).

### Parallel workers

Clank uses a lazy, reusable `node:worker_threads` pool with one Worker per active
source file. An up-to-date source, its dependencies, flags and output hashes are
checked before a Worker is requested; a fully cached build starts no Workers.
Each worker runs preprocessing and compilation for its assigned source, then
accepts another file. Independent archives, links and `context.run()` commands
also use the shared pool. JavaScript task callbacks keep their project closures.

The default job count uses all CPUs available to the process, without a 16-job
cap. The action graph preserves dependencies and shares CPU slots, memory
reservations and any parent GNU make jobserver across active work. Parallelism is
bounded by the ready actions and those limits. Override it with `jobs` / `--jobs`,
`scheduler.pools` or `--compile-jobs`, `--archive-jobs`, `--link-jobs`,
`--task-jobs` and `--pgo-jobs`. Every pool defaults to the global job count.

C compilation, task callbacks and PGO processes reserve 512 MiB per active
action by default. These estimates guide scheduling; Clank imposes no per-thread
RSS limit. On macOS, the adaptive scheduler counts reclaimable memory as available
so a low free-page count does not unnecessarily serialize the build. See
[scheduler memory settings](build/README.scheduler.md) for estimates and overrides.

PGO runs independent training inputs on separate Workers concurrently. Clang
uses a unique raw profile name for each input/process; GCC uses an isolated
counter directory per Worker, then merges those trees in a parallel balanced
graph using a matching `gcov-tool`. Both compilation phases, training and profile
merges share the same pool. The phases run in dependency order.

`BuildResult.workers` reports thread IDs, worker count and peak concurrency;
`BuildResult.pgo` includes training/merge scheduler reports. The exported
`WorkerPool` API also supports leases, cancellation, per-command timeouts and
shutdown that drains accepted work. The embedded worker runtime works in the
single-file NPM bundle under Bun and Node.

### Clank's incremental cache

Clank maintains its own project-local cache, without ccache or another compiler
cache service. File hashes and include-directory listings persist between builds.
Unchanged files reuse their SHA-256 digest when inode, size, mode and nanosecond
mtime/ctime match. Hashing streams files with bounded I/O concurrency.

All engine caches share `.clank-cache/`, or the configured `cache.directory`.
Configuration metadata, compiler probes, response files, preprocessing temporaries,
PGO working data and Zig caches live beneath that root, with separate namespaces
for output trees, configurations and cross destinations. `BuildResult.cacheDir`
locates an individual configuration's cache. Generated code, objects, libraries,
executables and `compile_commands.json` remain in the build output directory.
Older configuration caches are migrated from the output tree on its next build.

Ordinary GCC/Clang/MinGW/Zig C/C++ compilations also use a content-addressed
artifact store in `.clank-cache/`. After an in-place cache miss, Clank preprocesses
the source with the selected compiler and hashes the result together with raw
dependencies, the command, tool binaries and relevant environment. Raw input
hashes preserve debug checksums and macro information. It can restore objects and
depfiles from previous configurations, and restore static archives. Cached blobs
are checked against their SHA-256 before copying; mutable build outputs never
share hard links with the cache. Compiler diagnostics are replayed on restoration.

`clean()` removes build outputs and preserves the artifact store. `--rebuild`
forces native compilation and linking. The store is tied to the compilation paths
and toolchain. This first version has no automatic eviction; delete `.clank-cache/`
to discard stored variants. MSVC, PGO, assembly and recognized flags producing
auxiliary outputs use in-place incremental checks without object restoration.
Missing executables and shared libraries are linked again.
Sources expanding clock macros such as `__TIME__` also bypass object restoration.
GCC/MinGW units containing target or optimization pragmas, including in headers,
use native compilation and in-place incremental checks because older GCC versions
can select different headers under `-E`.

```ts
const build = new ProjectBuilder({
  cache: {
    directory: '.clank-cache',
    trustFileMetadata: true,
    envInputs: ['CUSTOM_COMPILER_MODE'],
  },
  explain: true,
});
```

- `--explain` reports rebuild reasons and artifact restorations.
- `--cache-dir PATH` selects the artifact store.
- `--hash-all` rehashes file contents and refreshes directory listings each build.
- `--no-cache` disables persisted hash reuse and artifact restoration; ordinary
  in-place incremental checks still run.

GCC/Clang depfiles include system headers. Include-tree changes detect newly
added headers that shadow an older include or affect `__has_include`. Object,
archive, linked and generated outputs are checked for content changes as well
as existence. An unchanged build preserves `compile_commands.json`'s timestamp.

Generator signatures include the callback text, explicit `version`, declared
inputs/tools and environment. `BuildTask.tools` accepts tool/configuration file
paths; `envInputs` declares environment variables the callback reads. Values
captured by a closure must be represented by inputs or `version`.

`BuildResult.incremental` reports files hashed, hashes reused, bytes read for
incremental fingerprints, objects restored and archives restored (`restoredLinks`).
`--verbose` also prints these counters. Cache metadata uses schema v3; older
metadata causes a one-time rebuild. Locks live in `.clank-lock/` beside the output
directories: `build-mimalloc/` uses `.clank-lock/build-mimalloc/owner.json`.
Each output tree has its own lock, protecting builds and cleans from concurrent
writers. Stale locks with dead local owners are recovered, and releasing a lock
removes its entry. `--dry-run` creates neither locks nor cache files.

Run the incremental regressions with `node --test build/tests/incremental.test.ts`
or `bun test build/tests/incremental.test.ts`.

## Features implemented

- Configurable **multiple targets** (executables, static/shared libraries) and dependency graphs, with cycle detection.
- Native C11 compilation, C++20, ASM files for GCC/Clang; toolchain-specific compiler and linker flags.
- Automatic Windows MSYS2 CLANG64 / UCRT64 / MINGW64 discovery plus optional MSVC, clang-cl, Clang and GCC.
- Parallel compile scheduling with bounded concurrency and failure propagation.
- **Content-based incremental builds**: compiler commands, tool binaries, relevant environment, C/C++ source and transitive headers are hashed, with persistent digest reuse and Clank's own object/archive cache. GCC/Clang use `-MD` depfiles. MSVC uses `/showIncludes`; a conservative project-header scan is used if localized include output cannot be parsed.
- Link caching and static archive replacement (no stale archive members after removing sources).
- Unique object paths based on source path digests; duplicate C filenames are safe.
- Build profiles: debug, release, relwithdebinfo. Optional GCC/Clang LTO (thin/full for Clang), MSVC LTCG.
- Automatic native GCC/MinGW and Clang PGO: instrument, train on files/folders, combine profiles, and rebuild optimized.
- Automatic response files for long linker/archive commands; helpful for large MSVC projects.
- Cross-platform output names and runtime rpaths for directly dependent Unix shared libraries. Windows DLLs are emitted alongside `.exe` outputs with import libraries under `lib/`.
- `compile_commands.json` generated alongside the build. No global prototype modifications or monkey patches.
- Programmatic API plus a small CLI (`--run`, `--clean`, `--jobs`, `--target`, `--rebuild`, `--dry-run`, `--verbose`, etc.).
- Strict failures on compiler errors; never silently report a successful build after a failed compiler invocation.
- Failure messages retain both stdout and stderr. Parallel builds report all failed actions already running when the first failure occurs, including without `--verbose`, under Node and Bun.
- Cross-compilation available as an option, but it requires to have Zig compiler installed on your system.

## Tested binary archives

Use `prepareBinaryPackage({ build, target, name, outputDir, logsDir, validate })`
to stage and validate the executable from a `BuildResult`, bundle Windows runtime
DLLs, and create ZIP/tar.gz archives with build metadata and SHA-256 checksums.
`requirePgo: true` checks the optimizer's recorded profile inputs, including
profiles in custom caches; no consumer needs to guess build directory layouts.
See [the binary distribution API](build/README.release.md).

## Automatic PGO

After defining your executable, enable PGO and provide representative inputs:

```ts
build.setPGO(true);
build.setPGOTraining(['benchmarks/', 'examples/demo.py']);
await build.build({ profile: 'release' });
```

Clank compiles the executable and its dependencies with instrumentation, recursively
expands the training directories, runs the instrumented executable once per file,
combines the profiles, and recompiles using PGO. Inputs are passed to the executable
as arguments: for an interpreter, this means `interpreter <absolute-script-path>`.
Inputs are sorted and deduplicated; files are not launched through a shell.

For projects with several executables or extra command-line arguments:

```ts
build.setPGOTraining(['benchmarks/', 'examples/demo.py'], {
  target: 'interpreter',
  extensions: ['.py'],
  args: ['--batch'], // interpreter --batch <file>
  // Or: args: file => ['--input', file, '--quiet'],
  cwd: '.',         // relative to the project root
  timeoutMs: 60_000, // optional, per input
  // jobs: 4,        // optional training concurrency cap
  // memoryMiB: 512, // estimated memory per training process
});
```

The constructor and `build()` also accept `pgo: true` and
`pgoTraining: { inputs: [...], target, args, extensions, cwd, timeoutMs, profdata, gcovTool, jobs, memoryMiB }`.
Use `setPGO(false)` or `--pgo off` to disable it; `--pgo auto` enables the full
pipeline using the training configuration from TypeScript. `--run` runs the final
optimized executable after the pipeline succeeds.

- Use `release` or `relwithdebinfo`. Native GCC/MinGW and Clang drivers are supported;
  MSVC, clang-cl, Zig and cross-target matrices are rejected.
- Clang requires its `compiler-rt` profiling runtime and a matching `llvm-profdata`, discovered next to the compiler,
  through `xcrun` on macOS, or on PATH (override it with training option `profdata: '/path/to/llvm-profdata'`).
  Raw profiles are isolated per training session and merged into one
  `<configuration cache>/pgo-data/merged.profdata`. `pgoDir` / `--pgo-dir` can change
  the Clang profile directory.
- GCC/MinGW accumulates counters separately for each active Worker, merges them
  with `gcov-tool` matching the compiler version, then copies the resulting `.gcda`
  **profile set** beside the object files. Override discovery with
  `gcovTool: '/path/to/gcov-tool'`. A serial training workload needs no merge tool.
  Old counters are removed before automatic training.
- Training inputs run concurrently and their completion order is unspecified.
  If the executable writes shared output files, use `jobs: 1` in its training
  options (or `--pgo-jobs 1`). A failed or timed-out input stops queued work and
  cancels other active training processes before the build lock is released.
- Every automatic PGO build retrains and recompiles both phases. Code-generation
  tasks run once for the pipeline. Manual `--pgo generate` and `--pgo use` remain
  available; `use` requires existing training profiles and its cache tracks their
  contents. Generate/use share object paths as required by GCC.
- Missing or empty training inputs, failing training commands and missing profiles
  stop the pipeline. Directory traversal excludes build outputs and rejects
  symbolic links. `--dry-run` prints both builds and training commands without
  writing outputs or running training (compiler/tool discovery still occurs).

Compiler details: [Clang PGO](https://clang.llvm.org/docs/UsersManual.html#profile-guided-optimization)
and [GCC instrumentation](https://gcc.gnu.org/onlinedocs/gcc/Instrumentation-Options.html).

## Publish your compiled executables to NPM

Clank can package existing binaries independently of `ProjectBuilder`. Put the
platform folders in `npm/` beside a separate publishing script:
`npm/windows_x86_64/tinypy.exe`, `npm/linux_arm64/tinypy`,
`npm/macos_arm64/tinypy`, and the other supplied OS/architecture pairs.

```ts
// publish_npm.ts; npm/ is resolved beside this file, regardless of the cwd.
import { publishNpmPackage } from 'clank-builder';

await publishNpmPackage({
  name: 'tinypy', version: '1.0.0', scriptUrl: import.meta.url,
}, { access: 'public', dryRun: process.argv.includes('--dry-run') });
```

This generates `dist-npm/` and invokes normal `npm publish`. All supplied
platforms are published in one package. During `npm install -g tinypy`, the
installer retains the host binary and removes other platform folders from the
installed copy; NPM registers the `tinypy` command. Supplied binaries are preserved.
Use `prepareNpmPackage` to generate the package without publishing.

See [the native package API and installation details](build/README.npm.md).

## Publishing Clank Builder to NPM

Install development dependencies with `bun install` and make Zig available on PATH, then run:

```sh
npm run upload:npm -- --build-only # Generate the package in dist/
npm run upload:npm -- --dry-run    # Preview the package without publishing
npm run upload:npm                # Build and publish with Bun
```

Run `npm run typecheck` and `npm run test:npm` to verify the script, the packed
library, TypeScript declarations and consumer tree shaking. Preview mode uses
`bun pm pack --dry-run`, which does not require npm credentials.

The script uses [Bun's bundler](https://bun.sh/docs/bundler) to transpile and combine
the library into one ESM `index.js`, with tree shaking and syntax optimization.
It preserves every public API export. [dts-bundle-generator](https://github.com/timocov/dts-bundle-generator)
combines the TypeScript declarations into `index.d.ts`. The prepared `dist/`
package contains those two files, `package.json`, `README.md`, `LICENSE`, and the
CPU detector libraries/probes plus their upstream license under `native/`.
Development scripts, tests and build-tool dependencies are excluded. Node.js
types remain a dependency because they appear in the public declarations.

The package name and version come from the root `package.json`; update the version
before each release. Authenticate with `npm login` or set `NPM_CONFIG_TOKEN` for
Bun. [Publishing options](https://bun.sh/docs/pm/cli/publish) can be passed after `--`:

```sh
npm run upload:npm -- --tag next
npm run upload:npm -- --otp 123456
```

`bun run upload:npm` accepts the same options. The script resolves its paths
relative to its own location, so it can also run from another working directory.

## Design/limits (explicit)

- BOLT, signed Windows resource/icon compilation, precompiled headers, unity builds, and remote/distributed caches are **not implemented yet**. Because build settings accept arbitrary compiler and linker flags, you can implement these workflows in TypeScript build scripts, but they are not automatic CLI modes.
- Incremental MSVC include discovery assumes English `/showIncludes` diagnostics (`VSLANG=1033`); when they are not available, all project headers under configured include roots are tracked conservatively, sacrificing some incremental granularity for correctness.
- The build engine has tests for Linux Clang/GCC and Windows MinGW-w64. Native macOS GCC/Clang builds, including PGO and LTO, are also exercised by the suite.
- Projects with unusual source generation/configuration may need explicit tasks and feature defines matching their original build systems. The PocketPy example reproduces core upstream flags, but does not enable optional modules such as periphery.
- Do not put a build directory outside the project or point it at the project root. `clean()` refuses unsafe output locations.
