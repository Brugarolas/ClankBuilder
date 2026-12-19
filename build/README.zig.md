# Zig and mixed C/C++ projects

Clank accepts `.zig` sources in executable, static-library and shared-library
targets. Each declared Zig root is compiled with `zig build-obj` in the same
Worker pool as C/C++ sources. Objects are linked by the selected C/C++ toolchain;
Zig can call C functions and export functions to C/C++ using the C ABI.
See Zig's [object-file interoperability](https://ziglang.org/documentation/0.15.2/#Mixing-Object-Files).

```ts
import ProjectBuilder, { runBuildCli } from 'clank-builder';

const build = new ProjectBuilder({
  toolchain: 'auto', // native Clang/GCC/MSVC, or 'zig' for zig cc/c++
  profile: 'release',
});

build.addExecutable('app', {
  sources: ['main.cpp', 'helpers.c', 'math.zig'],
});

await runBuildCli(build, 'app');
```

```zig
// math.zig
extern fn c_value() c_int;

export fn zig_answer() c_int {
    return c_value() + 2;
}
```

```c
// helpers.c
int c_value(void) { return 40; }
```

```cpp
// main.cpp
#include <iostream>
extern "C" int zig_answer(void);

int main() {
    std::cout << zig_answer() << '\n';
}
```

The entry point may also be Zig's ordinary `pub fn main()`. Declare its root in
`sources` alongside any C/C++ helpers. Clank uses Zig's LLVM backend, libc startup
support and compiler runtime when generating the object, so it can be linked by
the normal platform linker. Provide one entry point per executable.

```ts
build.addExecutable('zig-app', {
  sources: ['main.zig', 'helpers.c'],
});
```

```zig
// main.zig
extern fn c_value() c_int;

pub fn main() void {
    if (c_value() != 40) @panic("unexpected C result");
}
```

Install Zig 0.15.2 or newer with its LLVM backend. Clank finds Zig on PATH even
when using a different C/C++ compiler. `zigToolchainDir` in project settings or
`build()` overrides can select a Zig installation explicitly. Native Windows
objects use the selected C/C++ toolchain's MSVC or GNU ABI. Clank uses its existing
cross targets for mixed builds:

```ts
build.addCrossTarget('x86_64-linux-musl');
build.addCrossTarget('aarch64-linux-musl');
build.addCrossTarget('x86_64-windows-gnu');
build.addCrossTarget('aarch64-windows-gnu');
build.addCrossTarget('x86_64-macos');
build.addCrossTarget('aarch64-macos');
```

Zig roots use the target's architecture/OS, PIC setting and build profile:

| Clank profile | Zig mode | Debug symbols |
| --- | --- | --- |
| `debug` | `Debug` | retained |
| `release` | `ReleaseFast` | stripped |
| `relwithdebinfo` | `ReleaseFast` | retained |

Use project/target `zigFlags` for Zig-specific options, including overriding the
optimization mode with `['-O', 'ReleaseSafe']`. `commonFlags`, `cFlags`,
`cxxFlags` and `asmFlags` retain their existing C/C++/assembly meanings. Project
and target include directories and C macro definitions are supplied to Zig's
C-import environment. This includes Clank's OS, architecture and enabled CPU
feature definitions. Zig itself can inspect `@import("builtin")` for native
language target information.

Zig roots participate in dependency ordering, generated-source tasks, compilation
commands, output validation and Clank's incremental cache. A warm build launches
no compiler Workers. Zig's internal job count is one per Worker to respect Clank's
global concurrency budget. All caches default to the project's `.clank-cache/`
(or `cache.directory`), with each build configuration using its own namespace;
an explicit `ZIG_GLOBAL_CACHE_DIR` is respected. Zig objects use in-place
incremental reuse; Clank's preprocessed C/C++ artifact restoration does not apply
to them. C/C++ PGO and LTO can coexist with Zig machine-code objects; Zig sources
are not instrumented by Clank's GCC/Clang PGO pipeline or included in C/C++ LTO.

## Modules and resources

Declare Zig **compilation roots**, rather than listing every imported `.zig`
file as an independent source. Imports are compiled as part of their root.
`sourceTree` includes `.zig` by default, so use explicit roots or exclusions when
a tree also contains modules imported by those roots.

Clank follows literal relative/absolute `@import` and `@embedFile` references,
including nested imports. Changes to imported files or embedded data rebuild
their consumers. Comments and strings containing example import syntax are
ignored. Declared but unused imports can conservatively cause a rebuild.

Use `zigModules` for named modules. Each named module can import the other
declared modules; all receive the target's settings. Generated module roots may
use `buildPath(...)` and participate in the file dependency graph.

```ts
build.addStaticLibrary('math', {
  sources: ['math/root.zig'],
  zigModules: { tables: 'tables/root.zig' },
  // root.zig can now use @import("tables")
});
```

Computed `@import`/`@embedFile` paths require explicit `zigInputs`, containing the
files or directories the expression may use. Explicit directories are scanned
recursively and their contents are tracked. Unsupported dynamic dependency
expressions fail with an explanation instead of being silently omitted.

```ts
build.addExecutable('generated-app', {
  sources: ['main.c', buildPath('generated/math.zig')],
  zigModules: { configuration: buildPath('generated/config.zig') },
  zigInputs: [buildPath('generated/value.txt')],
  tasks: ['generate'],
});
```

C-import project headers are tracked conservatively; retained compiler C-import
depfiles add further discovered inputs. Declare external/generated headers and
other inputs with `zigInputs` when they are not covered by that scan. The Zig
compiler supplies its own C translation support and platform SDK requirements.

Validation covers native mixed C/C++/Zig executables, static/shared libraries,
multiple Zig roots, a Zig `main`, generated/named modules, imports/resources,
incremental rebuilds, errors, and mixed archives for the six OS/architecture pairs.
Native execution is validated on macOS ARM64; cross-platform archives are checked
without running destination code.
