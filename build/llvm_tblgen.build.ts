/** LLVM 19.1.7 Support/TableGen bootstrap, using Clank rather than CMake. */
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ProjectBuilder, { buildPath, type ProjectSettings, type TaskContext } from './main-builder.ts';
import { CompilerChecks, renderConfigureHeader, type ConfigurationValues } from './src/configure.ts';

export const LLVM_TABLEGEN_VERSION = '19.1.7';
const script = fileURLToPath(import.meta.url);
const templates = ['config.h.cmake', 'llvm-config.h.cmake', 'abi-breaking.h.cmake'];

async function writeChanged(path: string, text: string): Promise<void> {
  try { if (await readFile(path, 'utf8') === text) return; } catch { /* New generated file. */ }
  await mkdir(dirname(path), { recursive: true }); await writeFile(path, text);
}
async function flatSources(root: string, folder: string): Promise<string[]> {
  return (await readdir(join(root, folder))).filter(file => /\.(cpp|c)$/.test(file)).sort().map(file => `${folder}/${file}`);
}

async function configureLLVM(context: TaskContext): Promise<ConfigurationValues> {
  const checks = new CompilerChecks(context, { language: 'cxx' });
  const values: Record<string, string | number | boolean | undefined> = {
    LLVM_VERSION_MAJOR: 19, LLVM_VERSION_MINOR: 1, LLVM_VERSION_PATCH: 7,
    PACKAGE_VERSION: LLVM_TABLEGEN_VERSION, PACKAGE_NAME: 'LLVM', PACKAGE_STRING: `LLVM ${LLVM_TABLEGEN_VERSION}`,
    PACKAGE_BUGREPORT: 'https://github.com/llvm/llvm-project/issues/',
    BUG_REPORT_URL: 'https://github.com/llvm/llvm-project/issues/',
    LLVM_ENABLE_THREADS: true, LLVM_HAS_ATOMICS: true, LLVM_ENABLE_ABI_BREAKING_CHECKS: false,
    LLVM_ON_UNIX: (context.compiler.targetPlatform ?? process.platform) !== 'win32',
    LLVM_ENABLE_ZLIB: false, LLVM_ENABLE_ZSTD: false, LLVM_ENABLE_LIBXML2: false,
    LLVM_WITH_Z3: false, LLVM_ENABLE_CURL: false, LLVM_ENABLE_HTTPLIB: false,
    LLVM_VERSION_PRINTER_SHOW_HOST_TARGET_INFO: false, LLVM_VERSION_PRINTER_SHOW_BUILD_CONFIG: false,
    LLVM_ENABLE_DUMP: true, ENABLE_BACKTRACES: false, ENABLE_CRASH_OVERRIDES: false,
    LLVM_ENABLE_CRASH_DUMPS: false, LLVM_SUPPORT_XCODE_SIGNPOSTS: false,
    LLVM_PLUGIN_EXT: process.platform === 'win32' ? '.dll' : process.platform === 'darwin' ? '.dylib' : '.so',
    LTDL_SHLIB_EXT: process.platform === 'win32' ? '.dll' : process.platform === 'darwin' ? '.dylib' : '.so',
  };
  try {
    console.log('[LLVM] Checking native compiler/platform capabilities');
    for (const header of ['errno.h', 'fcntl.h', 'fenv.h', 'dlfcn.h', 'link.h', 'mach/mach.h', 'malloc/malloc.h',
      'pthread.h', 'signal.h', 'sys/ioctl.h', 'sys/mman.h', 'sys/param.h', 'sys/resource.h', 'sys/stat.h',
      'sys/time.h', 'sys/types.h', 'termios.h', 'unistd.h', 'sysexits.h']) {
      values[`HAVE_${header.toUpperCase().replace(/[/\.]/g, '_')}`] = await checks.hasHeader(header);
    }
    const functions: [string, string, string[]][] = [
      ['HAVE_DLOPEN', 'dlopen', ['dlfcn.h']], ['HAVE_DLADDR', 'dladdr', ['dlfcn.h']],
      ['HAVE_FUTIMENS', 'futimens', ['sys/stat.h']], ['HAVE_FUTIMES', 'futimes', ['sys/time.h']],
      ['HAVE_GETPAGESIZE', 'getpagesize', ['unistd.h']], ['HAVE_GETRLIMIT', 'getrlimit', ['sys/resource.h']],
      ['HAVE_GETRUSAGE', 'getrusage', ['sys/resource.h']], ['HAVE_ISATTY', 'isatty', ['unistd.h']],
      ['HAVE_PREAD', 'pread', ['unistd.h']], ['HAVE_SETENV', 'setenv', ['stdlib.h']],
      ['HAVE_SETRLIMIT', 'setrlimit', ['sys/resource.h']], ['HAVE_SIGALTSTACK', 'sigaltstack', ['signal.h']],
      ['HAVE_STRERROR_R', 'strerror_r', ['string.h']], ['HAVE_SYSCONF', 'sysconf', ['unistd.h']],
      ['HAVE_POSIX_SPAWN', 'posix_spawn', ['spawn.h']], ['HAVE_PTHREAD_GETNAME_NP', 'pthread_getname_np', ['pthread.h']],
      ['HAVE_PTHREAD_SETNAME_NP', 'pthread_setname_np', ['pthread.h']],
      ['HAVE_PTHREAD_MUTEX_LOCK', 'pthread_mutex_lock', ['pthread.h']],
      ['HAVE_PTHREAD_RWLOCK_INIT', 'pthread_rwlock_init', ['pthread.h']],
      ['HAVE_DECL_ARC4RANDOM', 'arc4random', ['stdlib.h']],
    ];
    for (const [macro, name, headers] of functions) values[macro] = await checks.hasFunction(name, { headers });
    values.HAVE_LIBPTHREAD = values.HAVE_PTHREAD_MUTEX_LOCK;
    values.HAVE_DECL_FE_ALL_EXCEPT = await checks.compiles('#include <fenv.h>\nint x=FE_ALL_EXCEPT;');
    values.HAVE_DECL_FE_INEXACT = await checks.compiles('#include <fenv.h>\nint x=FE_INEXACT;');
    values.HAVE_STRUCT_STAT_ST_MTIMESPEC_TV_NSEC = await checks.compiles('#include <sys/stat.h>\nlong f(struct stat *s){return s->st_mtimespec.tv_nsec;}');
    values.HAVE_STRUCT_STAT_ST_MTIM_TV_NSEC = await checks.compiles('#include <sys/stat.h>\nlong f(struct stat *s){return s->st_mtim.tv_nsec;}');
    values.SIZEOF_VOID_P = await checks.sizeofType('void *');
    values.LLVM_HAS_ATOMICS = await checks.links('#include <atomic>\nint main() { std::atomic<int> value(0); return ++value; }');
    const triple = context.compiler.targetTriple ?? (await context.capture([context.compiler.cCompiler, '-dumpmachine'])).stdout.trim();
    values.LLVM_HOST_TRIPLE = triple; values.LLVM_DEFAULT_TARGET_TRIPLE = triple;
    console.log(`[LLVM] Configuration: ${checks.statistics.executed} probes, ${checks.statistics.cached} cached`);
    return values;
  } finally { await checks.finish(); }
}

