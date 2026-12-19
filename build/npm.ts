/** Package user-supplied native executables. No compiler or ProjectBuilder required. */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { normalizeArchitecture } from './arch.ts';
import { createNpmRuntime, normalizeNpmOperatingSystem } from './src/npm-runtime.ts';

export interface NpmPackageOptions {
  name: string;
  version: string;
  /** Defaults to the entry script (process.argv[1]). npm/ must be its sibling. */
  scriptUrl?: string | URL;
  /** Global command; defaults to the unscoped package name. */
  command?: string;
  /** Filename without the Windows .exe suffix; defaults to command. */
  binary?: string;
  /** Relative to the script directory; defaults to dist-npm/. */
  outputDir?: string;
  description?: string;
  license?: string;
  author?: string | { name: string; email?: string; url?: string };
  homepage?: string;
  repository?: string | { type: string; url: string; directory?: string };
  keywords?: readonly string[];
  /** Relative to the script directory. README.md and LICENSE are included if present. */
  readme?: string;
  licenseFile?: string;
}

export interface NpmPublishOptions {
  dryRun?: boolean;
  access?: 'public' | 'restricted';
  tag?: string;
  registry?: string;
  otp?: string;
  provenance?: boolean;
}

export interface PreparedNpmPackage {
  name: string;
  version: string;
  command: string;
  directory: string;
  scriptDirectory: string;
  platforms: readonly string[];
}

function scriptDirectory(scriptUrl?: string | URL): string {
  const script = scriptUrl ?? process.argv[1];
  if (!script) throw new Error('Cannot locate the publishing script. Pass scriptUrl: import.meta.url.');
  return dirname(script instanceof URL || script.startsWith('file:') ? fileURLToPath(script) : resolve(script));
}

function contains(parent: string, child: string): boolean {
  const rest = relative(parent, child);
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

function validateOptions(options: NpmPackageOptions): { command: string; binary: string } {
  if (options.name.length > 214 || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(options.name)
    || ['node_modules', 'favicon.ico'].includes(options.name)) throw new Error(`Invalid NPM package name: ${options.name}`);
  const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(options.version);
  if (!version || version[4]?.split('.').some(part => /^0\d+$/.test(part))) throw new Error(`Invalid NPM version: ${options.version}`);
  const command = options.command ?? options.name.split('/').at(-1)!;
  const binary = options.binary ?? command;
  for (const [kind, value] of [['command', command], ['binary', binary]]) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value)) throw new Error(`Invalid NPM ${kind}: ${value}`);
  }
  return { command, binary };
}

async function validateTree(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) await validateTree(file);
    else if (!entry.isFile()) throw new Error(`NPM binaries must be regular files, not symlinks or special files: ${file}`);
  }
}

