import type { BuildPlan, JobPool, PlannedAction } from '../graph/build-graph.ts';
import type { JobLease, Jobserver } from './jobserver.ts';
import { resourceSnapshot, type ResourcePolicy, type ResourceSnapshot } from './resources.ts';

class ReadyHeap {
  private readonly data: PlannedAction[] = [];
  get size(): number { return this.data.length; }
  static higher(a: PlannedAction, b: PlannedAction): boolean {
    return a.criticalMs > b.criticalMs || (a.criticalMs === b.criticalMs && a.order < b.order);
  }
  push(node: PlannedAction): void {
    let i = this.data.length;
    this.data.push(node);
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      if (!ReadyHeap.higher(node, this.data[parent])) break;
      this.data[i] = this.data[parent]; i = parent;
    }
    this.data[i] = node;
  }
  peek(): PlannedAction | undefined { return this.data[0]; }
  pop(): PlannedAction | undefined {
    if (!this.data.length) return undefined;
    const top = this.data[0]; const last = this.data.pop()!;
    if (this.data.length) {
      let i = 0;
      while (i * 2 + 1 < this.data.length) {
        let child = i * 2 + 1;
        if (child + 1 < this.data.length && ReadyHeap.higher(this.data[child + 1], this.data[child])) child++;
        if (!ReadyHeap.higher(this.data[child], last)) break;
        this.data[i] = this.data[child]; i = child;
      }
      this.data[i] = last;
    }
    return top;
  }
}
/** Group identical resource requests so blocked pools do not require scanning all ready actions. */
class ReadyQueue {
  private readonly groups = new Map<string, ReadyHeap>();
  private count = 0;
  get size(): number { return this.count; }
  push(node: PlannedAction): void {
    const r = node.action.resources;
    const key = `${r.pool}:${r.cpu}:${r.memoryMiB}`;
    let heap = this.groups.get(key);
    if (!heap) { heap = new ReadyHeap(); this.groups.set(key, heap); }
    heap.push(node); this.count++;
  }
  take(fits: (node: PlannedAction) => boolean): PlannedAction | undefined {
    let best: PlannedAction | undefined;
    let selected: ReadyHeap | undefined;
    let selectedKey = '';
    for (const [key, heap] of this.groups) {
      const node = heap.peek()!;
      if (fits(node) && (!best || ReadyHeap.higher(node, best))) { best = node; selected = heap; selectedKey = key; }
    }
    if (!selected) return undefined;
    selected.pop(); this.count--;
    if (!selected.size) this.groups.delete(selectedKey);
    return best;
  }
}
export interface SchedulerReport {
  readonly actions: number;
  readonly peakActive: number;
  readonly peakCpu: number;
  readonly peakReservedMiB: number;
}
export interface SchedulerHooks {
  readonly onSample?: (id: string, durationMs: number) => void;
  readonly warn?: (message: string) => void;
  readonly snapshot?: () => ResourceSnapshot;
}
interface Completion { node: PlannedAction; lease: JobLease; duration?: number | void; failed: boolean; error?: unknown; }

