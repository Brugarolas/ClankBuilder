# Tested binary distributions

`prepareBinaryPackage` stages a build output, checks its architecture, bundles
Windows runtime DLLs, runs your validation callback against the staged executable,
and writes an archive and SHA-256 companion file. It never publishes or uploads.
It uses the `BuildResult` returned by `build()` or `runBuildCli()`; consumers should
not reconstruct binary or profile paths from build directory names.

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

Archives use the host's `tar`: GNU/BSD tar for `.tar.gz` on Unix, and BSD tar for
`.zip` on Windows. Modern Windows includes BSD tar. Packaging a Windows result
from another OS also requires BSD tar for ZIP creation; a validation callback
that runs the binary must execute on a compatible host. Other Unix shared
libraries are not bundled automatically. `inspectBinaryHeader`, `verifyBinary`,
`verifyPgoProfiles`, `bundleWindowsRuntime` and `sha256File` are independently
exported for custom distribution workflows.
