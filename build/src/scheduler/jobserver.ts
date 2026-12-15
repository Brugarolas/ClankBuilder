import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from 'node:fs';

export interface JobLease { release(): void; }
export interface Jobserver {
  readonly mode: 'local' | 'fifo' | 'serial';
  tryAcquire(): JobLease | undefined;
  close(): void;
}
const noop = { release() {} };
function local(): Jobserver { return { mode: 'local', tryAcquire: () => noop, close() {} }; }
function serial(): Jobserver {
  let busy = false;
  return { mode: 'serial', tryAcquire() {
    if (busy) return undefined;
    busy = true;
    return { release() { busy = false; } };
  }, close() {} };
}

/** GNU make FIFO protocol: retain the implicit slot and return every borrowed byte unchanged. */
export function openJobserver(enabled: boolean, env: NodeJS.ProcessEnv, warn: (message: string) => void): Jobserver {
  if (!enabled) return local();
  const matches = [...(env.MAKEFLAGS ?? '').matchAll(/(?:^|\s)--jobserver-(?:auth|fds)=(\S+)/g)];
  if (!matches.length) return local();
  const auth = matches[matches.length - 1][1];
  let fd: number | undefined;
  if (process.platform !== 'win32' && auth.startsWith('fifo:')) {
    try {
      fd = openSync(auth.slice(5), constants.O_RDWR | constants.O_NONBLOCK);
      if (!fstatSync(fd).isFIFO()) throw new Error('Not a FIFO');
    } catch { if (fd !== undefined) closeSync(fd); fd = undefined; }
  }
  if (fd === undefined) {
    warn('GNU make jobserver unavailable or unsupported; using its single implicit slot.');
    return serial();
  }
  const pipe = fd;
  let implicit = false;
  let borrowed = 0;
  return {
    mode: 'fifo',
    tryAcquire() {
      if (!implicit) {
        implicit = true;
        let released = false;
        return { release() { if (!released) { released = true; implicit = false; } } };
      }
      const token = Buffer.allocUnsafe(1);
      while (true) {
        try { if (readSync(pipe, token, 0, 1, null) !== 1) return undefined; break; }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EINTR') continue;
          if (code === 'EAGAIN' || code === 'EWOULDBLOCK') return undefined;
          throw error;
        }
      }
      borrowed++;
      let released = false;
      return { release() {
        if (released) return;
        while (true) {
          try { if (writeSync(pipe, token, 0, 1, null) !== 1) throw new Error('Incomplete jobserver token return'); break; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EINTR') throw error; }
        }
        released = true;
        borrowed--;
      } };
    },
    close() {
      closeSync(pipe);
      if (borrowed) throw new Error(`GNU make jobserver: ${borrowed} tokens were not returned`);
    },
  };
}
