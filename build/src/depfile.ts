import { readdir, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, join, relative, sep } from 'node:path';
import { stableHash } from '../extended.ts';

/** Parse GCC/Clang -MD/-MMD Makefile prerequisites, including escaped spaces. */
export function parseDepfile(input: string, cwd: string): string[] {
  const flattened = input.replace(/\\\r?\n/g, ' ');
  // The rule separator must be a colon followed by whitespace (not C: on Windows).
  const match = /:\s+/.exec(flattened);
  if (!match || match.index === undefined) throw new Error('Malformed compiler dependency file');
  const payload = flattened.slice(match.index + match[0].length);
  const dependencies: string[] = [];
  let current = '';
  for (let i = 0; i < payload.length; i++) {
    const c = payload[i];
    if (c === '\\' && i + 1 < payload.length && /[\s\\#:]/.test(payload[i + 1])) {
      current += payload[++i];
    } else if (/\s/.test(c)) {
      if (current) { dependencies.push(resolve(cwd, current)); current = ''; }
    } else current += c;
  }
  if (current) dependencies.push(resolve(cwd, current));
  return [...new Set(dependencies)];
}

export function parseMsvcIncludes(output: string): { dependencies: string[]; diagnostic: string } {
  const dependencies: string[] = [];
  const remaining: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*Note: including file:\s*(.+)\s*$/i.exec(line);
    if (match) dependencies.push(resolve(match[1].trim()));
    else if (line) remaining.push(line);
  }
  return { dependencies: [...new Set(dependencies)], diagnostic: remaining.join('\n') };
}

/** Conservative MSVC fallback if localized /showIncludes output cannot be parsed. */
export async function scanHeaders(root: string, includeDirs: readonly string[], buildDir: string): Promise<string[]> {
  const files: string[] = [];
  const visited = new Set<string>();
  const walk = async (dir: string): Promise<void> => {
    if (visited.has(dir)) return;
    visited.add(dir);
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (path === buildDir || path.startsWith(buildDir + sep)) continue;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && /\.(h|hh|hpp|hxx|inc|inl)$/i.test(entry.name)) files.push(path);
    }
  };
  for (const dir of includeDirs) {
    const abs = resolve(root, dir);
    // Do not enumerate system include directories or paths outside the project.
    const rel = relative(root, abs);
    if (!rel.startsWith('..') && !rel.startsWith(sep)) await walk(abs);
  }
  return files.sort();
}

export interface FileDigest { signature: string; digest: string; }
export interface HashStatistics { hashedFiles: number; reusedHashes: number; bytesRead: number; }

/** Limit simultaneous reads/stats even when a large dependency group is checked. */
export class FileSlots {
  private active = 0;
  private head = 0;
  private readonly waiting: (() => void)[] = [];
  async run<T>(action: () => Promise<T>): Promise<T> {
    if (this.active >= 32) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.active++;
    try { return await action(); }
    finally {
      const next = this.waiting[this.head++];
      if (next) next();
      else { this.active--; this.waiting.length = 0; this.head = 0; }
    }
  }
}

export class ContentFingerprints {
  private readonly digests = new Map<string, Promise<string>>();
  private readonly slots = new FileSlots();
  readonly statistics: HashStatistics = { hashedFiles: 0, reusedHashes: 0, bytesRead: 0 };
  readonly changedFiles = new Set<string>();
  changed = false;
  private readonly persisted: Record<string, FileDigest>;
  private readonly trustMetadata: boolean;
  constructor(persisted: Record<string, FileDigest> = {}, trustMetadata = true) {
    this.persisted = persisted; this.trustMetadata = trustMetadata;
  }
  invalidate(path: string): void { this.digests.delete(path); }
  async file(path: string): Promise<string> {
    let promise = this.digests.get(path);
    if (!promise) {
      promise = this.slots.run(async () => {
        const info = await stat(path, { bigint: true });
        if (!info.isFile()) throw new Error(`Not a regular build input: ${path}`);
        const signature = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode].join(':');
        const saved = this.persisted[path];
        if (this.trustMetadata && saved?.signature === signature && /^[a-f0-9]{64}$/.test(saved.digest)) {
          this.statistics.reusedHashes++;
          return saved.digest;
        }
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(path)) {
          hash.update(chunk);
          this.statistics.bytesRead += chunk.length;
        }
        const after = await stat(path, { bigint: true });
        if (signature !== [after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs, after.mode].join(':')) {
          throw new Error(`Build input changed while hashing: ${path}`);
        }
        const digest = hash.digest('hex');
        if (saved && saved.digest !== digest) this.changedFiles.add(path);
        this.statistics.hashedFiles++;
        this.persisted[path] = { signature, digest };
        this.changed = true;
        return digest;
      });
      this.digests.set(path, promise);
      void promise.catch(() => { this.digests.delete(path); });
    }
    return promise;
  }
  async group(files: readonly string[], extras: readonly string[]): Promise<string> {
    const normalized = [...new Set(files)].sort();
    const items = await Promise.all(normalized.map(async path => [path, await this.file(path)]));
    return stableHash(JSON.stringify({ extras, items }));
  }
  async outputs(files: readonly string[]): Promise<string> {
    const items = await Promise.all([...new Set(files)].sort().map(async path =>
      [path, await this.file(path), this.persisted[path].signature.split(':').at(-1)]));
    return stableHash(JSON.stringify(items));
  }
  async assertUnchanged(files: readonly string[]): Promise<void> {
    await Promise.all([...new Set(files)].map(path => this.slots.run(async () => {
      const info = await stat(path, { bigint: true });
      const signature = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode].join(':');
      if (this.persisted[path]?.signature !== signature) throw new Error(`Build input changed during compilation; retry: ${path}`);
    })));
  }
}

export async function validFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}
