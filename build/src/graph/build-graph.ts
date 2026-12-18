import { resolve } from 'node:path';

export type ActionKind = 'compile' | 'assemble' | 'archive' | 'link' | 'generate' | 'configure' | 'download' | 'test' | 'profile' | 'install';
export type JobPool = 'compile' | 'archive' | 'link' | 'task' | 'profile';
export interface ActionResources {
  readonly pool: JobPool;
  readonly cpu: number;
  readonly memoryMiB: number;
}
export interface BuildAction {
  readonly id: string;
  readonly kind: ActionKind;
  readonly label: string;
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
  readonly dependencies: readonly string[];
  readonly resources: ActionResources;
  readonly estimateMs: number;
  /** Return measured execution time only when work actually ran. */
  run(): Promise<number | void>;
}
export interface PlannedAction {
  readonly action: BuildAction;
  readonly dependencies: readonly string[];
  readonly dependents: readonly string[];
  readonly order: number;
  readonly criticalMs: number;
}
export interface BuildPlan {
  readonly nodes: ReadonlyMap<string, PlannedAction>;
}

export function artifactKey(path: string): string {
  const absolute = resolve(path);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

/** A file-level action DAG. Explicit edges can also represent order-only dependencies. */
export class BuildGraph {
  private readonly actions = new Map<string, BuildAction>();
  add(action: BuildAction): void {
    if (!action.id || this.actions.has(action.id)) throw new Error(`Duplicate build action: ${action.id}`);
    if (!Number.isFinite(action.estimateMs) || action.estimateMs <= 0 ||
      !Number.isSafeInteger(action.resources.cpu) || action.resources.cpu < 1 ||
      !Number.isFinite(action.resources.memoryMiB) || action.resources.memoryMiB <= 0) {
      throw new Error(`Invalid resource estimate for ${action.id}`);
    }
    this.actions.set(action.id, action);
  }
  plan(): BuildPlan {
    const producers = new Map<string, string>();
    const nodes = new Map<string, { action: BuildAction; dependencies: string[]; dependents: string[]; order: number; criticalMs: number }>();
    for (const action of this.actions.values()) {
      for (const output of action.outputs) {
        const key = artifactKey(output);
        const previous = producers.get(key);
        if (previous !== undefined) throw new Error(`Multiple producers for ${output}: ${previous}, ${action.id}`);
        producers.set(key, action.id);
      }
      nodes.set(action.id, { action, dependencies: [], dependents: [], order: nodes.size, criticalMs: action.estimateMs });
    }
    const remaining = new Map<string, number>();
    const ready: string[] = [];
    for (const node of nodes.values()) {
      const deps = new Set(node.action.dependencies);
      for (const input of node.action.inputs) {
        const producer = producers.get(artifactKey(input));
        if (producer !== undefined) deps.add(producer);
      }
      for (const dep of deps) {
        const parent = nodes.get(dep);
        if (!parent) throw new Error(`Unknown action dependency: ${node.action.id} -> ${dep}`);
        if (dep === node.action.id) throw new Error(`Self dependency: ${dep}`);
        parent.dependents.push(node.action.id);
      }
      node.dependencies = [...deps];
      remaining.set(node.action.id, deps.size);
      if (!deps.size) ready.push(node.action.id);
    }
    // Kahn's algorithm avoids recursion on deep graphs.
    for (let cursor = 0; cursor < ready.length; cursor++) {
      const node = nodes.get(ready[cursor])!;
      for (const child of node.dependents) {
        const count = remaining.get(child)! - 1;
        remaining.set(child, count);
        if (!count) ready.push(child);
      }
    }
    if (ready.length !== nodes.size) {
      const blocked = [...remaining].filter(([, count]) => count > 0).slice(0, 8).map(([id]) => id);
      throw new Error(`Cyclic build action dependencies: ${blocked.join(', ')}`);
    }
    for (let i = ready.length - 1; i >= 0; i--) {
      const node = nodes.get(ready[i])!;
      for (const child of node.dependents) {
        node.criticalMs = Math.max(node.criticalMs, node.action.estimateMs + nodes.get(child)!.criticalMs);
      }
    }
    return { nodes };
  }
}
