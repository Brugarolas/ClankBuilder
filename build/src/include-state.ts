import { readdir, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { stableHash } from '../extended.ts';
import { FileSlots } from './depfile.ts';

export interface DirectoryDigest {
  signature: string;
  entries: { name: string; kind: 'directory' | 'symlink' | 'file' }[];
}

/** Detect additions/removals that can change include resolution or __has_include. */
export class IncludeState {
  private readonly trees = new Map<string, Promise<string>>();
  private readonly slots = new FileSlots();
  private readonly excluded: ReadonlySet<string>;
  private readonly persisted: Record<string, DirectoryDigest>;
  private readonly trustMetadata: boolean;
  private readonly ignoredPrefixes: ReadonlyMap<string, readonly string[]>;
  changed = false;
  constructor(excluded: ReadonlySet<string>, persisted: Record<string, DirectoryDigest> = {}, trustMetadata = true,
    ignoredPrefixes: ReadonlyMap<string, readonly string[]> = new Map()) {
    this.excluded = excluded; this.persisted = persisted; this.trustMetadata = trustMetadata;
    this.ignoredPrefixes = ignoredPrefixes;
  }
  private async tree(directory: string, ancestors: ReadonlySet<string>): Promise<string> {
    if (this.excluded.has(directory)) return '';
    const key = `${directory}\0${[...ancestors].sort().join(',')}`;
    let pending = this.trees.get(key);
    if (pending) return pending;
    let info;
    try { info = await this.slots.run(() => stat(directory, { bigint: true })); } catch { return 'missing'; }
    if (!info.isDirectory()) return 'file';
    const identity = `${info.dev}:${info.ino}`;
    if (ancestors.has(identity)) return 'cycle';
    pending = this.trees.get(key);
    if (pending) return pending;
    const visited = new Set([...ancestors, identity]);
    pending = (async () => {
      const signature = [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join(':');
      let entries = this.persisted[directory]?.signature === signature && this.trustMetadata ? this.persisted[directory].entries : undefined;
      if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry.name !== 'string' || !entry.name ||
        entry.name.includes('/') || entry.name.includes('\\') || entry.name === '..' || entry.name === '.' ||
        !['directory', 'symlink', 'file'].includes(entry.kind))) {
        const found = await this.slots.run(() => readdir(directory, { withFileTypes: true }));
        entries = found.map(entry => ({ name: entry.name, kind: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'file' }));
        entries.sort((a, b) => a.name.localeCompare(b.name));
        this.persisted[directory] = { signature, entries };
        this.changed = true;
      }
      const visible = entries.filter(entry => !this.excluded.has(join(directory, entry.name)) &&
        !this.ignoredPrefixes.get(directory)?.some(prefix => entry.name.startsWith(prefix)) &&
        !['.git', '.hg', '.svn', 'node_modules', '.clank-cache', '.clank-lock'].includes(entry.name));
      const items = await Promise.all(visible.map(async entry => {
        const path = join(directory, entry.name);
        if (entry.kind === 'directory') return [entry.name, await this.tree(path, visited)];
        if (entry.kind === 'symlink') {
          let target = 'missing';
          try { target = await this.slots.run(() => realpath(path)); } catch { /* Broken symlink. */ }
          return [entry.name, target, target === 'missing' ? '' : await this.tree(target, visited)];
        }
        return [entry.name];
      }));
      return stableHash(JSON.stringify(items));
    })();
    this.trees.set(key, pending);
    return pending;
  }
  async fingerprint(paths: readonly string[]): Promise<string> {
    const roots = [...new Set(paths.map(path => resolve(path)))].sort();
    const items = await Promise.all(roots.map(async path => [path, await this.tree(path, new Set())]));
    return stableHash(JSON.stringify(items));
  }
}

/** GCC/Clang -v prints the effective roots, including SDK and environment paths. */
export function parseIncludeSearch(stderr: string): string[] {
  const paths: string[] = [];
  let reading = false;
  for (const line of stderr.split(/\r?\n/)) {
    if (/^#include .*search starts here:/.test(line)) { reading = true; continue; }
    if (/^End of search list\./.test(line)) { reading = false; continue; }
    if (reading && /^\s/.test(line)) paths.push(line.trim().replace(/ \(framework directory\)$/, ''));
  }
  return paths;
}
