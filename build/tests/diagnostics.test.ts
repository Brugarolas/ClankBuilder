import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CommandError, runProcess } from '../src/process.ts';
import { WorkerPool } from '../src/scheduler/worker-pool.ts';
import { BuildGraph } from '../src/graph/build-graph.ts';
import { resourcePolicy } from '../src/scheduler/resources.ts';
import { schedule } from '../src/scheduler/scheduler.ts';
import { openJobserver } from '../src/scheduler/jobserver.ts';
import { detectToolchain } from '../src/toolchains.ts';
import type { ToolchainName } from '../src/types.ts';
import { createTest } from './test-runner.ts';

const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));

test('a stderr warning cannot hide a compiler error written to stdout', () => {
  const error = new CommandError(['compiler', 'source with spaces.c'], process.cwd(), 7,
    'source.c:1: error: CLANK_STDOUT_DIAGNOSTIC', 'compiler: warning on stderr\n');
  assert.match(error.message, /CLANK_STDOUT_DIAGNOSTIC\ncompiler: warning on stderr/);
  assert.match(error.message, /exit 7/);
  assert.match(error.message, /"source with spaces.c"/);
});

test('direct processes and worker failures preserve large UTF-8 output on both channels', async () => {
  const pool = new WorkerPool(1);
  const stdout = 'á'.repeat(64_000) + '\nCLANK_STDOUT_END\n';
  const stderr = 'é'.repeat(64_000) + '\nCLANK_STDERR_END\n';
  const argv = [process.execPath, '-e', `
    process.stdout.write('á'.repeat(64000) + '\\nCLANK_STDOUT_END\\n');
    process.stderr.write('é'.repeat(64000) + '\\nCLANK_STDERR_END\\n');
    process.exitCode = 7;
  `];
  try {
    for (const run of [() => runProcess(argv, { cwd: process.cwd() }),
      () => pool.run({ argv, cwd: process.cwd() })]) {
      await assert.rejects(run, error => {
        assert.ok(error instanceof CommandError);
        assert.equal(error.stdout, stdout);
        assert.equal(error.stderr, stderr);
        assert.ok(error.message.includes(stdout));
        assert.ok(error.message.includes(stderr));
        assert.equal(error.exitCode, 7);
        return true;
      });
    }
  } finally { await pool.close(); }
});

test('parallel failures retain every diagnostic while queued work remains stopped', async () => {
  const graph = new BuildGraph();
  const errors = ['FIRST', 'SECOND'].map(marker => new CommandError(['compiler', `${marker}.c`],
    process.cwd(), 1, `${marker}_STDOUT\n`, `${marker}_STDERR\n`));
  let queued = false;
  for (const [index, error] of errors.entries()) graph.add({
    id: `failure:${index}`, label: `failure:${index}`, kind: 'compile', inputs: [], outputs: [], dependencies: [],
    resources: { pool: 'compile', cpu: 1, memoryMiB: 512 }, estimateMs: 100,
    run: async () => { await delay(5 + index * 5); throw error; },
  });
  graph.add({ id: 'queued', label: 'queued', kind: 'compile', inputs: [], outputs: [], dependencies: [],
    resources: { pool: 'compile', cpu: 1, memoryMiB: 512 }, estimateMs: 1,
    run: async () => { queued = true; },
  });
  const server = openJobserver(false, {}, () => {});
  try {
    await assert.rejects(schedule(graph.plan(), resourcePolicy(2, { adaptive: false, memoryMiB: 4096 }), server), error => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, errors);
      for (const failure of errors) assert.ok(error.message.includes(failure.message));
      return true;
    });
    assert.equal(queued, false);
  } finally { server.close(); }
});

test('a single compiler failure preserves the original CommandError object', async () => {
  const error = new CommandError(['compiler'], process.cwd(), 1, '', 'CLANK_SINGLE_FAILURE\n');
  const graph = new BuildGraph();
  graph.add({ id: 'single', label: 'single', kind: 'compile', inputs: [], outputs: [], dependencies: [],
    resources: { pool: 'compile', cpu: 1, memoryMiB: 512 }, estimateMs: 1,
    run: async () => { throw error; },
  });
  const server = openJobserver(false, {}, () => {});
  try {
    await assert.rejects(schedule(graph.plan(), resourcePolicy(1, { adaptive: false }), server), failure => failure === error);
  } finally { server.close(); }
});

let compiler: ToolchainName | undefined;
for (const name of ['clang', 'gcc', 'msvc'] as const) {
  try { detectToolchain(name); compiler = name; break; } catch { /* Try the next native compiler. */ }
}
test('CLI displays native preprocessing, parallel compilation and linker errors without verbose mode', { skip: !compiler }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clank visible diagnostics '));
  try {
    const script = join(root, 'build.mjs');
    const module = new URL('../index.ts', import.meta.url).href;
    await writeFile(script, `
import ProjectBuilder, { runBuildCli } from ${JSON.stringify(module)};
const builder = new ProjectBuilder({ rootDir: ${JSON.stringify(root)}, toolchain: ${JSON.stringify(compiler)},
  jobs: 2, cpuFeatures: false, scheduler: { adaptive: false, jobserver: false } });
builder.addExecutable('app', { sources: ['a.c', 'b.c', 'main.c'] });
await runBuildCli(builder, 'app').catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
`);
    await writeFile(join(root, 'main.c'), 'int a(void); int b(void); int main(void) { return a() + b(); }');
    for (const stage of ['preprocess', 'compile', 'link']) {
      for (const [name, marker] of [['a', 'CLANK_DIAGNOSTIC_A'], ['b', 'CLANK_DIAGNOSTIC_B']]) {
        const source = stage === 'preprocess' ? `#error ${marker}\n` : stage === 'compile'
          ? `int ${name}(void) { return ${marker}; }\n`
          : `int ${marker}(void); int ${name}(void) { return ${marker}(); }\n`;
        await writeFile(join(root, `${name}.c`), source);
      }
      for (const args of [[], ['--verbose']]) await assert.rejects(
        runProcess([process.execPath, '--experimental-strip-types', script, ...args], { cwd: root }), error => {
          assert.ok(error instanceof CommandError);
          assert.equal(error.exitCode, 1);
          assert.match(error.stderr, /CLANK_DIAGNOSTIC_A/, stage);
          assert.match(error.stderr, /CLANK_DIAGNOSTIC_B/, stage);
          assert.doesNotMatch(error.stdout, /Build complete/);
          return true;
        });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
