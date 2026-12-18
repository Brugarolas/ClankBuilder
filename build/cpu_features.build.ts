/** Bootstrap cpu_features with Clank itself; CPU injection MUST stay disabled. */
import { copyFile, mkdir, chmod } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ProjectBuilder, { type BuildOverrides } from './main-builder.ts';
import { cpuFeaturesLibraryName } from './src/cpu-features.ts';

export const CPU_FEATURES_TARGETS = [
  { triple: 'x86_64-linux-gnu.2.17', platform: 'linux', architecture: 'x64' },
  { triple: 'aarch64-linux-gnu.2.17', platform: 'linux', architecture: 'arm64' },
  { triple: 'x86_64-windows-gnu', platform: 'win32', architecture: 'x64' },
  { triple: 'aarch64-windows-gnu', platform: 'win32', architecture: 'arm64' },
  { triple: 'x86_64-macos', platform: 'darwin', architecture: 'x64' },
  { triple: 'aarch64-macos', platform: 'darwin', architecture: 'arm64' },
  { triple: 'x86_64-linux-musl', platform: 'linux', architecture: 'x64', musl: true },
  { triple: 'aarch64-linux-musl', platform: 'linux', architecture: 'arm64', musl: true },
] as const;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function sources(platform: string, architecture: string): string[] {
  const base = 'modules/cpu_features/src/';
  const impl = architecture === 'x64' ? 'x86' : 'aarch64';
  const os = platform === 'darwin' ? (impl === 'x86' ? 'macos' : 'macos_or_iphone') :
    platform === 'win32' ? 'windows' : 'linux_or_android';
  return [
    'filesystem.c', 'stack_line_reader.c', 'string_view.c', 'hwcaps.c',
    `impl_${impl}_${os}.c`,
    ...(platform === 'linux' ? ['hwcaps_linux_or_android.c', ...(impl === 'aarch64' ? ['impl_aarch64_cpuid.c'] : [])] : []),
  ].map(file => base + file);
}
function defines(platform: string) {
  return { STACK_LINE_READER_BUFFER_SIZE: 1024, ...(platform === 'darwin' ? { HAVE_SYSCTLBYNAME: 1 } : {}),
    ...(platform === 'linux' ? { HAVE_STRONG_GETAUXVAL: 1 } : {}) };
}

export async function buildCpuFeatures(options: {
  native?: boolean; outputDirectory?: string; build?: BuildOverrides;
} = {}): Promise<void> {
  const builder = new ProjectBuilder({ rootDir: root, buildDir: 'build-cpu-features',
    toolchain: options.native ? 'auto' : 'zig', profile: 'release', cpuFeatures: false,
    includeDirs: ['modules/cpu_features/include'],
  });
  builder.addStaticLibrary('cpu_features_core', { sources: sources(process.platform, process.arch),
    defines: defines(process.platform), pic: true });
  const bridge = ['modules/cpu_features/clank_bridge.c'];
  builder.addSharedLibrary('cpu_features', { sources: bridge, dependencies: ['cpu_features_core'] });
  builder.addExecutable('cpu_features_probe', { sources: bridge, dependencies: ['cpu_features_core'],
    defines: { CLANK_CPU_FEATURES_CLI: 1 } });
  if (!options.native) for (const target of CPU_FEATURES_TARGETS) {
    builder.addCrossTarget(target.triple, { targets: { cpu_features_core: {
      sources: sources(target.platform, target.architecture), defines: defines(target.platform),
    } } });
  }
  const result = await builder.build({ ...options.build, cpuFeatures: false });
  if (options.build?.dryRun) return;
  const output = resolve(options.outputDirectory ?? join(root, 'native'));
  for (const target of options.native
    ? [{ platform: process.platform, architecture: process.arch, result }]
    : CPU_FEATURES_TARGETS.map(target => ({ ...target, result: result.crossTargets![target.triple] }))) {
    const directory = join(output, `${target.platform}${'musl' in target && target.musl ? '-musl' : ''}-${target.architecture}`);
    await mkdir(directory, { recursive: true });
    await copyFile(target.result.outputs.cpu_features, join(directory, cpuFeaturesLibraryName(target.platform)));
    const probe = join(directory, `cpu_features_probe${target.platform === 'win32' ? '.exe' : ''}`);
    await copyFile(target.result.outputs.cpu_features_probe, probe);
    await chmod(probe, 0o755);
  }
  console.log(`CPU feature libraries ready in ${output}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--native' && arg !== '--dry-run')) throw new Error('Usage: cpu_features.build.ts [--native] [--dry-run]');
  await buildCpuFeatures({ native: args.includes('--native'), build: { dryRun: args.includes('--dry-run') } });
}
