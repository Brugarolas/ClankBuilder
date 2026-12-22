# Clank Builder — C/C++ and Zig build system written in TypeScript

Clank directly compiles translation units with Clang/GCC/MinGW/MSVC and links
static archives, shared libraries and executables. There is no CMake, Make,
Ninja or XMake in the build pipeline.

Zig sources compile with `zig build-obj` in the same Worker pool and can share
targets with C/C++. Both C/C++ and Zig entry points are supported, along with
named modules, generated sources, incremental imports/resources and cross targets.
[Zig API and interoperability](README.zig.md).

## Files

- `index.ts` — library entry point, re-exporting Clank's functions, classes, constants and types.
- `npm.ts` — standalone packaging/publication of prebuilt executables with NPM installation and global command setup.
- `main-builder.ts` — incremental compiler, target DAG and linker.
- `src/types.ts` — typed public configuration API.
- `src/toolchains.ts` — compiler and linker discovery.
- `src/configure.ts` — cached compiler probes and configuration headers.
- `src/generators.ts` — generator commands and depfile tracking in the compilation graph.
- `src/zig.ts` — Zig import/resource dependency discovery.
- `llvm_tblgen.build.ts` — LLVM 19.1.7 Support/TableGen build and warm-build validation.
- `cpu_arch.ts` — query CPU feature booleans from a build script; also exported by `index.ts`.
- `cpu_features.build.ts` — bootstrap native detectors with CPU injection disabled.
- `cli.ts` — reusable CLI flags (Bun or Node 22.16+ with type stripping).
- `tests/*.test.ts` — offline integration tests.
- `build-project.ts` — generic example project definition.

To embed Clank in another project, copy these files into `builder/`, then
write a project-specific entry point, e.g. `builder/zstd.build.ts`. The
separately provided Fire Zstd package contains a complete example.

Import the API from `index.ts` in project definitions:

```typescript
import ProjectBuilder, { sourceTree, runBuildCli, type ProjectSettings } from './index.ts';
```

`ProjectBuilder` is also available as a named export.

