/** Stage, validate and archive the exact executable or shared library returned by a build. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { arch, platform, release } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Architecture } from './arch.ts';
import type { BuildResult } from './src/types.ts';
import { verifyBinary } from './src/binary.ts';
import { runProcess } from './src/process.ts';
import { bundleWindowsRuntime, type WindowsRuntimeOptions } from './src/windows-runtime.ts';

export interface BinaryPackageContext {
  /** Staged executable or shared library. */
  readonly binary: string;
  /** Staged Windows import library, when the target produces one. */
  readonly importLibrary?: string;
  /** Alias for binary, retained for executable package callbacks. */
  readonly executable: string;
  readonly directory: string;
  readonly rootDir: string;
  readonly logsDir: string;
  readonly platform: NodeJS.Platform;
  readonly architecture: Architecture;
  /** Windows PATH contains only the staged binary, project root and System32. */
  readonly env: NodeJS.ProcessEnv;
}

export interface BinaryPackageOptions {
  readonly build: BuildResult;
  readonly target: string;
  readonly name: string;
  readonly rootDir?: string;
  readonly outputDir: string;
  readonly logsDir: string;
  /** Default: ZIP for Windows targets, tar.gz elsewhere. */
  readonly format?: 'zip' | 'tar.gz';
  readonly files?: readonly { readonly source: string; readonly destination: string }[];
  readonly requirePgo?: boolean;
  /** Defaults to the build's runtime/compiler directory on Windows. */
  readonly windowsRuntime?: Partial<WindowsRuntimeOptions>;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Runs against the staged binary before creating the archive. Return project-specific metadata. */
  readonly validate?: (context: BinaryPackageContext) => Promise<Readonly<Record<string, unknown>> | void>;
}

export interface PreparedBinaryPackage {
  readonly archive: string;
  readonly checksum: string;
  readonly sha256: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Requires the optimizer's recorded inputs, without guessing build/cache directory layouts. */
export async function verifyPgoProfiles(build: BuildResult): Promise<void> {
  const configuration = build.configuration;
  if (configuration?.pgo !== 'use' || !configuration.profileFiles.length) {
    throw new Error('Packaging requires a profile-use build with recorded PGO profile inputs');
  }
  for (const file of configuration.profileFiles) {
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined; throw error;
    });
    if (!info?.isFile() || !info.size) throw new Error(`Missing or empty PGO profile: ${file}`);
  }
}

/** Uses system tar, with Info-ZIP as the ZIP fallback on hosts with GNU tar. */
export async function archiveBinaryPackage(directory: string, archive: string, format: 'zip' | 'tar.gz'): Promise<void> {
  const argv = format === 'zip' ? ['tar', '--format=zip', '-cf', resolve(archive)] : ['tar', '-czf', resolve(archive)];
  const options = { cwd: dirname(directory), env: { ...process.env, COPYFILE_DISABLE: '1' } };
  try { await runProcess([...argv, '-C', dirname(directory), '--', basename(directory)], options); }
  catch (error) {
    if (format !== 'zip') throw error;
    await rm(archive, { force: true });
    try { await runProcess(['zip', '-q', '-r', resolve(archive), basename(directory)], options); }
    catch (fallback) {
      throw new AggregateError([error, fallback], 'ZIP packaging requires BSD tar or the zip command.\n' +
        [error, fallback].map(cause => cause instanceof Error ? cause.message : String(cause)).join('\n'));
    }
  }
}

