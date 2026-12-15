/**
 * TinyPy project definition for Clank Build.
 *
 * Commands (from the project root):
 *   bun run build/tinypy.build.ts --release --compiler mingw --allocator mimalloc
 *   bun run build/tinypy.build.ts --release --compiler mingw --allocator system
 *
 *   bun run build/tinypy.build.ts --release --compiler mingw --jit on --pgo auto --lto full
 *
 * All C sources are compiled directly; CMake and shell scripts are not used.
 */
import ProjectBuilder, { sourceTree } from './main-builder.ts';
import { parseCli, runBuildCli } from './cli.ts';
import { detectToolchain } from './src/toolchains.ts';
import { existsSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

type AllocatorMode = 'mimalloc' | 'system';
type JitMode = 'on' | 'off';

interface TinyPyOptions {
  readonly allocator: AllocatorMode;
  readonly jit: JitMode;
  readonly mirTest: boolean;
  readonly hashTest: boolean;
  readonly cliArgs: string[];
}

/** Read project-specific arguments and forward build options to Clank's CLI parser. */
function selectTinyPyOptions(argv: readonly string[]): TinyPyOptions {
  let allocator: AllocatorMode = 'mimalloc';
  let jit: JitMode = 'off';
  let mirTest = false;
  let hashTest = false;
  let pgoTrain = false;
  let allocatorSelected = false;
  let jitSelected = false;
  const cliArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      cliArgs.push(...argv.slice(i));
      break;
    }

    if (arg === '--mir-test') {
      if (mirTest) throw new Error('Specify --mir-test only once.');
      mirTest = true;
      continue;
    }

    if (arg === '--hash-test') {
      if (hashTest) throw new Error('Specify --hash-test only once.');
      hashTest = true;
      continue;
    }

    if (arg === '--pgo-train') {
      if (pgoTrain) throw new Error('Specify --pgo-train only once.');
      pgoTrain = true;
      continue;
    }

    const equal = arg.indexOf('=');
    const option = equal === -1 ? arg : arg.slice(0, equal);
    if (option === '--interpreter') {
      throw new Error('--interpreter was removed: the register VM is the only interpreter.');
    }
    if (option !== '--allocator' && option !== '--jit') {
      cliArgs.push(arg);
      continue;
    }

    let value: string;
    if (equal !== -1) {
      value = arg.slice(equal + 1);
    } else {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error(`Missing value for ${option}.`);
      }
      value = next;
      i++;
    }

    if (option === '--allocator') {
      if (allocatorSelected) throw new Error('Specify --allocator only once.');
      if (value !== 'mimalloc' && value !== 'system') {
        throw new Error(`Invalid allocator ${JSON.stringify(value)}. Expected mimalloc or system.`);
      }
      allocator = value;
      allocatorSelected = true;
    } else {
      if (jitSelected) throw new Error('Specify --jit only once.');
      if (value !== 'on' && value !== 'off') {
        throw new Error(`Invalid JIT mode ${JSON.stringify(value)}. Expected on or off.`);
      }
      jit = value;
      jitSelected = true;
    }
  }

  if (mirTest && jit !== 'on') {
    throw new Error('--mir-test requires --jit on.');
  }
  if (hashTest && mirTest) {
    throw new Error('--hash-test cannot be combined with --mir-test.');
  }
  // Compatibility alias only: Clank owns the complete PGO pipeline.
  if (pgoTrain) {
    const options = parseCli(cliArgs);
    if (options !== 'help' && options.pgo !== undefined) {
      throw new Error('--pgo-train is an alias for --pgo auto; specify only one.');
    }
    cliArgs.unshift('--pgo', 'auto');
  }
  return { allocator, jit, mirTest, hashTest, cliArgs };
}

