import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir, availableParallelism, cpus } from 'node:os';
import { WorkerPool } from '../src/scheduler/worker-pool.ts';
import { CommandError } from '../src/process.ts';
import { defaultJobs } from '../src/toolchains.ts';
import { parseCli } from '../cli.ts';

import { createTest } from './test-runner.ts';
const it = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(run: (root: string, pool: WorkerPool) => Promise<void>, count = 2): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'clank workers spaces '));
  const pool = new WorkerPool(count);
  try { await run(root, pool); }
  finally { await pool.close(); await rm(root, { recursive: true, force: true }); }
}
const command = (cwd: string, code: string) => ({ cwd, argv: [process.execPath, '-e', code] });
async function waitFor(path: string): Promise<void> {
  const deadline = Date.now() + 3000;
  for (;;) {
    try { await stat(path); return; } catch { if (Date.now() > deadline) throw new Error(`Missing ${path}`); }
    await delay(10);
  }
}

it('defaults to all available CPUs and exposes a separate PGO limit', () => {
  assert.equal(defaultJobs(), typeof availableParallelism === 'function' ? availableParallelism() : Math.max(1, cpus().length));
  const options = parseCli(['--jobs', '8', '--pgo-jobs', '3']);
  assert.notEqual(options, 'help');
  if (options !== 'help') assert.deepEqual(options.scheduler?.pools, { profile: 3 });
  assert.throws(() => parseCli(['--pgo-jobs', '0']), /Invalid/);
  assert.throws(() => new WorkerPool(0), /Invalid/);
});

it('real workers overlap native processes, preserve argv/env/cwd, and reuse a bounded pool', async () => {
  await fixture(async (root, pool) => {
    assert.equal(pool.report.workersCreated, 0);
    const pending = Array.from({ length: 6 }, (_, index) => {
      const code = `
        const fs = require('node:fs');
        fs.writeFileSync('${index}.ready', '');
        (async () => {
          const deadline = Date.now() + 3000;
          while (fs.readdirSync('.').filter(file => file.endsWith('.ready')).length < 2) {
            if (Date.now() > deadline) throw new Error('Commands did not overlap');
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          console.log(JSON.stringify({ value: process.env.CLANK_WORKER_TEST, arg: process.argv[1], cwd: fs.realpathSync('.') }));
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `;
      return pool.run({ cwd: root, argv: [process.execPath, '-e', code, 'a b;$(literal)'],
        env: { ...process.env, CLANK_WORKER_TEST: String(index) } });
    });
    const results = await Promise.all(pending);
    assert.equal(new Set(results.map(result => result.workerId)).size, 2);
    assert.equal(pool.report.workersCreated, 2);
    assert.equal(pool.report.peakActive, 2);
    assert.equal(pool.report.completedCommands, 6);
    for (const [index, result] of results.entries()) {
      const output = JSON.parse(result.stdout);
      assert.equal(output.value, String(index));
      assert.equal(output.arg, 'a b;$(literal)');
      assert.ok(output.cwd.endsWith(root.split(/[/\\]/).pop()!));
    }
    const lease = await pool.acquire();
    try {
      const first = await lease.run(command(root, 'console.log("preprocess")'));
      const second = await lease.run(command(root, 'console.log("compile")'));
      assert.equal(first.workerId, second.workerId);
      assert.equal(first.workerId, lease.id);
    } finally { lease.release(); }
  });
});

it('worker failures preserve CommandError diagnostics and do not poison subsequent commands', async () => {
  await fixture(async (root, pool) => {
    await assert.rejects(pool.run(command(root, 'console.log("out");console.error("err");process.exit(7)')), error => {
      assert.ok(error instanceof CommandError);
      assert.equal(error.exitCode, 7);
      assert.equal(error.stdout.trim(), 'out');
      assert.equal(error.stderr.trim(), 'err');
      return true;
    });
    await assert.rejects(pool.run({ cwd: root, argv: [join(root, 'missing-tool')] }), /ENOENT|not found/i);
    assert.equal((await pool.run(command(root, 'console.log("ok")'))).stdout.trim(), 'ok');
    assert.equal(pool.report.failedCommands, 2);
  }, 1);
});

it('queued cancellation removes work; close drains accepted commands and rejects new work', async () => {
  await fixture(async (root, pool) => {
    const held = await pool.acquire();
    const controller = new AbortController();
    const waiting = assert.rejects(pool.run(command(root, 'process.exit(9)'), { signal: controller.signal }), { name: 'AbortError' });
    controller.abort(); await waiting;
    held.release();
    const commands = [pool.run(command(root, 'console.log(1)')), pool.run(command(root, 'console.log(2)'))];
    const closed = pool.close();
    assert.deepEqual((await Promise.all(commands)).map(result => result.stdout.trim()), ['1', '2']);
    await closed;
    await assert.rejects(pool.acquire(), /closed/);
    assert.equal(pool.report.completedCommands, 2);
  }, 1);
});

it('timeouts and active cancellation wait for child shutdown before releasing the worker', async () => {
  await fixture(async (root, pool) => {
    await assert.rejects(pool.run({ ...command(root, 'setTimeout(()=>{},10000)'), timeoutMs: 75 }), { name: 'TimeoutError' });
    const controller = new AbortController();
    const running = pool.run(command(root, `
      require('node:fs').writeFileSync('running', String(process.pid));
      setTimeout(()=>require('node:fs').writeFileSync('late','incorrect'), 1000);
    `), { signal: controller.signal });
    const rejected = assert.rejects(running, { name: 'AbortError' });
    await waitFor(join(root, 'running'));
    controller.abort(); await rejected;
    const pid = Number(await readFile(join(root, 'running'), 'utf8'));
    assert.throws(() => process.kill(pid, 0));
    await assert.rejects(stat(join(root, 'late')));
    assert.equal((await pool.run(command(root, 'console.log("recovered")'))).stdout.trim(), 'recovered');
  }, 1);
});