/** Create a reviewable package containing every supplied platform, without publishing. */
export async function prepareNpmPackage(options: NpmPackageOptions): Promise<PreparedNpmPackage> {
  const { command, binary } = validateOptions(options);
  const root = scriptDirectory(options.scriptUrl);
  const input = join(root, 'npm');
  const output = resolve(root, options.outputDir ?? 'dist-npm');
  if (contains(output, root) || contains(output, input) || contains(input, output)) {
    throw new Error('NPM output directory must be separate from the script and npm/ input directories.');
  }
  if ((await lstat(input)).isSymbolicLink()) throw new Error('npm/ must be a regular directory, not a symlink.');
  const platforms: Record<string, { directory: string; binary: string }> = Object.create(null);
  const sources: { source: string; destination: string; binary: string }[] = [];
  for (const entry of (await readdir(input, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    // Allow a .gitkeep or CI manifest alongside the platform directories.
    if (entry.isFile()) continue;
    if (!entry.isDirectory()) throw new Error(`Invalid NPM platform directory: ${entry.name}`);
    const match = /^([^_]+)_(.+)$/.exec(entry.name);
    const os = match && normalizeNpmOperatingSystem(match[1]);
    const cpu = match ? normalizeArchitecture(match[2]) : 'unknown';
    if (!os || cpu === 'unknown') throw new Error(`Invalid NPM platform directory: ${entry.name}. Expected e.g. windows_x86_64, linux_arm64 or macos_arm64.`);
    const key = `${os}_${cpu === 'x64' ? 'x86_64' : cpu}`;
    if (Object.hasOwn(platforms, key)) throw new Error(`Duplicate NPM platform: ${key}`);
    const source = join(input, entry.name);
    const executable = os === 'windows' && !binary.toLowerCase().endsWith('.exe') ? `${binary}.exe` : binary;
    const info = await lstat(join(source, executable)).catch(() => undefined);
    if (!info?.isFile()) throw new Error(`Missing executable: ${join(source, executable)}`);
    await validateTree(source);
    platforms[key] = { directory: `npm/${key}`, binary: executable };
    sources.push({ source, destination: key, binary: executable });
  }
  if (!sources.length) throw new Error(`No platform binaries found in ${input}`);

  const marker = '.clank-npm-package';
  const existing = await lstat(output).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (existing && (!existing.isDirectory() || !existsSync(join(output, marker)))) {
    throw new Error(`Refusing to replace an unmanaged NPM output directory: ${output}`);
  }
  await mkdir(dirname(output), { recursive: true });
  const stage = await mkdtemp(join(dirname(output), '.clank-npm-'));
  try {
    const files = ['npm/', 'bin/', 'install.cjs', 'clank-runtime.cjs', 'clank-npm.json'];
    for (const source of sources) {
      const destination = join(stage, 'npm', source.destination);
      await cp(source.source, destination, { recursive: true });
      await chmod(join(destination, source.binary), 0o755);
    }
    for (const [option, fallback, destination] of [
      [options.readme, 'README.md', 'README.md'], [options.licenseFile, 'LICENSE', 'LICENSE'],
    ]) {
      const source = resolve(root, option ?? fallback!);
      if (option || existsSync(source)) {
        await copyFile(source, join(stage, destination!));
        files.push(destination!);
      }
    }
    const { name, version, description, license, author, homepage, repository, keywords } = options;
    const manifest = { name, version, description, license, author, homepage, repository, keywords,
      engines: { node: '>=18' }, bin: { [command]: 'bin/cli.cjs' },
      scripts: { postinstall: 'node install.cjs' }, files };
    const runtime = `// Generated by Clank Builder; no runtime dependency on Clank or Bun.\nmodule.exports = (${createNpmRuntime.toString()})(require, __dirname, (${normalizeArchitecture.toString()}), (${normalizeNpmOperatingSystem.toString()}));\n`;
    const entry = (module: string, action: string) => `#!/usr/bin/env node\ntry { require(${JSON.stringify(module)}).${action}; } catch (error) { console.error(${JSON.stringify(name + ': ')} + error.message); process.exitCode = 1; }\n`;
    await mkdir(join(stage, 'bin'));
    await Promise.all([
      writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n'),
      writeFile(join(stage, 'clank-npm.json'), JSON.stringify({ name, platforms }, null, 2) + '\n'),
      writeFile(join(stage, 'clank-runtime.cjs'), runtime),
      writeFile(join(stage, 'install.cjs'), entry('./clank-runtime.cjs', 'install()')),
      writeFile(join(stage, 'bin/cli.cjs'), entry('../clank-runtime.cjs', 'run(process.argv.slice(2))'), { mode: 0o755 }),
      writeFile(join(stage, marker), '1\n'),
    ]);
    if (existing) await rm(output, { recursive: true });
    await rename(stage, output);
  } finally { await rm(stage, { recursive: true, force: true }); }
  return { name: options.name, version: options.version, command, directory: output,
    scriptDirectory: root, platforms: Object.keys(platforms) };
}

async function npmCommand(): Promise<string[]> {
  // npm.cmd cannot be spawned without a shell on Windows. Locate npm's actual JS
  // entry point instead; this also works when called through npm run or with Bun.
  const executable = process.env.npm_execpath;
  const candidates = executable && /npm-cli\.(?:c?js)$/.test(executable) ? [executable] : [];
  const locations = [dirname(process.execPath), ...(process.env.PATH ?? '').split(delimiter).filter(Boolean)];
  for (const location of locations) {
    candidates.push(join(location, 'node_modules/npm/bin/npm-cli.js'), join(location, '../lib/node_modules/npm/bin/npm-cli.js'));
  }
  const cli = candidates.find(candidate => existsSync(candidate));
  if (cli) return [process.versions.bun ? 'node' : process.execPath, cli];
  if (process.platform !== 'win32') return ['npm'];
  throw new Error('Cannot locate npm-cli.js. Install Node/npm or run the publishing script with npm run.');
}

/** Prepare all binaries, then invoke ordinary npm publish using npm's credentials/config. */
export async function publishNpmPackage(options: NpmPackageOptions, publish: NpmPublishOptions = {}): Promise<PreparedNpmPackage> {
  const prepared = await prepareNpmPackage(options);
  const argv = [...await npmCommand(), 'publish', prepared.directory];
  for (const [flag, value] of Object.entries({ 'dry-run': publish.dryRun, access: publish.access,
    tag: publish.tag, registry: publish.registry, otp: publish.otp, provenance: publish.provenance })) {
    if (value === undefined || value === false) continue;
    argv.push(`--${flag}`);
    if (typeof value === 'string') argv.push(value);
  }
  await new Promise<void>((yes, no) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: prepared.scriptDirectory, shell: false, stdio: 'inherit' });
    child.once('error', no);
    child.once('close', (code, signal) => code === 0 && !signal ? yes() : no(new Error(`npm publish failed (${signal ?? `exit ${code}`}).`)));
  });
  return prepared;
}
