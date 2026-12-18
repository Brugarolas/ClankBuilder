/** Local content-addressed artifacts. Entries and blobs are committed atomically. */
import { chmod, copyFile, mkdir, readFile, rename, rm, writeFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContentFingerprints } from './depfile.ts';

interface ArtifactEntry {
  version: 1;
  outputs: { digest: string; mode: number }[];
  stdout: string;
  stderr: string;
}

const digestPattern = /^[a-f0-9]{64}$/;

async function atomicFile(path: string, value: string | Uint8Array, mode?: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, value);
    if (mode !== undefined) await chmod(tmp, mode);
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
}

async function atomicCopy(source: string, destination: string, mode?: number): Promise<void> {
  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await copyFile(source, temporary);
    if (mode !== undefined) await chmod(temporary, mode);
    await rename(temporary, destination);
  } finally { await rm(temporary, { force: true }); }
}

export class ArtifactCache {
  private warned = false;
  readonly directory: string;
  private readonly warn: (message: string) => void;
  constructor(directory: string, warn: (message: string) => void = console.warn) {
    this.directory = directory; this.warn = warn;
  }
  private entryPath(key: string): string {
    if (!digestPattern.test(key)) throw new Error('Invalid artifact cache key');
    return join(this.directory, 'v1', 'entries', key.slice(0, 2), `${key}.json`);
  }
  private blobPath(digest: string): string { return join(this.directory, 'v1', 'blobs', digest.slice(0, 2), digest); }
  private failure(error: unknown): void {
    if (!this.warned) { this.warned = true; this.warn(`Artifact cache unavailable; continuing with native tools: ${String(error)}`); }
  }
  async restore(key: string, outputs: readonly string[]): Promise<{ stdout: string; stderr: string } | undefined> {
    try {
      const entry: ArtifactEntry = JSON.parse(await readFile(this.entryPath(key), 'utf8'));
      if (entry.version !== 1 || !Array.isArray(entry.outputs) || entry.outputs.length !== outputs.length ||
          typeof entry.stdout !== 'string' || typeof entry.stderr !== 'string') return;
      // Validate every blob before touching any output. Never hard-link mutable build files.
      const hashes = new ContentFingerprints({}, false);
      await Promise.all(entry.outputs.map(async output => {
        if (!digestPattern.test(output.digest) || !Number.isInteger(output.mode)) throw new Error('Malformed cache entry');
        if (await hashes.file(this.blobPath(output.digest)) !== output.digest) throw new Error('Corrupt artifact');
      }));
      for (let i = 0; i < outputs.length; i++) await atomicCopy(this.blobPath(entry.outputs[i].digest), outputs[i], entry.outputs[i].mode & 0o777);
      return { stdout: entry.stdout, stderr: entry.stderr };
    } catch { return; /* A missing/corrupt entry is a cache miss. */ }
  }
  async store(key: string, outputs: readonly string[], stdout = '', stderr = ''): Promise<void> {
    try {
      const records = [];
      const hashes = new ContentFingerprints({}, false);
      for (const output of outputs) {
        const digest = await hashes.file(output);
        // Replace even existing blobs: a previous corrupt blob must be repairable.
        await atomicCopy(output, this.blobPath(digest));
        records.push({ digest, mode: (await stat(output)).mode & 0o777 });
      }
      await atomicFile(this.entryPath(key), JSON.stringify({ version: 1, outputs: records, stdout, stderr }));
    } catch (error) { this.failure(error); }
  }
}