export async function createLLVMTablegenProject(source: string, settings: ProjectSettings = {}): Promise<ProjectBuilder> {
  const root = resolve(source);
  let version = '';
  try { version = await readFile(join(root, '../cmake/Modules/LLVMVersion.cmake'), 'utf8'); } catch { /* Standalone release archive. */ }
  if (version ? !/set\(LLVM_VERSION_MAJOR 19\)/.test(version) || !/set\(LLVM_VERSION_PATCH 7\)/.test(version)
    : basename(root) !== `llvm-${LLVM_TABLEGEN_VERSION}.src`) {
    throw new Error(`This project is pinned to LLVM ${LLVM_TABLEGEN_VERSION}; provide its llvm source directory.`);
  }
  const builder = new ProjectBuilder({ rootDir: root, buildDir: 'build-clank-tblgen', profile: 'release', cpuFeatures: false,
    includeDirs: [buildPath('configuration'), 'include', 'utils/TableGen'],
    cxxFlags: ['-std=c++17', '-fno-exceptions', '-fno-rtti', '-Wno-unused-parameter', '-Wno-sign-compare'],
    defines: { _GNU_SOURCE: 1, BLAKE3_NO_AVX512: 1, BLAKE3_NO_AVX2: 1, BLAKE3_NO_SSE41: 1, BLAKE3_NO_SSE2: 1, BLAKE3_USE_NEON: 0 },
    threads: true, libraries: process.platform === 'win32' ? ['psapi', 'shell32', 'ole32', 'uuid', 'advapi32', 'ws2_32', 'ntdll'] : ['m', 'dl'],
    ...settings });
  builder.addTask({ name: 'llvm-configure', usesToolchain: true,
    inputs: templates.map(file => `include/llvm/Config/${file}`), tools: [script],
    outputs: templates.map(file => buildPath(`configuration/llvm/Config/${file.replace('.cmake', '')}`)),
    async action(context) {
      const values = await configureLLVM(context);
      for (const file of templates) {
        const template = await readFile(join(root, 'include/llvm/Config', file), 'utf8');
        await writeChanged(context.resolve(buildPath(`configuration/llvm/Config/${file.replace('.cmake', '')}`)), renderConfigureHeader(values, template));
      }
    } });
  const configured = ['llvm-configure'];
  builder.addStaticLibrary('LLVMDemangle', { sources: await flatSources(root, 'lib/Demangle'), tasks: configured });
  builder.addStaticLibrary('LLVMSupport', { sources: [...await flatSources(root, 'lib/Support'),
    'lib/Support/BLAKE3/blake3.c', 'lib/Support/BLAKE3/blake3_dispatch.c', 'lib/Support/BLAKE3/blake3_portable.c'],
    dependencies: ['LLVMDemangle'], tasks: configured });
  builder.addStaticLibrary('LLVMTableGen', { sources: await flatSources(root, 'lib/TableGen'), dependencies: ['LLVMSupport'], tasks: configured });
  builder.addStaticLibrary('LLVMTableGenBasic', { sources: await flatSources(root, 'utils/TableGen/Basic'), dependencies: ['LLVMTableGen'], tasks: configured });
  const minimal = ['TableGen.cpp', 'ARMTargetDefEmitter.cpp', 'Attributes.cpp', 'DirectiveEmitter.cpp', 'IntrinsicEmitter.cpp', 'RISCVTargetDefEmitter.cpp', 'VTEmitter.cpp'];
  builder.addHostExecutable('llvm-min-tblgen', { sources: minimal.map(file => `utils/TableGen/${file}`), dependencies: ['LLVMTableGenBasic'], tasks: configured });
  const table = (name: string, input: string, output: string, flag: string) => {
    builder.addGenerator({ name, tool: { target: 'llvm-min-tblgen' }, inputs: [input], outputs: [buildPath(`include/${output}`)],
      depfile: buildPath(`include/${output}.d`),
      args: context => ['-I', join(root, 'include'), flag, context.inputs[0], '-o', context.outputs[0], '-d', context.resolve(buildPath(`include/${output}.d`))] });
  };
  table('llvm-vt', 'include/llvm/CodeGen/ValueTypes.td', 'llvm/CodeGen/GenVT.inc', '-gen-vt');
  table('llvm-intrinsics', 'include/llvm/IR/Intrinsics.td', 'llvm/IR/IntrinsicEnums.inc', '-gen-intrinsic-enums');
  table('llvm-attributes', 'include/llvm/IR/Attributes.td', 'llvm/IR/Attributes.inc', '-gen-attrs');
  const generated = [...configured, 'llvm-vt', 'llvm-intrinsics', 'llvm-attributes'];
  builder.addStaticLibrary('LLVMCodeGenTypes', { sources: await flatSources(root, 'lib/CodeGenTypes'), dependencies: ['LLVMSupport'], tasks: generated, includeDirs: [buildPath('include')] });
  const common = [...await flatSources(root, 'utils/TableGen/Common'), ...await flatSources(root, 'utils/TableGen/Common/GlobalISel')];
  builder.addStaticLibrary('LLVMTableGenCommon', { sources: common, dependencies: ['LLVMTableGenBasic', 'LLVMCodeGenTypes'], tasks: generated, includeDirs: [buildPath('include')] });
  builder.addHostExecutable('llvm-tblgen', { sources: await flatSources(root, 'utils/TableGen'),
    dependencies: ['LLVMTableGenCommon'], tasks: generated, includeDirs: [buildPath('include')] });
  builder.addGenerator({ name: 'llvm-validation-vt', tool: { target: 'llvm-tblgen' }, inputs: ['include/llvm/CodeGen/ValueTypes.td'],
    outputs: [buildPath('include/llvm/CodeGen/GenVT.inc')], depfile: buildPath('include/llvm/CodeGen/GenVT.inc.d'),
    args: context => ['-I', join(root, 'include'), '-gen-vt', context.inputs[0], '-o', context.outputs[0], '-d', context.resolve(buildPath('include/llvm/CodeGen/GenVT.inc.d'))] });
  builder.addTask({ name: 'llvm-validation-source', phase: 'build', tools: [script], outputs: [buildPath('validation.cpp')],
    action: async context => writeChanged(context.resolve(buildPath('validation.cpp')),
      '#include "llvm/CodeGenTypes/MachineValueType.h"\nstatic_assert(llvm::MVT::i32 != llvm::MVT::INVALID_SIMPLE_VALUE_TYPE, "generated table");\nint clank_llvm_tablegen_validation() { return llvm::MVT::i32; }\n') });
  builder.addStaticLibrary('llvm-tablegen-validation', { sources: [buildPath('validation.cpp')], includeDirs: [buildPath('include')],
    tasks: ['llvm-configure', 'llvm-validation-source', 'llvm-validation-vt'] });
  return builder;
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  const { values } = parseArgs({ options: { source: { type: 'string' }, jobs: { type: 'string' },
    'no-adaptive': { type: 'boolean' }, 'warm-check': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, explain: { type: 'boolean' } } });
  const source = values.source ?? process.env.CLANK_LLVM_SOURCE;
  if (!source) throw new Error('Provide --source /path/to/llvm-19.1.7.src or CLANK_LLVM_SOURCE.');
  const builder = await createLLVMTablegenProject(source, { jobs: values.jobs ? Number(values.jobs) : undefined,
    scheduler: values['no-adaptive'] ? { adaptive: false } : undefined });
  const options = { only: ['llvm-tablegen-validation'], dryRun: values['dry-run'], explain: values.explain };
  const first = await builder.build(options);
  console.log(`[LLVM] llvm-tblgen: ${first.hostTools?.['llvm-tblgen']}`);
  if (values['warm-check'] && !values['dry-run']) {
    const warm = await builder.build(options);
    if (warm.compiled || warm.linked || warm.workers?.completedCommands || warm.workers?.failedCommands) throw new Error('LLVM warm build unexpectedly executed work');
    console.log('[LLVM] Warm build verified: zero compilations, links or worker commands.');
  }
}
