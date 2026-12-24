import { copyFile, mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { BuildGraph } from './graph/build-graph.ts';
import { collectFiles, hasProfileData } from './pgo.ts';
import { openJobserver } from './scheduler/jobserver.ts';
import { schedule, type SchedulerReport } from './scheduler/scheduler.ts';
import { DEFAULT_ACTION_MEMORY_MIB, type ResourcePolicy } from './scheduler/resources.ts';
import type { WorkerPool } from './scheduler/worker-pool.ts';

/** Merge isolated GCC counter trees in a balanced DAG, then restore GCC's object paths. */
export async function mergeGccProfiles(options: {
  directories: readonly string[]; sessionDir: string; objectDir: string;
  gcovTool?: string; root: string; env: NodeJS.ProcessEnv;
  workers: WorkerPool; policy: ResourcePolicy;
}): Promise<SchedulerReport> {
  const { sessionDir, objectDir, root, env, workers, policy, gcovTool } = options;
  let level = [...options.directories].sort();
  if (!level.length) throw new Error('PGO training produced no usable profiles; optimized build was not started.');
  const graph = new BuildGraph();
  let index = 0;
  while (level.length > 1) {
    if (!gcovTool) throw new Error('Merging parallel GCC profiles requires gcov-tool.');
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 === level.length) { next.push(level[i]); continue; }
      const inputs = [level[i], level[i + 1]];
      const output = join(sessionDir, `merged-${index++}`);
      graph.add({ id: output, kind: 'profile', label: 'Merge GCC profiles',
        inputs, outputs: [output], dependencies: [], estimateMs: 200,
        resources: { pool: 'profile', cpu: 1, memoryMiB: DEFAULT_ACTION_MEMORY_MIB },
        run: async () => {
          const result = await workers.run({ argv: [gcovTool, 'merge', ...inputs, '-o', output], cwd: root, env }, { printOutput: true });
          if (!(await collectFiles(output, '.gcda')).length) throw new Error('gcov-tool did not produce merged profiles.');
          return result.durationMs;
        } });
      next.push(output);
    }
    level = next;
  }
  const server = openJobserver(policy.jobserver, env, message => console.warn(`[scheduler] ${message}`));
  let report;
  try { report = await schedule(graph.plan(), policy, server); } finally { server.close(); }
  // GCOV_PREFIX_STRIP=0 preserves absolute compiler paths below each prefix.
  // Match only known objects, so copied counters cannot escape our owned tree.
  const key = (file: string): string => `${basename(dirname(file))}/${basename(file)}`;
  const expected = new Map((await collectFiles(objectDir, '.o')).map(file => {
    const counter = file.replace(/\.o$/, '.gcda');
    return [key(counter), counter];
  }));
  const copied = new Set<string>();
  for (const profile of await collectFiles(level[0], '.gcda')) {
    const destination = expected.get(key(profile));
    if (!destination || copied.has(destination) || !(await hasProfileData(profile))) {
      throw new Error(`Unexpected or unusable GCC profile: ${profile}`);
    }
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(profile, destination);
    copied.add(destination);
  }
  if (!copied.size) throw new Error('PGO training produced no usable profiles; optimized build was not started.');
  return report;
}