To build the NPM package, run `npm run upload:npm -- --build-only` from the
repository root. Use `--dry-run` to preview publication, or omit both options
to publish. The package contains a bundled ESM `index.js`, a single `index.d.ts`,
its manifest, README and ISC license. See [publishing instructions](../README.md#publishing-clank-builder-to-npm).

To distribute your own executables, use `prepareNpmPackage` / `publishNpmPackage`
without a `ProjectBuilder`. Place `npm/OS_Arch/binary` beside your separate
publishing script; installation selects the host platform and exposes the command
through NPM's `bin` field. [Native package API](README.npm.md).

## New in this version

### Own incremental and artifact cache

Clank persists file hashes and directory listings and maintains a content-addressed
object/archive store in `.clank-cache/`. It validates include search changes,
compiler/tool contents, selected environment variables and output integrity.
Incremental metadata, compiler probes, response/preprocessing files, default PGO
working data and Zig caches also live under that single cache root, separated by
output tree/configuration. Use `cache.directory` to relocate the complete cache
and `BuildResult.cacheDir` to find configuration state. Older caches migrate on
the next build; `clean()` preserves this common cache.
Ordinary GNU C/C++ cache misses use the actual preprocessed source to identify
reusable objects. `clean()` preserves this store; `--rebuild` forces native tools.

Use `--explain`, `--cache-dir PATH`, `--hash-all` and `--no-cache` to inspect and
control it. `BuildResult.incremental` contains reuse and hashing counters.
Generators can declare `tools` and `envInputs`; their callback text and `version`
also participate in invalidation. Concurrent builds/cleans of one output tree
are rejected by a process lock. [Details and limits](../README.md#clanks-incremental-cache).

### Automatic platform macros

Clank defines `CLANK_OPERATING_SYSTEM` (`"windows"`, `"linux"`, `"macos"`, or
`"other"`) and `CLANK_ARCHITECTURE` (`"arm64"`, `"x86_64"`, or `"other"`)
as string literals in every C/C++ translation unit and its headers,
including library targets. No includes or configuration are needed. Values follow
the compiler's target, including Zig cross-compilation, and take precedence over
project and target `defines`.

### Automatic PGO

```typescript
builder.setPGO(true);
builder.setPGOTraining(['benchmarks/', 'examples/demo.py'], {
  extensions: ['.py'], // optional; otherwise every regular file is used
});
await builder.build({ profile: 'release' });
```

This builds with instrumentation, runs the instrumented executable once per
training file in parallel Workers (directories are recursive), combines the profiles,
then rebuilds with PGO. Add `target: 'app'` if multiple executables exist, `args: ['--batch']`
for prefix arguments, or `args: file => ['--input', file, '--quiet']` for custom
arguments. `cwd`, `timeoutMs` and a Clang `profdata` tool path are optional.

Clang merges all raw profiles into `pgo-data/merged.profdata` using `llvm-profdata`.
GCC/MinGW isolates counters per Worker, merges them with a matching `gcov-tool`
(optionally set `gcovTool`), then restores its native per-object `.gcda` profile set.
Use training `jobs` or `--pgo-jobs` to cap concurrency, and `memoryMiB` to declare
estimated training memory. Use training `jobs: 1` when inputs write shared files.
The default pool uses all available CPUs; unchanged sources are filtered before
requesting a Worker, so an unchanged build starts no Workers.

Both compilers support native release/relwithdebinfo builds; MSVC, clang-cl, Zig
and cross-target matrices are unsupported. Each automatic build starts fresh
training. Failed training or absent profiles stop before the optimized build.

`--pgo auto` uses the TypeScript training configuration; `--pgo off` disables it.
Manual `--pgo generate` / `--pgo use` remain available. `--dry-run` previews the
pipeline without training or output changes. See [the full PGO API](../README.md#automatic-pgo).

### Pinned Git checkouts

```typescript
builder.addGitCheckout({
  name: 'upstream-source',
  repository: 'https://github.com/facebook/zstd.git',
  ref: 'v1.5.7',
  commit: 'f8745da6ff1ad1e7bab384bd1f9d742439278e99',
  directory: 'vendor/zstd',
});
```

Attach `tasks: ['upstream-source']` to a target to clone and verify that source
before discovering or compiling its `.c` files. The commit must be the exact
40-character hash. Existing cached checkouts are checked again on every build
for correct HEAD and clean tracked/untracked sources. No `git pull`, no shell evaluation,
and no silently updated tags. `--clean` intentionally preserves vendor trees.
To change an upstream revision, delete the existing vendored checkout and
rerun the build. `--dry-run` needs a pre-existing source checkout.

### Static-to-shared linking

```typescript
builder.addStaticLibrary('codec', {
  sources: [sourceTree('vendor/codec/src', { extensions: ['.c'] })],
  tasks: ['upstream-source'],
  includeDirs: ['vendor/codec/include'],
});

builder.addSharedLibrary('module', {
  sources: ['native/module.c'],
  dependencies: ['codec'],
});
```

The `codec` archive is linked into the `module` shared library, rather than
becoming a separate runtime dependency. On ELF/Mach-O, Clank now enables
position-independent code automatically for static dependencies of shared
libraries (unless explicitly disabled, which produces an error).

The link cache tracks *transitive* static archive changes, not just direct
libraries; if a dependency three levels deep changes, the final module
is relinked. Existing `addStaticLibrary`, `addSharedLibrary`, `--lto`,
`--jobs`, `--rebuild` and `--target` APIs are preserved.

`runBuildCli` now returns the `BuildResult | undefined`. Existing programs
that ignore its return value still work, while project entry points can
copy outputs into a package staging directory.

## Running tests

```bash
node --experimental-strip-types --test tests/*.test.ts
```

The tests cover Git checkouts, recursive static-link invalidation, static
archives into shared libraries, and (on Linux x86-64 with libzstd-dev)
linking the real Zstd static archive into the Fire native wrapper.

`node --experimental-strip-types` is a Node 22.16+ alternative to Bun; it
is not needed when executing the same TypeScript project through Bun.

## Toolchain notes

GCC discovery recognizes versioned pairs such as `gcc-16` / `g++-16` and rejects
Clang aliases named `gcc`. On macOS, Apple static archives use `libtool` and
`-filelist` for long input lists; `llvm-profdata` is also discovered through
the selected Xcode/Command Line Tools installation with `xcrun`.

The build is *native*, not cross-compilation. For a particular OS/CPU, run
Clank with a compiler targeting that platform. An MSVC `.lib` linked into a
DLL does not need an extra Zstd DLL. An ELF `.so` produced from a PIC `.a`
likewise has no `libzstd.so` dependency. This does **not** statically link
all system libraries or the CRT; that is an independent ABI/redistribution
choice.

### CPU capabilities

CPU feature macros are injected globally into C/C++ by default, as 1/0 booleans.
Clang/GCC also receive supported ISA flags; Zig's C/C++ cross driver receives
the corresponding CPU profile. Compiler and assembler support is probed before
adding flags, and explicit CPU/architecture settings take precedence.
Use `cpuFeatures: false`, `setCPUFeatures(false)` or `--no-cpu-features` to disable
both macros and ISA flags. `cpu_arch.ts` exposes `getCpuFeatures()` and `hasCpuFeature(...)` for project
scripts. Run `npm run build:cpu-features:native` after checking out the sources;
NPM packages include the detectors. Cross builds use configurable x86/ARM
profiles; customize them with `crossCpuFeatures` globally or per destination and
query them with `getCrossCpuFeatures(...)`. See [CPU feature API and catalog](README.cpu_features.md).

### Configuration and generators

Use `addConfigureHeader(...)` for compiler checks and generated configuration
headers, `addHostExecutable(...)` for native build tools, and `addGenerator(...)`
for code generation inside the compilation DAG. `buildPath(...)` makes generated
paths configuration-local, including cross builds. See [the complete API and LLVM example](README.configuration.md).
