import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { constants, openSync, closeSync, readSync, writeSync } from 'node:fs';
import { BuildGraph, type BuildAction } from '../src/graph/build-graph.ts';
import { schedule } from '../src/scheduler/scheduler.ts';
import { resourcePolicy } from '../src/scheduler/resources.ts';
import { openJobserver } from '../src/scheduler/jobserver.ts';
import { parseCli } from '../cli.ts';

const snap = { totalMiB: 8192, availableMiB: 8192, load: 0 };
const policy = (jobs: number, memoryMiB = 4096) => resourcePolicy(jobs, { memoryMiB, adaptive: false, pools: { task: jobs } }, snap);
const local = () => openJobserver(false, {}, () => {});
function action(id: string, patch: Partial<BuildAction> = {}): BuildAction {
  return { id, label: id, kind: 'compile', inputs: [], outputs: [], dependencies: [], resources: { pool: 'compile', cpu: 1, memoryMiB: 128 }, estimateMs: 10, run: async () => {}, ...patch };
}

test('file edges, critical path and parallel independent actions', async () => {
  const graph = new BuildGraph(); const order: string[] = []; let running = 0, peak = 0;
  const work = (id: string) => async () => { order.push(`start:${id}`); running++; peak = Math.max(peak, running); await delay(15); running--; order.push(`end:${id}`); return 15; };
  graph.add(action('short', { run: work('short') }));
  graph.add(action('long', { outputs: ['/tmp/clank-long.o'], run: work('long') }));
  graph.add(action('consumer', { inputs: ['/tmp/clank-long.o'], estimateMs: 100, run: work('consumer') }));
  const plan = graph.plan(); assert.equal(plan.nodes.get('long')?.criticalMs, 110);
  const result = await schedule(plan, policy(2), local());
  assert.equal(order[0], 'start:long'); assert.equal(peak, 2);
  assert.ok(order.indexOf('end:long') < order.indexOf('start:consumer'));
  assert.equal(result.actions, 3); assert.equal(result.peakActive, 2);
});

test('invalid graphs reject before execution', () => {
  const cycle = new BuildGraph(); cycle.add(action('a', { dependencies: ['b'] })); cycle.add(action('b', { dependencies: ['a'] })); assert.throws(() => cycle.plan(), /Cyclic/);
  const dup = new BuildGraph(); dup.add(action('a', { outputs: ['same'] })); dup.add(action('b', { outputs: ['same'] })); assert.throws(() => dup.plan(), /Multiple producers/);
  const missing = new BuildGraph(); missing.add(action('a', { dependencies: ['missing'] })); assert.throws(() => missing.plan(), /Unknown/);
});

test('memory, weighted CPU, and link pool reservations', async () => {
  const graph = new BuildGraph();
  for (let i = 0; i < 6; i++) graph.add(action(`c${i}`, { resources: { pool: 'compile', cpu: 1, memoryMiB: 256 }, run: async () => { await delay(8); } }));
  let links = 0, peakLinks = 0;
  for (let i = 0; i < 3; i++) graph.add(action(`l${i}`, { resources: { pool: 'link', cpu: 2, memoryMiB: 384 }, run: async () => { links++; peakLinks = Math.max(peakLinks, links); await delay(8); links--; } }));
  const result = await schedule(graph.plan(), policy(4, 640), local());
  assert.ok(result.peakReservedMiB <= 640); assert.ok(result.peakCpu <= 4); assert.equal(peakLinks, 1); assert.equal(result.actions, 9);
});

test('adaptive memory pressure and oversized solo fallback', async () => {
  const graph = new BuildGraph(); for (let i = 0; i < 3; i++) graph.add(action(`c${i}`, { run: async () => { await delay(5); } }));
  const p = resourcePolicy(4, { memoryMiB: 512, reserveMiB: 0 }, snap);
  const result = await schedule(graph.plan(), p, local(), { snapshot: () => ({ ...snap, availableMiB: 128 }) }); assert.equal(result.peakActive, 1);
  const huge = new BuildGraph(); huge.add(action('huge', { resources: { pool: 'link', cpu: 6, memoryMiB: 2048 } })); let warned = false;
  const report = await schedule(huge.plan(), policy(2, 128), local(), { warn: () => { warned = true; } }); assert.ok(warned); assert.equal(report.peakActive, 1); assert.equal(report.peakCpu, 2);
});

test('failure drains running work and never starts dependent/queued actions', async () => {
  const graph = new BuildGraph(); let drained = false, unwanted = false;
  graph.add(action('fail', { estimateMs: 500, run: async () => { await delay(5); throw new Error('test failure'); } }));
  graph.add(action('inflight', { estimateMs: 200, run: async () => { await delay(25); drained = true; } }));
  graph.add(action('queued', { run: async () => { unwanted = true; } }));
  graph.add(action('dependent', { dependencies: ['fail'], run: async () => { unwanted = true; } }));
  await assert.rejects(schedule(graph.plan(), policy(2), local()), /test failure/); assert.ok(drained); assert.equal(unwanted, false);
});

test('jobserver unsupported protocol uses only implicit slot', async () => {
  const server = openJobserver(true, { MAKEFLAGS: '--jobserver-auth=3,4' }, () => {});
  assert.equal(server.mode, 'serial'); const a = server.tryAcquire(); assert.ok(a); assert.equal(server.tryAcquire(), undefined); a.release(); assert.ok(server.tryAcquire()); server.close();
});

test('FIFO jobserver returns borrowed bytes including after failure', { skip: process.platform === 'win32' || spawnSync('mkfifo', ['--version']).error !== undefined }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clank-fifo-')); const path = join(dir, 'tokens');
  let fd: number | undefined;
  try {
    assert.equal(spawnSync('mkfifo', [path]).status, 0);
    fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK); writeSync(fd, Buffer.from('Z'));
    const server = openJobserver(true, { MAKEFLAGS: `--jobserver-auth=fifo:${path}` }, () => {}); assert.equal(server.mode, 'fifo');
    const graph = new BuildGraph(); graph.add(action('a', { run: async () => { await delay(10); throw new Error('fail'); } })); graph.add(action('b', { run: async () => { await delay(20); } }));
    await assert.rejects(schedule(graph.plan(), policy(4), server), /fail/); server.close();
    const token = Buffer.alloc(1); assert.equal(readSync(fd, token, 0, 1, null), 1); assert.equal(token.toString(), 'Z');
  } finally { if (fd !== undefined) closeSync(fd); await rm(dir, { recursive: true, force: true }); }
});

test('CLI scheduler options merge', () => {
  const result = parseCli(['--jobs', '8', '--link-jobs=2', '--compile-jobs', '4', '--memory-mib', '2048', '--no-adaptive']);
  assert.notEqual(result, 'help'); if (result === 'help') return;
  assert.equal(result.jobs, 8); assert.deepEqual(result.scheduler, { pools: { link: 2, compile: 4 }, memoryMiB: 2048, adaptive: false });
  assert.throws(() => parseCli(['--link-jobs', '0']), /Invalid/);
});

test('large DAG avoids recursive traversal and blocked-pool scans', async () => {
  const graph = new BuildGraph();
  const size = 10_000;
  for (let i = 0; i < size; i++) graph.add(action(`node:${i}`, { dependencies: i ? [`node:${i - 1}`] : [] }));
  const plan = graph.plan(); assert.equal(plan.nodes.get('node:0')?.criticalMs, size * 10);
  const report = await schedule(plan, policy(8), local()); assert.equal(report.actions, size);
});