/** Prepare a native binary distribution using temporary staging and a validation gate. */
export async function prepareBinaryPackage(options: BinaryPackageOptions): Promise<PreparedBinaryPackage> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.+-]*$/.test(options.name)) throw new Error(`Invalid binary package name: ${options.name}`);
  const build = options.build;
  if (build.dryRun) throw new Error('Cannot package a dry-run build');
  if (build.crossTargets) throw new Error('Select one cross-target result before packaging');
  const original = build.outputs[options.target];
  if (!original) throw new Error(`Missing build output for package target: ${options.target}`);
  const targetPlatform = build.targetPlatform ?? process.platform;
  await verifyBinary(original, targetPlatform, build.arch);
  if (options.requirePgo) await verifyPgoProfiles(build);
  const rootDir = resolve(options.rootDir ?? '.');
  const output = resolve(rootDir, options.outputDir), logsDir = resolve(rootDir, options.logsDir);
  await mkdir(output, { recursive: true });
  await mkdir(logsDir, { recursive: true });
  const stage = await mkdtemp(join(output, '.clank-package-'));
  try {
    const directory = join(stage, options.name);
    await mkdir(directory);
    const executable = join(directory, basename(original));
    await copyFile(original, executable);
    await chmod(executable, 0o755);
    const destinations = new Set([basename(executable).toLowerCase(), 'build-info.json']);
    let importLibrary: string | undefined;
    const originalImportLibrary = build.importLibraries?.[options.target];
    if (originalImportLibrary) {
      importLibrary = join(directory, basename(originalImportLibrary));
      if (destinations.has(basename(importLibrary).toLowerCase())) throw new Error('Duplicate import library package destination');
      destinations.add(basename(importLibrary).toLowerCase());
      await copyFile(originalImportLibrary, importLibrary);
    }
    for (const file of options.files ?? []) {
      const destination = resolve(directory, file.destination), rest = relative(directory, destination);
      const key = rest.toLowerCase();
      if (!rest || rest === '..' || rest.startsWith(`..${sep}`) || isAbsolute(rest) || destinations.has(key)) {
        throw new Error(`Invalid or duplicate package destination: ${file.destination}`);
      }
      destinations.add(key);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(resolve(rootDir, file.source), destination);
    }
    if (targetPlatform === 'win32') {
      const toolchainDir = options.windowsRuntime?.toolchainDir ?? build.runtimeBinDir ?? (build.compiler && dirname(build.compiler.path));
      if (!toolchainDir) throw new Error('Windows packaging requires a toolchain directory to inspect runtime DLLs');
      await bundleWindowsRuntime(executable, { ...options.windowsRuntime, toolchainDir, architecture: build.arch });
    }
    const env = { ...process.env };
    if (targetPlatform === 'win32') {
      for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
      const systemRoot = Object.entries(env).find(([key]) => key.toLowerCase() === 'systemroot')?.[1];
      env.PATH = [directory, rootDir, ...(systemRoot ? [join(systemRoot, 'System32')] : [])].join(delimiter);
    }
    const validation = await options.validate?.({ binary: executable, importLibrary, executable, directory, rootDir, logsDir,
      platform: targetPlatform, architecture: build.arch, env });
    const metadata = { ...options.metadata, ...validation,
      platform: ({ win32: 'windows', darwin: 'macos' } as Partial<Record<NodeJS.Platform, string>>)[targetPlatform] ?? targetPlatform,
      architecture: build.arch === 'x64' ? 'x86_64' : build.arch,
      build_host: `${platform()} ${release()} ${arch()}`,
      compiler: build.compiler?.version ?? build.toolchain,
      compiler_identity: build.compiler?.identity,
      runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`,
      profile: build.configuration?.profile, lto: build.configuration?.lto, pgo: build.configuration?.pgo,
      pgo_profiles: build.configuration?.profileFiles,
      binary_sha256: await sha256File(executable) };
    await writeFile(join(directory, 'build-info.json'), JSON.stringify(metadata, null, 2) + '\n');
    const format = options.format ?? (targetPlatform === 'win32' ? 'zip' : 'tar.gz');
    const archive = join(output, `${options.name}.${format}`), checksum = `${archive}.sha256`;
    const stagedArchive = join(stage, basename(archive)), stagedChecksum = `${stagedArchive}.sha256`;
    await archiveBinaryPackage(directory, stagedArchive, format);
    const sha256 = await sha256File(stagedArchive);
    await writeFile(stagedChecksum, `${sha256}  ${basename(archive)}\n`);
    await rename(stagedArchive, archive);
    await rename(stagedChecksum, checksum);
    console.log(`Packaged ${archive}`);
    return { archive, checksum, sha256, metadata };
  } finally { await rm(stage, { recursive: true, force: true }); }
}
