# Configuration and generated code

## Compiler checks

```ts
import ProjectBuilder, { buildPath } from './index.ts';
const build = new ProjectBuilder({ includeDirs: [buildPath('include')] });
build.addConfigureHeader({
  name: 'platform',
  output: buildPath('include/config.h'),
  async configure(checks) {
    return {
      HAVE_STDINT_H: await checks.hasHeader('stdint.h'),
      HAVE_PUTS: await checks.hasFunction('puts', { headers: ['stdio.h'] }),
      HAVE_SIZE_T: await checks.hasType('size_t', { headers: ['stddef.h'] }),
      SIZEOF_VOID_P: await checks.sizeofType('void *'),
      HAVE_VISIBILITY: await checks.hasFlag('-fvisibility=hidden'),
    };
  },
});
build.addExecutable('app', { sources: ['main.c'], tasks: ['platform'] });
```

`CompilerChecks` provides `compiles`, `links`, `hasHeader`, `hasFunction`,
`hasType`, `sizeofType`, `hasFlag` and `hasLibrary`. Options include `language`
(`c`/`cxx`), `headers`, `defines`, `flags`, `includeDirs`, `libraries` and explicit
`inputs`. Global compiler/include/link settings are inherited. These checks never
execute destination programs. Type sizes are found using compile-time assertions.

Positive and negative probe records are stored in `configure/` beneath
`context.cacheDir`, inside the common project cache. They track compiler/tool/environment/flag identity, source text,
discovered headers and include-directory contents. A missing header becoming
available invalidates its negative result. An unchanged configuration task skips
the callback entirely. `checks.statistics` reports executed/cached probes.

The header callback returns C macro values. Booleans become 1/0, numbers remain
numbers, strings contain raw C tokens, and null/undefined produce `/* #undef */`.
Use `JSON.stringify(value)` for a quoted C string. Supply `template: 'config.h.in'`
to render `#cmakedefine`, `#cmakedefine01`, `@VARIABLE@` and `${VARIABLE}` templates;
LLVM's header templates work without invoking CMake. Missing substitutions are
empty, matching that template format. Headers are written only when contents change.

Declare additional files through `inputs`, and environment variables through
`envInputs`. If a callback depends on other external mutable state, include it in
the task's `version`. The compiler-probe API can also be used inside a custom
`addTask({ usesToolchain: true, ... })`: construct `CompilerChecks(context)`, call
the probes and await `checks.finish()` before finishing the task.

## Native tools and generators

```ts
build.addHostExecutable('schema-tool', {
  sources: ['tools/schema.cpp'], dependencies: ['tool-support'],
});
build.addGenerator({
  name: 'schema', tool: { target: 'schema-tool' },
  inputs: ['schema/input.txt'],
  outputs: [buildPath('generated/schema.cpp')],
  depfile: buildPath('generated/schema.d'),
  args: context => [context.inputs[0], '-o', context.outputs[0],
    '-d', context.resolve(buildPath('generated/schema.d'))],
});
build.addExecutable('app', {
  sources: ['main.cpp', buildPath('generated/schema.cpp')], tasks: ['schema'],
});
```

`buildPath` addresses the active configuration directory, so source/headers for
different OS/architecture/profile builds cannot overwrite one another. List
generated source filenames explicitly; `sourceTree` is for existing source trees.
Normal strings are relative to the project root for inputs/outputs. Literal
generator arguments remain literal; `buildPath` arguments are resolved. An `args`
callback receives absolute `inputs`, `outputs`, `tool`, and `context.resolve()`.
The actual argv participates in its cache key, including values captured by the
callback. No shell is used.

`tool` can be `{ target: 'name' }` or an existing native program path (for example
`process.execPath`). Host tools and their library dependencies build natively in
`<buildDir>/host-tools/`, before the destination phase. They use the shared Worker
pool and job limits. Their configuration headers get their own build paths.
Project `host` settings can choose the native compiler, profile and flags; default
host tools use automatic compiler selection, release mode, no LTO and no PGO.
`BuildResult.hostTools` contains the resulting executable paths. Building with
`only: ['schema-tool']` builds that host executable directly.

Within a native build, an ordinary executable target can also be a generator.
Clank then adds its executable file as a dependency in the same graph. Foreign
destination executables are rejected as build tools. Use `addHostExecutable`
when crossing. Cycles are diagnosed before compilation.

Each generator declares every output, and optionally a Make-format depfile.
Changed tools, argv, inputs, discovered dependencies or tampered outputs cause
regeneration. Target `tasks` add ordering dependencies before its sources compile;
compiler depfiles determine which consumers actually need recompilation. A
callback/command failure stops dependents and does not cache a successful result.

Legacy `addTask` callbacks retain their `prepare` phase, before source discovery.
Use `phase: 'build'` for custom actions that depend on compiled tools or share the
compilation graph. A prepare task cannot depend on a build-phase task. Task
contexts can use `trackInputs()` and `trackDirectories()` to declare dependencies
discovered during execution. Declared inputs are checked for changes during the task.

Clank excludes its own object/link/cache/probe files and temporary preprocessing
directories from include-name tracking. Generated headers remain tracked. Separate
configuration and generated-table include roots when bootstrapping a tool that
will subsequently populate another include tree, as the LLVM example does.

## LLVM 19.1.7 milestone

Download the official `llvm-19.1.7.src.tar.xz` release archive and extract it, or
use the `llvm/` directory of an LLVM monorepo checkout at `llvmorg-19.1.7`:

```sh
npm run build:llvm-tblgen -- --source /path/to/llvm-19.1.7.src --jobs 8 --warm-check
```

`--source` can also be provided through `CLANK_LLVM_SOURCE`. `--dry-run`,
`--explain` and `--no-adaptive` are available. The project is pinned to 19.1.7 and
uses C++17, portable BLAKE3, and no optional compression/Z3/network libraries.
Its source lists are expressed in TypeScript; CMake/Ninja are not executed.

It builds LLVMDemangle, LLVMSupport, LLVMTableGen, LLVMTableGenBasic,
LLVMCodeGenTypes, LLVMTableGenCommon, llvm-min-tblgen and llvm-tblgen. The minimal
tool generates intrinsic, attribute and value-type tables needed to bootstrap
the full tool. The full tool generates another value-type table which a C++
consumer compiles into the validation archive. `--warm-check` then requires zero
compilations, links and Worker commands on the second build.

This milestone covers Support/TableGen rather than all LLVM/Clang backends. It
has been built and run on macOS ARM64; the generic configuration/generator flow
is also tested with real x86_64/ARM64 cross builds. Other native LLVM platforms
still need runtime CI validation.

Upstream source: [LLVM 19.1.7 release](https://github.com/llvm/llvm-project/releases/tag/llvmorg-19.1.7).
