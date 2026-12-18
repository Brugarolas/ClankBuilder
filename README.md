# Clank Build

**C/C++ builds expressed in ordinary TypeScript.** No CMake, Ninja, Make, or shell scripts are used by the build engine. Bun executes the TypeScript configuration; the engine invokes native compilers directly.

Based on the four original files (`main-builder.ts`, `arch.ts`, `extended.ts`, and `build-project.ts`), rewritten into a complete initial build system rather than incrementally patching the original unsafe command runner.

## Configure your own C/C++ project

```ts
import ProjectBuilder, { sourceTree, runBuildCli } from './index.ts';

const build = new ProjectBuilder({
  rootDir: process.cwd(),
  buildDir: 'build-ts',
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

## Features implemented

- Configurable **multiple targets** (executables, static/shared libraries) and dependency graphs, with cycle detection.
- Native C11 compilation, C++20, ASM files for GCC/Clang; toolchain-specific compiler and linker flags.
- Automatic Windows MSYS2 CLANG64 / UCRT64 / MINGW64 discovery plus optional MSVC, clang-cl, Clang and GCC.
- Parallel compile scheduling with bounded concurrency and failure propagation.
- **Content-based incremental builds**: compile command, toolchain identity, C/C++ source and actual transitive compiler-reported headers are hashed. GCC/Clang use `-MMD` depfiles. MSVC uses `/showIncludes`; a conservative project-header scan is used if localized include output cannot be parsed.
- Link caching and static archive replacement (no stale archive members after removing sources).
- Unique object paths based on source path digests; duplicate C filenames are safe.
- Build profiles: debug, release, relwithdebinfo. Optional GCC/Clang LTO (thin/full for Clang), MSVC LTCG.
- Automatic native GCC/MinGW and Clang PGO: instrument, train on files/folders, combine profiles, and rebuild optimized.
- Automatic response files for long linker/archive commands; helpful for large MSVC projects.
- Cross-platform output names and runtime rpaths for directly dependent Unix shared libraries. Windows DLLs are emitted alongside `.exe` outputs with import libraries under `lib/`.
- `compile_commands.json` generated alongside the build. No global prototype modifications or monkey patches.
- Programmatic API plus a small CLI (`--run`, `--clean`, `--jobs`, `--target`, `--rebuild`, `--dry-run`, `--verbose`, etc.).
- Strict failures on compiler errors; never silently report a successful build after a failed compiler invocation.
- Cross-compilation available as an option, but it requires to have Zig compiler installed on your system.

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
});
```

The constructor and `build()` also accept `pgo: true` and
`pgoTraining: { inputs: [...], target, args, extensions, cwd, timeoutMs, profdata }`.
Use `setPGO(false)` or `--pgo off` to disable it; `--pgo auto` enables the full
pipeline using the training configuration from TypeScript. `--run` runs the final
optimized executable after the pipeline succeeds.

- Use `release` or `relwithdebinfo`. Native GCC/MinGW and Clang drivers are supported;
  MSVC, clang-cl, Zig and cross-target matrices are rejected.
- Clang requires its `compiler-rt` profiling runtime and a matching `llvm-profdata`, discovered next to the compiler or
  on PATH (override it with training option `profdata: '/path/to/llvm-profdata'`).
  Raw profiles are isolated per training session and merged into one
  `<build directory>/pgo-data/merged.profdata`. `pgoDir` / `--pgo-dir` can change
  the Clang profile directory.
- GCC/MinGW automatically accumulates each run into a single **profile set** of
  `.gcda` files beside the object files; GCC does not consume an LLVM-style single
  profile file. Old counters are removed before automatic training.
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

## Design/limits (explicit)

- BOLT, signed Windows resource/icon compilation, precompiled headers, unity builds, and remote/distributed caches are **not implemented yet**. Because build settings accept arbitrary compiler and linker flags, you can implement these workflows in TypeScript build scripts, but they are not automatic CLI modes.
- Incremental MSVC include discovery assumes English `/showIncludes` diagnostics (`VSLANG=1033`); when they are not available, all project headers under configured include roots are tracked conservatively, sacrificing some incremental granularity for correctness.
- The v2 build engine is **tested with Linux Clang and GCC, and Windows with MinGW-w64**. It should work on any machine, but it's only tested on those.
- Projects with unusual source generation/configuration may need explicit tasks and feature defines matching their original build systems. The PocketPy example reproduces core upstream flags, but does not enable optional modules such as periphery.
- Do not put a build directory outside the project or point it at the project root. `clean()` refuses unsafe output locations.
