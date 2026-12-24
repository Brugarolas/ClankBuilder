import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { freemem, totalmem, loadavg } from 'node:os';
import type { SchedulerOptions } from '../types.ts';
import type { JobPool } from '../graph/build-graph.ts';
const MiB = 1024 * 1024;
/** Soft reservation for C compilation, tasks and PGO processes, not an RSS cap. */
export const DEFAULT_ACTION_MEMORY_MIB = 512;

export function parseDarwinAvailableMemory(output: string): number | undefined {
  const pageSize = /page size of (\d+) bytes/.exec(output);
  const free = /^Pages free:\s+(\d+)\./m.exec(output);
  const inactive = /^Pages inactive:\s+(\d+)\./m.exec(output);
  const purgeable = /^Pages purgeable:\s+(\d+)\./m.exec(output);
  if (!pageSize || !free || !inactive || !purgeable || Number(pageSize[1]) <= 0) return undefined;
  const available = (Number(free[1]) + Number(inactive[1]) + Number(purgeable[1])) * Number(pageSize[1]);
  return Number.isSafeInteger(available) ? available : undefined;
}

let darwinSample: { time: number; available?: number } | undefined;
function darwinAvailableMemory(): number | undefined {
  const now = performance.now();
  if (!darwinSample || now - darwinSample.time >= 250) {
    let available: number | undefined;
    try {
      available = parseDarwinAvailableMemory(execFileSync('/usr/bin/vm_stat', {
        encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
      }));
    } catch { /* Fall back to the runtime or portable OS counters. */ }
    darwinSample = { time: now, available };
  }
  return darwinSample.available;
}

export interface ResourceSnapshot { readonly totalMiB: number; readonly availableMiB: number; readonly load: number; }
export function resourceSnapshot(): ResourceSnapshot {
  let total = totalmem();
  let available = freemem();
  if (process.platform === 'linux') {
    try {
      const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(readFileSync('/proc/meminfo', 'utf8'));
      if (match) available = Number(match[1]) * 1024;
    } catch { /* Fall back to the portable OS counters. */ }
  }
  const constrained = process.constrainedMemory?.();
  if (constrained && constrained < total) total = constrained;
  const processAvailable = process.availableMemory?.();
  const hasProcessAvailable = typeof processAvailable === 'number' && Number.isFinite(processAvailable) && processAvailable >= 0;
  if (process.platform === 'darwin') {
    // macOS keeps reusable pages inactive/purgeable. Older runtimes (including
    // Bun 1.2) report only free pages even through process.availableMemory().
    available = darwinAvailableMemory() ?? (hasProcessAvailable ? processAvailable : available);
  } else if (hasProcessAvailable) available = Math.min(available, processAvailable);
  return { totalMiB: Math.max(1, total / MiB), availableMiB: Math.max(0, Math.min(available, total) / MiB), load: loadavg()[0] };
}
export interface ResourcePolicy {
  readonly jobs: number;
  readonly pools: Readonly<Record<JobPool, number>>;
  readonly memoryMiB: number;
  readonly reserveMiB: number;
  readonly adaptive: boolean;
  readonly maxLoad?: number;
  readonly jobserver: boolean;
}
export function resourcePolicy(jobs: number, options: SchedulerOptions = {}, snapshot = resourceSnapshot()): ResourcePolicy {
  const pools = { compile: jobs, archive: jobs, link: jobs, task: jobs, profile: jobs, ...options.pools };
  for (const [name, value] of Object.entries({ jobs, ...pools })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid scheduler limit ${name}: ${value}`);
  }
  const reserveMiB = options.reserveMiB ?? Math.min(1024, Math.floor(snapshot.totalMiB * 0.15));
  const memoryMiB = options.memoryMiB ?? Math.max(1, Math.floor(snapshot.totalMiB - reserveMiB));
  if (!Number.isFinite(memoryMiB) || memoryMiB <= 0 || !Number.isFinite(reserveMiB) || reserveMiB < 0) throw new Error('Invalid scheduler memory budget');
  if (options.maxLoad !== undefined && (!Number.isFinite(options.maxLoad) || options.maxLoad <= 0)) throw new Error('Invalid scheduler maxLoad');
  return { jobs, pools, memoryMiB, reserveMiB, adaptive: options.adaptive ?? true, maxLoad: options.maxLoad, jobserver: options.jobserver ?? true };
}
