import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { BuildGraph } from '../src/graph/build-graph.ts';
import { DEFAULT_ACTION_MEMORY_MIB, parseDarwinAvailableMemory, resourcePolicy } from '../src/scheduler/resources.ts';
import { schedule } from '../src/scheduler/scheduler.ts';
import { openJobserver } from '../src/scheduler/jobserver.ts';
import { createTest } from './test-runner.ts';

const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));
const MiB = 1024 * 1024;
const vmStat = (pageSize: number, free: number, inactive: number, purgeable: number) => `
Mach Virtual Memory Statistics: (page size of ${pageSize} bytes)
Pages free:                                 ${free}.
Pages active:                               2000000.
Pages inactive:                             ${inactive}.
Pages wired down:                           1000000.
Pages purgeable:                            ${purgeable}.
Pages occupied by compressor:               500000.
`;

test('macOS available memory includes reclaimable pages with 4 KiB and 16 KiB pages', () => {
  assert.equal(parseDarwinAvailableMemory(vmStat(4096, 100, 200, 300)), 600 * 4096);
  assert.equal(parseDarwinAvailableMemory(vmStat(16384, 100, 200, 300)), 600 * 16384);
  assert.equal(parseDarwinAvailableMemory(vmStat(16384, 0, 0, 0)), 0);
});

test('malformed macOS samples allow the runtime fallback', () => {
  for (const output of ['', 'vm_stat: permission denied', vmStat(0, 1, 2, 3),
    vmStat(16384, 1, 2, 3).replace('Pages inactive:', 'Missing counter:'),
    vmStat(16384, Number.MAX_SAFE_INTEGER, 2, 3)]) {
    assert.equal(parseDarwinAvailableMemory(output), undefined);
  }
});

test('sixteen default 512 MiB actions overlap despite a low macOS free-page count', async () => {
  // Only 512 MiB is free, below the 1 GiB system reserve, but 16 GiB is reusable.
  const availableMiB = parseDarwinAvailableMemory(vmStat(16384, 32768, 983040, 32768))! / MiB;
  const snapshot = { totalMiB: 65536, availableMiB, load: 0 };
  const policy = resourcePolicy(16, {}, snapshot);
  const graph = new BuildGraph();
  for (let index = 0; index < 16; index++) graph.add({
    id: `c${index}`, label: `c${index}`, kind: 'compile', inputs: [], outputs: [], dependencies: [],
    resources: { pool: 'compile', cpu: 1, memoryMiB: DEFAULT_ACTION_MEMORY_MIB },
    estimateMs: 10, run: async () => { await delay(5); },
  });
  const server = openJobserver(false, {}, () => {});
  try {
    const report = await schedule(graph.plan(), policy, server, { snapshot: () => snapshot });
    assert.equal(report.peakActive, 16);
    assert.equal(report.peakReservedMiB, 8192);
  } finally { server.close(); }
});

test('explicit memory budgets still restrict parallel default actions', async () => {
  const snapshot = { totalMiB: 65536, availableMiB: 16384, load: 0 };
  const graph = new BuildGraph();
  for (let index = 0; index < 4; index++) graph.add({
    id: `p${index}`, label: `p${index}`, kind: 'profile', inputs: [], outputs: [], dependencies: [],
    resources: { pool: 'profile', cpu: 1, memoryMiB: DEFAULT_ACTION_MEMORY_MIB },
    estimateMs: 10, run: async () => { await delay(5); },
  });
  const server = openJobserver(false, {}, () => {});
  try {
    const report = await schedule(graph.plan(), resourcePolicy(16, { memoryMiB: 1024 }, snapshot), server,
      { snapshot: () => snapshot });
    assert.equal(report.peakActive, 2);
    assert.equal(report.peakReservedMiB, 1024);
  } finally { server.close(); }
});
