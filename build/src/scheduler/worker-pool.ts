import { Worker } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import { defaultJobs } from '../toolchains.ts';
import { CommandError } from '../process.ts';
import type { ProcessResult } from '../types.ts';

export interface WorkerCommand {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}
export interface WorkerRunOptions { readonly signal?: AbortSignal; readonly printOutput?: boolean; }
export interface WorkerCommandResult extends ProcessResult { readonly workerId: number; readonly durationMs: number; }
export interface WorkerPoolReport {
  readonly maxWorkers: number;
  readonly workersCreated: number;
  readonly peakActive: number;
  readonly completedCommands: number;
  readonly failedCommands: number;
  readonly workerIds: readonly number[];
}
export interface WorkerLease {
  readonly id: number;
  run(command: WorkerCommand, options?: WorkerRunOptions): Promise<WorkerCommandResult>;
  release(): void;
}

// Self-contained CommonJS bootstrap: no source-file URLs or extra runtime files.
// This also works when Bun bundles/minifies the library into a single index.js.
const WORKER_SOURCE = `
const { parentPort, threadId } = require('node:worker_threads');
const { spawn } = require('node:child_process');
let active;
function cancel(job, kind) {
  if (job.cancelled) return;
  job.cancelled = kind;
  const child = job.child;
  if (!child || !child.pid) return;
  function kill(signal) {
    if (process.platform !== 'win32') {
      try { process.kill(-child.pid, signal); return; } catch {}
      child.kill(signal);
    } else {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => child.kill(signal));
    }
  }
  kill('SIGTERM');
  job.force = setTimeout(() => kill('SIGKILL'), 1000);
  job.force.unref?.();
}
parentPort.on('message', message => {
  if (message.type === 'cancel') {
    if (active && active.id === message.id) cancel(active, 'aborted');
    return;
  }
  if (message.type !== 'run' || active) throw new Error('Invalid worker command state');
  const task = message.task;
  const job = active = { id: message.id, stdout: [], stderr: [], started: performance.now() };
  let spawnError;
  function finish(code, signal) {
    if (job.finished) return;
    job.finished = true;
    clearTimeout(job.timer); clearTimeout(job.force);
    active = undefined;
    parentPort.postMessage({ type: 'result', id: job.id, workerId: threadId,
      code, signal, stdout: Buffer.concat(job.stdout).toString('utf8'),
      stderr: Buffer.concat(job.stderr).toString('utf8'), durationMs: performance.now() - job.started,
      failure: job.cancelled || (spawnError ? 'spawn' : code !== 0 || signal ? 'command' : undefined),
      error: spawnError && { message: spawnError.message, code: spawnError.code } });
  }
  try {
    const child = job.child = spawn(task.argv[0], task.argv.slice(1), {
      cwd: task.cwd, env: task.env, shell: false, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    child.on('spawn', () => parentPort.postMessage({ type: 'spawn', id: job.id, pid: child.pid }));
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', chunk => {
      job[stream].push(chunk);
      if (task.printOutput) parentPort.postMessage({ type: 'output', id: job.id, stream, data: chunk });
    });
    child.on('error', error => { spawnError = error; });
    child.on('close', finish);
    if (task.timeoutMs !== undefined) job.timer = setTimeout(() => cancel(job, 'timeout'), task.timeoutMs);
  } catch (error) { spawnError = error; finish(null, null); }
});
parentPort.postMessage({ type: 'ready', workerId: threadId });
`;

interface PendingCommand {
  id: number; task: WorkerCommand; options: WorkerRunOptions;
  resolve(value: WorkerCommandResult): void; reject(error: Error): void; cleanup(): void;
}
interface Slot { worker: Worker; ready: boolean; leased: boolean; retired: boolean; id: number; job?: PendingCommand; childPid?: number; }
interface Waiting { done: boolean; resolve(lease: WorkerLease): void; reject(error: Error): void; cleanup(): void; }
interface WorkerMessage {
  type: 'ready' | 'spawn' | 'output' | 'result'; id: number; workerId: number; pid?: number;
  stream?: 'stdout' | 'stderr'; data?: Uint8Array;
  code: number | null; signal?: string; stdout: string; stderr: string; durationMs: number;
  failure?: 'spawn' | 'command' | 'timeout' | 'aborted'; error?: { message: string; code?: string };
}

