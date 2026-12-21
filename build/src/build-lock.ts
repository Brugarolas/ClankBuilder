import { mkdir, readFile, writeFile, rm, stat, lstat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

interface Owner { pid: number; host: string; token: string; }
export function buildLockDirectory(outputBase: string): string {
  return join(dirname(resolve(outputBase)), '.clank-lock');
}

function alive(owner: Owner): boolean {
  if (owner.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid < 1) return true;
  try { process.kill(owner.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

/** One writer per output tree, including clean() and complete PGO/cross pipelines. */
export async function acquireBuildLock(outputBase: string): Promise<() => Promise<void>> {
  const lock = join(buildLockDirectory(outputBase), basename(resolve(outputBase)));
  const ownerFile = join(lock, 'owner.json');
  const owner: Owner = { pid: process.pid, host: hostname(), token: randomUUID() };
  await mkdir(dirname(lock), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await mkdir(lock);
      try { await writeFile(ownerFile, JSON.stringify(owner)); }
      catch (error) { await rm(lock, { recursive: true, force: true }); throw error; }
      return async () => {
        try {
          const current: Owner = JSON.parse(await readFile(ownerFile, 'utf8'));
          if (current.token === owner.token) await rm(lock, { recursive: true, force: true });
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const lockInfo = await lstat(lock);
    if (!lockInfo.isDirectory() || lockInfo.isSymbolicLink()) throw new Error(`Invalid build lock path: ${lock}`);
    let previous: Owner | undefined;
    try { previous = JSON.parse(await readFile(ownerFile, 'utf8')); }
    catch { /* The acquiring process may not have written its owner yet. */ }
    if (previous ? alive(previous) : Date.now() - (await stat(lock)).mtimeMs < 60_000) {
      throw new Error(`Build directory is locked by another Clank process: ${outputBase}`);
    }
    // Serialize stale-lock reclamation; re-read ownership after winning the claim.
    try { await mkdir(join(lock, 'reclaim')); }
    catch { throw new Error(`Build lock is being recovered: ${outputBase}; retry the build`); }
    let current: Owner | undefined;
    try { current = JSON.parse(await readFile(ownerFile, 'utf8')); } catch { /* Abandoned incomplete lock. */ }
    if (current && (alive(current) || current.token !== previous?.token)) {
      await rm(join(lock, 'reclaim'), { recursive: true, force: true });
      throw new Error(`Build directory is locked by another Clank process: ${outputBase}`);
    }
    await rm(lock, { recursive: true, force: true });
  }
  throw new Error(`Cannot acquire build lock: ${outputBase}`);
}
