import { copyFile, mkdir, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Architecture } from '../arch.ts';
import { verifyBinary } from './binary.ts';
import { runProcess } from './process.ts';

export interface WindowsRuntimeOptions {
  readonly toolchainDir: string;
  readonly architecture: Architecture;
  readonly searchDirs?: readonly string[];
  readonly systemDir?: string;
  /** Override import discovery for a different compiler's inspection tool. */
  readonly readImports?: (file: string) => Promise<readonly string[]>;
}

async function fileExists(file: string): Promise<boolean> {
  try { return (await stat(file)).isFile(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

export function parseWindowsImports(output: string): readonly string[] {
  return [...output.matchAll(/^\s*(?:Name:|DLL Name:)\s+([^\r\n]+?\.dll)\s*$/gim)].map(match => match[1]);
}

/** Copy the recursive non-system DLL closure, checking every copied binary's architecture. */
export async function bundleWindowsRuntime(executable: string, options: WindowsRuntimeOptions): Promise<readonly string[]> {
  const { toolchainDir, architecture } = options;
  const machine = ({ x64: 'x86_64', arm64: 'aarch64', x86: 'i686', arm: 'armv7' } as Partial<Record<Architecture, string>>)[architecture];
  if (!machine) throw new Error(`Unsupported Windows runtime architecture: ${architecture}`);
  const tripleDir = join(dirname(toolchainDir), `${machine}-w64-mingw32`);
  const search = [toolchainDir, join(tripleDir, 'bin'), ...(options.searchDirs ?? [])];
  const systemRoot = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'systemroot')?.[1];
  const system = options.systemDir ?? (systemRoot && join(systemRoot, 'System32'));
  const llvm = join(toolchainDir, 'llvm-readobj.exe');
  const command = await fileExists(llvm) ? [llvm, '--coff-imports'] : [join(toolchainDir, 'objdump.exe'), '-p'];
  const readImports = options.readImports ?? (async (file: string) => parseWindowsImports(
    (await runProcess([...command, file], { cwd: dirname(file) })).stdout));
  const pending = [executable], visited = new Set([executable.split(/[/\\]/).at(-1)!.toLowerCase()]);
  const bundled: string[] = [];
  while (pending.length) {
    for (const name of await readImports(pending.pop()!)) {
      if (!/^[^/\\:]+\.dll$/i.test(name)) throw new Error(`Invalid runtime DLL import: ${name}`);
      const key = name.toLowerCase();
      if (visited.has(key)) continue;
      visited.add(key);
      let dependency: string | undefined;
      for (const directory of search) if (await fileExists(join(directory, name))) { dependency = join(directory, name); break; }
      if (!dependency) {
        if (/^(api-ms-win-|ext-ms-win-)/i.test(name) || (system && await fileExists(join(system, name)))) continue;
        throw new Error(`Missing runtime dependency: ${name}`);
      }
      await verifyBinary(dependency, 'win32', architecture);
      const installed = join(dirname(executable), name);
      await copyFile(dependency, installed);
      bundled.push(installed);
      pending.push(installed);
    }
  }
  const notices = join(dirname(executable), 'licenses', 'toolchain');
  for (const [directory, pattern] of [[dirname(toolchainDir), /^(LICENSE|COPYING)/i],
    [join(tripleDir, 'share', 'mingw32'), /^COPYING/i]] as const) {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []; throw error;
    });
    for (const entry of entries) if (entry.isFile() && pattern.test(entry.name)) {
      await mkdir(notices, { recursive: true });
      await copyFile(join(directory, entry.name), join(notices, entry.name));
    }
  }
  return bundled;
}
