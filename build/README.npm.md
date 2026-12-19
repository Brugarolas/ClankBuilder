# Publishing native executables to NPM

`prepareNpmPackage` and `publishNpmPackage` are independent of `ProjectBuilder`.
They package executables you have already built, including artifacts downloaded
from GitHub Actions with PGO. They do not compile or modify the supplied artifacts.

Put `npm/` **beside your publishing script**, regardless of the directory from
which you execute it:

```text
release/
  publish_npm.ts
  README.md                 # optional package documentation
  LICENSE                   # optional license text
  npm/
    windows_x86_64/tinypy.exe
    windows_arm64/tinypy.exe
    linux_x86_64/tinypy
    linux_arm64/tinypy
    macos_x86_64/tinypy
    macos_arm64/tinypy
```

Every supplied platform is included in one NPM package. All six are supported;
you can supply a subset or additional architectures such as `linux_riscv64`.
OS aliases `win32` and `darwin`, and architecture aliases such as `x64`, `amd64`
and `aarch64`, are normalized to the corresponding directory names above.
Duplicate platforms and missing executables are rejected before replacing an
existing prepared package. Symlinks and special files are rejected because NPM
does not package them as ordinary files.

Keep any DLLs, shared libraries and resources beside the executable in its
platform folder; the entire folder is copied. The executable must already be
configured to find those resources/libraries. A Linux folder represents one ABI:
provide a binary compatible with your supported distributions, such as a
statically linked musl build when appropriate.

Create a separate `publish_npm.ts`, for example:

```ts
import { publishNpmPackage } from 'clank-builder';

await publishNpmPackage({
  name: 'tinypy',
  version: '1.0.0',
  scriptUrl: import.meta.url,
  description: 'TinyPy interpreter',
  license: 'MIT', // use your project's actual license
}, {
  access: 'public',
  dryRun: process.argv.includes('--dry-run'),
});
```

```sh
bun /path/to/release/publish_npm.ts --dry-run
bun /path/to/release/publish_npm.ts
# Or use Node 22.16+ with TypeScript stripping:
node --experimental-strip-types /path/to/release/publish_npm.ts --dry-run
```

`scriptUrl` defaults to the entry script in `process.argv[1]`. Passing
`import.meta.url` also identifies the correct directory when the publishing code
is imported from another entry point. The current working directory is never
used to locate `npm/`.

To prepare without invoking NPM:

```ts
import { prepareNpmPackage } from 'clank-builder';

const prepared = await prepareNpmPackage({
  name: '@my-org/tinypy',
  version: '1.0.0',
  scriptUrl: import.meta.url,
  command: 'tinypy', // defaults to the unscoped package name
  binary: 'tinypy',  // defaults to command; Windows adds .exe automatically
  outputDir: 'dist-npm', // relative to this script's directory
});
console.log(prepared.directory, prepared.platforms);
```

The prepared directory is retained for review, `npm pack`, or manual publication.
Clank only replaces output directories it previously created, marked by
`.clank-npm-package`; `npm/` and its original binaries are preserved. Optional
`readme` and `licenseFile` paths are relative to the script directory; otherwise
`README.md` and `LICENSE` are included when present. Metadata options also include
`author`, `homepage`, `repository` and `keywords`.

`publishNpmPackage(options, publishOptions)` prepares the package and executes
ordinary `npm publish <prepared-directory>` from the script's directory, using
NPM's existing `.npmrc`, authentication and environment. Node and NPM must be
installed on the publishing machine, including when running the script with Bun.
Publish options are `dryRun`, `access`, `tag`, `registry`, `otp` and `provenance`.
NPM errors propagate to the caller. Publication does not run the installation
script or discard any platform.

The generated package uses NPM's standard [`bin` field](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#bin)
and [`postinstall` lifecycle](https://docs.npmjs.com/cli/v11/using-npm/scripts/):

```sh
npm install -g tinypy
tinypy example.py
```

During installation, a small Node script detects the host OS/architecture,
checks that its executable exists, sets executable permissions on Unix, and
removes the other platform folders from the **installed copy**. NPM creates the
global command link on Unix or command shim on Windows. The launcher passes
arguments, working directory, environment, standard streams, termination signals
and exit status through to the native executable. Unsupported hosts get an error
listing the available platforms before any folder is removed.

The installed package requires Node 18+ and has no dependency on Clank Builder,
Bun, a compiler or network downloads. With `--ignore-scripts`, the launcher still
selects and runs the correct binary, but the unused platforms remain installed.
