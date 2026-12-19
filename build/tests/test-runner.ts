// Bun binds its runner to the requesting file. Callers must obtain their own
// bun:test instance with a literal require (dynamic import is broken in 1.2).
type Context = { after(action: () => Promise<void>): void };
type Action = (context: Context) => void | Promise<void>;
export function createTest(runner: Pick<typeof import('node:test'), 'it'>) {
  return function test(name: string, optionsOrAction: { skip?: boolean; timeout?: number } | Action, action?: Action): void {
    const callback = typeof optionsOrAction === 'function' ? optionsOrAction : action!;
    if (typeof optionsOrAction !== 'function' && optionsOrAction.skip) { runner.it.skip(name, () => {}); return; }
    const run = async () => {
      const cleanup: (() => Promise<void>)[] = [];
      try { await callback({ after: action => { cleanup.push(action); } }); }
      finally { for (const action of cleanup.reverse()) await action(); }
    };
    // Integration tests perform many native builds and can exceed Bun's 5s
    // default under contention. Bound the complete test in both runtimes.
    const timeout = typeof optionsOrAction === 'function' ? 30_000 : optionsOrAction.timeout ?? 30_000;
    if (process.versions.bun) {
      const register = runner.it as unknown as (name: string, run: () => Promise<void>, timeoutMs: number) => void;
      register(name, run, timeout);
    } else runner.it(name, { timeout }, run);
  };
}