/** Lazy reusable workers: one leased worker per active file, one command at a time. */
export class WorkerPool {
  readonly maxWorkers: number;
  private readonly slots: Slot[] = [];
  private readonly waiting: Waiting[] = [];
  private head = 0;
  private nextJob = 0;
  private accepting = true;
  private closing = false;
  private failure?: Error;
  private closePromise?: Promise<void>;
  private idleWaiter?: () => void;
  private created = 0;
  private active = 0;
  private peak = 0;
  private completed = 0;
  private failed = 0;
  private readonly ids = new Set<number>();
  constructor(maxWorkers = defaultJobs()) {
    if (!Number.isSafeInteger(maxWorkers) || maxWorkers < 1) throw new Error(`Invalid worker count: ${maxWorkers}`);
    this.maxWorkers = maxWorkers;
  }
  get report(): WorkerPoolReport {
    return { maxWorkers: this.maxWorkers, workersCreated: this.created, peakActive: this.peak,
      completedCommands: this.completed, failedCommands: this.failed, workerIds: [...this.ids].sort((a, b) => a - b) };
  }
  acquire(signal?: AbortSignal): Promise<WorkerLease> {
    if (!this.accepting || this.failure) return Promise.reject(this.failure ?? new Error('Worker pool is closed'));
    if (signal?.aborted) return Promise.reject(this.abortError());
    return new Promise((resolve, reject) => {
      const onAbort = () => { request.done = true; request.cleanup(); reject(this.abortError()); this.pump(); };
      const request: Waiting = { done: false, resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(request); this.pump();
    });
  }
  async run(command: WorkerCommand, options: WorkerRunOptions = {}): Promise<WorkerCommandResult> {
    const lease = await this.acquire(options.signal);
    try { return await lease.run(command, options); } finally { lease.release(); }
  }
  private abortError(): Error { return Object.assign(new Error('Worker command aborted'), { name: 'AbortError' }); }
  private pump(): void {
    if (this.failure) return;
    for (const slot of this.slots) {
      if (!slot.ready || slot.leased || slot.retired) continue;
      let request: Waiting | undefined;
      while (this.head < this.waiting.length && !request) {
        const candidate = this.waiting[this.head++];
        if (!candidate.done) request = candidate;
      }
      if (!request) break;
      request.done = true; request.cleanup(); slot.leased = true;
      let released = false;
      request.resolve({ id: slot.id,
        run: (command, options = {}) => released ? Promise.reject(new Error('Worker lease was released')) : this.execute(slot, command, options),
        release: () => {
          if (released) return;
          if (slot.job) throw new Error('Cannot release a worker with an active command');
          released = true; slot.leased = false; this.pump(); this.checkIdle();
        } });
    }
    const pending = this.waiting.slice(this.head).filter(request => !request.done).length;
    const live = this.slots.filter(slot => !slot.retired);
    const starting = live.filter(slot => !slot.ready).length;
    for (let count = 0; !this.failure && count < Math.min(pending - starting, this.maxWorkers - live.length); count++) this.start();
    if (this.head === this.waiting.length) { this.waiting.length = 0; this.head = 0; }
    this.checkIdle();
  }
  private start(): void {
    try {
      const worker = new Worker(WORKER_SOURCE, { eval: true, execArgv: [] });
      const slot: Slot = { worker, ready: false, leased: false, retired: false, id: -1 };
      this.slots.push(slot); this.created++;
      worker.on('message', (message: WorkerMessage) => this.message(slot, message));
      worker.on('error', error => this.breakWorker(slot, error instanceof Error ? error : new Error(String(error))));
      worker.on('exit', code => {
        if (!this.closing && !slot.retired) this.breakWorker(slot, new Error(`Clank worker exited unexpectedly (${code})`));
        slot.retired = true;
      });
    } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
  }
  private fail(error: Error): void {
    this.failure ??= error;
    for (const request of this.waiting) if (!request.done) { request.done = true; request.cleanup(); request.reject(this.failure); }
    this.waiting.length = 0; this.head = 0; this.checkIdle();
  }
  private breakWorker(slot: Slot, error: Error): void {
    if (slot.retired) return;
    slot.retired = true;
    if (slot.childPid) {
      if (process.platform !== 'win32') { try { process.kill(-slot.childPid, 'SIGKILL'); } catch { /* Already exited. */ } }
      else { const child = spawn('taskkill', ['/pid', String(slot.childPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); child.on('error', () => {}); }
    }
    if (slot.job) { const job = slot.job; slot.job = undefined; this.active--; this.failed++; job.cleanup(); job.reject(error); }
    this.fail(error); void slot.worker.terminate();
  }
  private execute(slot: Slot, task: WorkerCommand, options: WorkerRunOptions): Promise<WorkerCommandResult> {
    if (this.failure || slot.retired) return Promise.reject(this.failure ?? new Error('Worker is unavailable'));
    if (slot.job) return Promise.reject(new Error('Worker already has an active command'));
    if (!task.argv.length || task.argv.some(arg => typeof arg !== 'string')) return Promise.reject(new Error('Worker command requires an argv array'));
    if (task.timeoutMs !== undefined && (!Number.isSafeInteger(task.timeoutMs) || task.timeoutMs < 1)) return Promise.reject(new Error('Worker timeout must be a positive integer'));
    if (options.signal?.aborted) return Promise.reject(this.abortError());
    return new Promise((resolve, reject) => {
      const id = ++this.nextJob;
      const abort = () => slot.worker.postMessage({ type: 'cancel', id });
      slot.job = { id, task, options, resolve, reject, cleanup: () => options.signal?.removeEventListener('abort', abort) };
      options.signal?.addEventListener('abort', abort, { once: true });
      this.active++; this.peak = Math.max(this.peak, this.active); this.ids.add(slot.id);
      try { slot.worker.postMessage({ type: 'run', id, task: {
        ...task, argv: [...task.argv], env: { ...(task.env ?? process.env) }, printOutput: !!options.printOutput } }); }
      catch (error) { this.breakWorker(slot, error instanceof Error ? error : new Error(String(error))); }
    });
  }
  private message(slot: Slot, message: WorkerMessage): void {
    if (slot.retired) return;
    if (message.type === 'ready') { slot.ready = true; slot.id = message.workerId; this.pump(); return; }
    const job = slot.job;
    if (!job || job.id !== message.id) { this.breakWorker(slot, new Error('Invalid worker response')); return; }
    if (message.type === 'spawn') { slot.childPid = message.pid; return; }
    if (message.type === 'output') {
      if (message.stream && message.data) process[message.stream].write(message.data);
      return;
    }
    slot.job = undefined; slot.childPid = undefined; this.active--; job.cleanup();
    let error: Error | undefined;
    if (message.failure === 'command') error = new CommandError(job.task.argv, job.task.cwd, message.code, message.stdout, message.stderr);
    else if (message.failure === 'spawn') error = Object.assign(new Error(message.error?.message ?? 'Could not start worker command'), { code: message.error?.code });
    else if (message.failure === 'timeout') error = Object.assign(new Error(`Worker command timed out after ${job.task.timeoutMs}ms`), { name: 'TimeoutError' });
    else if (message.failure === 'aborted' || job.options.signal?.aborted) error = this.abortError();
    if (error) { this.failed++; job.reject(error); }
    else { this.completed++; job.resolve({ code: message.code ?? 0, stdout: message.stdout, stderr: message.stderr, workerId: message.workerId, durationMs: message.durationMs }); }
    this.checkIdle();
  }
  private checkIdle(): void {
    if (!this.waiting.some(request => !request.done) && !this.slots.some(slot => slot.leased || slot.job)) this.idleWaiter?.();
  }
  close(): Promise<void> {
    this.closePromise ??= (async () => {
      this.accepting = false;
      await new Promise<void>(resolve => { this.idleWaiter = resolve; this.checkIdle(); });
      this.closing = true;
      await Promise.all(this.slots.map(slot => slot.worker.terminate()));
    })();
    return this.closePromise;
  }
}