/** Global bounded scheduler with critical-path priority and resource-aware backfilling. */
export async function schedule(plan: BuildPlan, policy: ResourcePolicy, server: Jobserver, hooks: SchedulerHooks = {}): Promise<SchedulerReport> {
  const ready = new ReadyQueue();
  const pending = new Map<string, number>();
  for (const node of plan.nodes.values()) {
    pending.set(node.action.id, node.dependencies.length);
    if (!node.dependencies.length) ready.push(node);
  }
  const active = new Set<string>();
  const completions: Completion[] = [];
  let notify: (() => void) | undefined;
  const pools: Record<JobPool, number> = { compile: 0, archive: 0, link: 0, task: 0, profile: 0 };
  let cpu = 0, memory = 0, completed = 0, peakActive = 0, peakCpu = 0, peakReservedMiB = 0;
  let failed = false; let failure: unknown;
  const failures: unknown[] = [];
  const cost = (node: PlannedAction) => Math.min(policy.jobs, node.action.resources.cpu);
  const launch = (node: PlannedAction, lease: JobLease): void => {
    const r = node.action.resources;
    cpu += cost(node); memory += r.memoryMiB; pools[r.pool]++;
    const work = Promise.resolve().then(() => node.action.run()).then(
      duration => ({ node, lease, duration, failed: false }),
      error => ({ node, lease, failed: true, error }),
    );
    active.add(node.action.id);
    void work.then(result => { completions.push(result); notify?.(); });
    peakActive = Math.max(peakActive, active.size); peakCpu = Math.max(peakCpu, cpu); peakReservedMiB = Math.max(peakReservedMiB, memory);
  };
  const fail = (error: unknown): void => {
    if (!failed) { failed = true; failure = error; }
    // Completion failures are observed before dispatch, then settled below.
    if (!failures.includes(error)) failures.push(error);
  };
  const settle = (result: Completion): void => {
    const { node, lease } = result; const r = node.action.resources;
    active.delete(node.action.id); cpu -= cost(node); memory -= r.memoryMiB; pools[r.pool]--;
    try { lease.release(); } catch (error) { fail(error); }
    if (result.failed) { fail(result.error); return; }
    completed++;
    if (typeof result.duration === 'number' && Number.isFinite(result.duration) && result.duration > 0) {
      try { hooks.onSample?.(node.action.id, result.duration); } catch (error) { fail(error); }
    }
    if (!failed) for (const child of node.dependents) {
      const count = pending.get(child)! - 1; pending.set(child, count);
      if (!count) ready.push(plan.nodes.get(child)!);
    }
  };
  // Use one sampled memory snapshot per dispatch batch; reserve for tasks newly launched in that batch.
  while (active.size || (!failed && ready.size)) {
    // Observe all completed failures before dispatching further work.
    if (completions.length) {
      const batch = completions.splice(0);
      for (const result of batch) if (result.failed) fail(result.error);
      for (const result of batch) settle(result);
    }
    let tokenBlocked = false;
    if (!failed && ready.size && cpu < policy.jobs) {
      try {
        const sample = policy.adaptive ? (hooks.snapshot ?? resourceSnapshot)() : undefined;
        let available = sample ? Math.max(0, sample.availableMiB - policy.reserveMiB) : Infinity;
        while (ready.size && cpu < policy.jobs) {
          if (sample && policy.maxLoad !== undefined && sample.load >= policy.maxLoad && active.size > 0) break;
          const node = ready.take(candidate => {
            const r = candidate.action.resources;
            return cpu + cost(candidate) <= policy.jobs && pools[r.pool] < policy.pools[r.pool] &&
              memory + r.memoryMiB <= policy.memoryMiB && r.memoryMiB <= available;
          });
          if (!node) break;
          const lease = server.tryAcquire();
          if (!lease) { ready.push(node); tokenBlocked = true; break; }
          launch(node, lease); available -= node.action.resources.memoryMiB;
        }
        // A single oversized estimate must not deadlock the build. Budgets are soft reservations, not RSS limits.
        if (!active.size && ready.size && !tokenBlocked) {
          const node = ready.take(() => true)!;
          const lease = server.tryAcquire();
          if (!lease) { ready.push(node); tokenBlocked = true; }
          else {
            if (node.action.resources.memoryMiB > Math.min(policy.memoryMiB, available)) {
              try { hooks.warn?.(`Running ${node.action.label} alone: estimated memory exceeds the current budget.`); }
              catch (error) { lease.release(); throw error; }
            }
            launch(node, lease);
          }
        }
      } catch (error) { fail(error); }
    }
    if (!active.size) {
      if (failed || !ready.size) break;
      if (tokenBlocked) { await new Promise<void>(resolve => setTimeout(resolve, 50)); continue; }
      throw new Error('Scheduler made no progress');
    }
    // One wakeup per dispatch cycle, without attaching repeated handlers to running jobs.
    if (!completions.length) {
      await new Promise<void>(resolve => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const wake = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          notify = undefined;
          resolve();
        };
        notify = wake;
        if (tokenBlocked) timer = setTimeout(wake, 50);
      });
    }
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, failures.map(error => error instanceof Error ? error.message : String(error)).join('\n\n'));
  }
  if (failed) throw failure;
  if (completed !== plan.nodes.size) throw new Error(`Incomplete build graph: ${completed}/${plan.nodes.size}`);
  return { actions: completed, peakActive, peakCpu, peakReservedMiB };
}