async function main(): Promise<void> {
  const { allocator, jit, mirTest, hashTest, cliArgs } = selectTinyPyOptions(process.argv.slice(2));
  const options = parseCli(cliArgs);
  const inspectionOnly = options === 'help' || options.doctor || options.clean;
  const automaticPgo = options !== 'help' && options.pgo === true;

  if (!inspectionOnly && automaticPgo && (mirTest || hashTest)) {
    throw new Error('--pgo auto trains tinypy-cli; do not combine it with --mir-test or --hash-test.');
  }

  const cwd = process.cwd();
  const hasProjectLayout = (path: string): boolean =>
    existsSync(join(path, 'src')) && existsSync(join(path, 'examples'));
  const root = hasProjectLayout(cwd)
    ? cwd
    : hasProjectLayout(resolve(cwd, '..'))
      ? resolve(cwd, '..')
      : cwd;

  const useMimalloc = allocator === 'mimalloc';
  const mimallocSource = join(root, 'lib', 'mimalloc', 'src', 'static.c');
  const mimallocHeader = join(root, 'lib', 'mimalloc', 'include', 'mimalloc.h');
  const mimallocBootstrap = join(root, 'build', 'mimalloc_bootstrap.c');
  const mimallocRealloc = join(root, 'build', 'mimalloc_realloc.c');
  const sljitSource = join(root, 'lib', 'sljit', 'sljit_src', 'sljitLir.c');
  const sljitHeader = join(root, 'lib', 'sljit', 'sljit_src', 'sljitLir.h');
  const nativeSource = join(root, 'src', 'jit', 'native.c');
  const nativeHeader = join(root, 'include', 'tinypy', 'jit', 'native.h');
  const xxhashSources = [
    'build/xxhash_scalar.c', 'build/xxhash_dispatch.c',
    'build/xxhash_arm64_dispatch.c', 'build/xxhash_arm64_neon.c', 'build/xxhash_arm64_sve.c',
  ];

  if (!inspectionOnly) {
    for (const filename of [...xxhashSources, 'lib/xxhash/xxhash.c', 'lib/xxhash/xxhash.h',
      'lib/xxhash/xxh_x86dispatch.c', 'lib/xxhash/xxh_x86dispatch.h']) {
      if (!existsSync(join(root, filename))) {
        throw new Error(`xxHash integration requires ${filename}. Check lib/xxhash.`);
      }
    }
  }

  if (useMimalloc && !inspectionOnly) {
    for (const filename of [mimallocSource, mimallocHeader, mimallocBootstrap, mimallocRealloc]) {
      if (!existsSync(filename)) {
        throw new Error(`Mimalloc integration requires ${filename}. ` +
          'Check lib/mimalloc and the build/mimalloc_*.c integration files, or pass --allocator system.');
      }
    }
  }

  if (jit === 'on' && !inspectionOnly) {
    for (const filename of [sljitSource, sljitHeader, nativeSource, nativeHeader]) {
      if (!existsSync(filename)) {
        throw new Error(`Native JIT requires ${filename}. Check lib/sljit and the JIT installation.`);
      }
    }
  }

  const windows = process.platform === 'win32';
  const linux = process.platform === 'linux';
  const determinismFlags = windows ? [] : ['-ffp-contract=off', '-fno-fast-math'];
  const baseBuildDir = 'build-ts';

  const builder = new ProjectBuilder({
    rootDir: root,
    // Separate allocator/JIT combinations for reproducible benchmarks.
    buildDir: `${useMimalloc ? `${baseBuildDir}-mimalloc` : baseBuildDir}${jit === 'on' ? '-jit' : ''}`,
    toolchain: 'auto',
    // Automatic PGO defaults to release; normal builds retain the debug default.
    profile: automaticPgo ? 'release' : 'debug',
    includeDirs: ['include'],
    // TINYPY_EXTRA_CFLAGS (space separated) is for local profiling builds, e.g. -fno-omit-frame-pointer.
    cFlags: [...determinismFlags, ...(process.env.TINYPY_EXTRA_CFLAGS ?? '').split(' ').filter(Boolean)],
    threads: true,
    defines: {
      PK_ENABLE_OS: 1,
      PK_ENABLE_THREADS: 1,
      PK_ENABLE_DLL: 1,
      PK_ENABLE_DETERMINISM: 1,
      PK_ENABLE_WATCHDOG: 0,
      PK_ENABLE_CUSTOM_SNAME: 0,
      ...(windows ? { _CRT_SECURE_NO_WARNINGS: 1 } : {}),
    },
    libraries: windows ? ['ws2_32'] : linux ? ['dl', 'm'] : ['m'],
    linkFlags: windows ? ['-static'] : [],
  });

  builder.addStaticLibrary('xxhash', {
    sources: xxhashSources,
    // SIMD variants opt in locally; the baseline is scalar.
    defines: { XXH_VECTOR: 0 },
    includeDirs: ['lib/xxhash', 'lib/xxhash/lib'],
    pic: true,
  });

  if (jit === 'on') {
    // SLJIT is a library. Only compile its translation unit, never all its sources.
    builder.addStaticLibrary('sljit', {
      sources: ['lib/sljit/sljit_src/sljitLir.c'],
      includeDirs: ['lib/sljit/sljit_src', 'include/tinypy/jit'],
      defines: { SLJIT_HAVE_CONFIG_PRE: 1 },
      pic: true,
    });
  }

  if (useMimalloc) {
    // Official single-source mimalloc build plus our noinline realloc boundary.
    // Keep the boundary here so it does not inherit interpreterCodegenFlags.
    builder.addStaticLibrary('mimalloc', {
      sources: ['lib/mimalloc/src/static.c', 'build/mimalloc_realloc.c'],
      includeDirs: ['lib/mimalloc/include'],
      defines: { MI_STATIC_LIB: 1 },
      // Mimalloc's native Windows dependencies; the builder propagates these
      // through static-library dependencies to the executable's final link.
      libraries: windows ? ['psapi', 'shell32', 'user32', 'advapi32', 'bcrypt'] : [],
      pic: true,
    });
  }

  /*
   * GCC's generic x86 tuning expands many fixed-size py_TValue (24-byte) copies
   * as `rep movs`, whose startup cost dominated object construction and the
   * RegVM helpers. Inline unrolled moves are measured 7-17% faster on call- and
   * object-heavy benchmarks. Scoped to the interpreter library: mimalloc keeps
   * libc memcpy/memset for its large copies (a global flag slowed big dicts).
   * TINYPY_LIB_CFLAGS adds further flags to this library only (experiments).
   */
  const interpreterCodegenFlags = (() => {
    // Match the builder's resolved compiler, including auto mode and an explicit
    // toolchain directory. Looking only at the spelling of --compiler silently
    // dropped this optimization from otherwise identical GCC builds.
    if (inspectionOnly) return [];
    const compiler = detectToolchain(options.toolchain ?? 'auto', {
      toolchainDir: options.toolchainDir,
    });
    const gccX86 = (compiler.name === 'mingw' || compiler.name === 'gcc') &&
      (compiler.hostArch === 'x64' || compiler.hostArch === 'x86');
    return gccX86 ? ['-mstringop-strategy=unrolled_loop'] : [];
  })();

  const interpreterSources = sourceTree('src', {
    extensions: ['.c'],
    exclude: [
      '**/sljit/**', '**/jit/**', '**/jit_backend*.c',
      '**/sljit_*.c', '**/jit_codegen*.c', '**/regjit_backend*.c',
    ],
  });

  builder.addStaticLibrary('tinypy', {
    sources: [
      interpreterSources,
      ...(jit === 'on' ? [
        'src/jit/ir.c',
        'src/jit/reg_frontend.c',
        'src/jit/optimizer.c',
        'src/jit/backend.c',
        'src/jit/lir.c',
        'src/jit/regalloc.c',
        'src/jit/escape.c',
        'src/jit/native.c',
        'src/jit/scalar.c',
      ] : []),
      ...(useMimalloc ? ['build/mimalloc_bootstrap.c'] : []),
    ],
    includeDirs: [
      'include',
      'lib/xxhash',
      ...(useMimalloc ? ['lib/mimalloc/include'] : []),
      ...(jit === 'on' ? ['lib/sljit/sljit_src'] : []),
    ],
    cFlags: [...interpreterCodegenFlags, ...(process.env.TINYPY_LIB_CFLAGS ?? '').split(' ').filter(Boolean)],
    defines: {
      PK_ENABLE_JIT: jit === 'on' ? 1 : 0,
    },
    dependencies: ['xxhash', ...(useMimalloc ? ['mimalloc'] : []), ...(jit === 'on' ? ['sljit'] : [])],
    pic: true,
  });

  builder.addExecutable('tinypy-cli', {
    sources: ['examples/main.c'],
    includeDirs: ['include'],
    // LLVM-MinGW otherwise reserves only 1 MiB: nested JIT/helper frames can
    // exhaust it before Python's default recursion limit raises RecursionError.
    // Reserve address space (not committed RAM), for both Windows x64 and ARM64.
    linkFlags: windows ? ['-Wl,--stack,8388608'] : [],
    // Redirect only main.c's initialization call to the Mimalloc bootstrap.
    // The VM/library itself still exports and calls the real py_initialize().
    defines: useMimalloc ? { py_initialize: 'tinypy_initialize_mimalloc' } : {},
    dependencies: ['tinypy'],
    outputName: 'tinypy',
  });

  if (mirTest) {
    builder.addExecutable('tinypy-mir-test', {
      sources: ['tests/reg_frontend_test.c'],
      includeDirs: ['include'],
      defines: { PK_ENABLE_JIT: jit === 'on' ? 1 : 0 },
      dependencies: ['tinypy'],
      outputName: 'tinypy-mir-test',
    });
  }

  if (hashTest) {
    builder.addExecutable('tinypy-hash-test', {
      sources: ['tests/hash_test.c'],
      includeDirs: ['include', 'lib/xxhash'],
      dependencies: ['tinypy'],
      outputName: 'tinypy-hash-test',
    });
  }

  // Keep the original training corpus shallow: nested Python fixtures may be
  // support modules rather than executable workloads. Clank validates and runs
  // these inputs, manages profiles, and performs both compilation phases.
  if (automaticPgo && !inspectionOnly) {
    const workloads = ['tests', 'tests/jit', 'benchmarks'].flatMap(directory =>
      readdirSync(join(root, directory))
        .filter(filename => filename.endsWith('.py'))
        .map(filename => `${directory}/${filename}`),
    );
    // Function-level hot paths: calls, methods, attributes and globals.
    workloads.push('tools/pgo_workload.py');
    builder.setPGOTraining(workloads, {
      target: 'tinypy-cli',
      cwd: '.',
      extensions: ['.py'],
      // Preserve the project-relative script arguments used by the old trainer.
      args: file => [relative(root, file).split(sep).join('/')],
      timeoutMs: 300_000,
    });
  }

  const tinypyHelp =
    'TinyPy options:\n' +
    '  --allocator MODE         mimalloc | system (default: mimalloc)\n' +
    '  --jit MODE               on | off (default: off)\n' +
    '  --mir-test               build the standalone RegVM -> MIR C test\n' +
    '  --hash-test              build the xxHash runtime dispatch C test\n' +
    '  --pgo-train              compatibility alias for --pgo auto\n' +
    '  Automatic PGO defaults to release and trains the TinyPy CLI.\n';

  await runBuildCli(builder, hashTest ? 'tinypy-hash-test' : mirTest ? 'tinypy-mir-test' : 'tinypy-cli', cliArgs, tinypyHelp);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
