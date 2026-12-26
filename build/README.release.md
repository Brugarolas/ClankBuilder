# Tested binary distributions

`prepareBinaryPackage` stages a build output, checks its architecture, bundles
Windows runtime DLLs, runs your validation callback against the staged executable,
and writes an archive and SHA-256 companion file. It never publishes or uploads.
It uses the `BuildResult` returned by `build()` or `runBuildCli()`; consumers should
not reconstruct binary or profile paths from build directory names.

Shared libraries use the same API. Select the shared target and use
`format: 'zip'` to create a ZIP on every host. `BuildResult.importLibraries`
records Windows import libraries (`.dll.a` or `.lib`); the selected target's
import library is staged automatically beside its DLL. Validation callbacks can
use `binary` (the executable or shared library), `importLibrary` and `directory`
to compile an external consumer against the staged headers and library.
`executable` remains an alias for `binary` for existing callbacks.

PGO for a shared library uses an ordinary training executable that depends on
the shared target. Both phases include the library and its dependencies. Unix
shared libraries record a relocatable `@rpath` install name on macOS or a basename
SONAME on Linux; application consumers still configure their runtime search path.

```ts
import ProjectBuilder, { prepareBinaryPackage, validateBinary } from 'clank-builder';

const builder = new ProjectBuilder({ profile: 'release' });
builder.addExecutable('app', { sources: ['main.c'] });
builder.setPGOTraining(['workloads/']);
const build = await builder.build({ pgo: true, lto: 'full' });

await prepareBinaryPackage({
  build, target: 'app', name: `app-${process.platform}-${build.arch}`,
  rootDir: process.cwd(), outputDir: 'dist', logsDir: 'validation',
  requirePgo: true,
  files: [{ source: 'LICENSE', destination: 'LICENSE' }],
  metadata: { project: 'app' },
  validate: async ({ executable, rootDir, logsDir, env }) => {
    const checks = await validateBinary({
      executable, rootDir, logsDir, env,
      checks: [{ name: 'smoke', args: ['--self-test'], stdout: [/passed/] }],
    });
    return { tests_passed: checks.length };
  },
});
```

`BuildResult.configuration` records the effective profile, LTO and PGO modes and
the exact `profileFiles` consumed by profile-use compilation. Clang profiles may
live in the configuration cache or a custom `pgoDir`; GCC profiles live alongside
their corresponding objects. `requirePgo` requires a profile-use result and
nonempty regular profile files at those recorded paths. No PGO profiles are added
to the distribution itself. `BuildResult.compiler` records the resolved compiler
path, arguments, version and identity, reusing toolchain detection's version probe.

The archive has one top-level directory named `name`, containing the executable,
the requested files, any runtime DLLs and `build-info.json`. Metadata includes
the actual architecture/platform, compiler, host, runtime, build configuration,
profile paths and binary hash. These measured fields take precedence over custom
metadata. Temporary staging is removed on success or failure. Validation must
succeed before a new archive is written to the output directory.

`validateBinary` captures output for every check, reports exit codes (including
Windows native status codes), checks optional output regexes and enforces a
per-check timeout (default 180 seconds). It always writes `tests.json`, then
rejects if any check failed. A check can supply its own working directory,
environment overrides and a separate `logFile`. Expected diagnostic output from
successful checks stays in the report rather than being streamed as CI errors.

On Windows, the default import reader is the compiler directory's
`llvm-readobj.exe`, falling back to `objdump.exe`. The recursive dependency walk
copies DLLs from the toolchain and its MinGW runtime directory, validates each
architecture, rejects unresolved non-system imports and includes toolchain
license notices. `windowsRuntime` can configure extra search directories, the
system directory or a custom `readImports` callback. The validation environment's
PATH includes only the staging directory, project root and System32 so an
installed toolchain cannot hide a missing DLL.

Archives default to `.zip` for Windows targets and `.tar.gz` elsewhere;
`format: 'zip' | 'tar.gz'` overrides this. They use the host's `tar`, falling back
to the `zip` command for ZIP creation when tar does not support that format
(such as GNU tar). Modern macOS and Windows include BSD tar. A validation callback
that runs the binary must execute on a compatible host. Other Unix shared
libraries are not bundled automatically. `inspectBinaryHeader`, `verifyBinary`,
`verifyPgoProfiles`, `bundleWindowsRuntime` and `sha256File` are independently
exported for custom distribution workflows.
