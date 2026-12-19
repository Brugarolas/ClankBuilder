import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ProjectBuilder, { sourceTree, buildPath, detectToolchain } from '../index.ts';
import { runProcess } from '../src/process.ts';
import { zigFileReferences } from '../src/zig.ts';
import { createTest } from './test-runner.ts';
const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));
const haveZig = (() => { try { detectToolchain('zig'); return true; } catch { return false; } })();

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'clank mixed zig '));
  await mkdir(join(root, 'nested'));
  const files = {
    'main.c': '#include <stdio.h>\nint zig_answer(void); int main(void) { printf("%d\\n", zig_answer()); return 0; }\n',
    'support.c': 'int from_c(void) { return 5; }\n',
    'support.cpp': '#include <vector>\nextern "C" int from_cpp() { std::vector<int> v{2, 3}; return v[0] + v[1]; }\n',
    'math.zig': 'const data = @import("nested/value.zig");\nextern fn from_c() c_int;\nextern fn from_cpp() c_int;\nexport fn zig_answer() c_int { return from_c() + from_cpp() + data.value + @as(c_int, @embedFile("number.txt")[0] - \'0\'); }\n',
    'nested/value.zig': 'pub const value: c_int = 25;\n',
    'other.zig': 'export fn independent() c_int { return 1; }\n',
    'number.txt': '7\n',
  };
  for (const [file, content] of Object.entries(files)) await writeFile(join(root, file), content);
  const builder = new ProjectBuilder({ rootDir: root, cpuFeatures: false, jobs: 2, profile: 'release', scheduler: { adaptive: false } });
  builder.addStaticLibrary('mixed', { sources: ['math.zig', 'other.zig', 'support.c', 'support.cpp'] });
  builder.addExecutable('app', { sources: ['main.c'], dependencies: ['mixed'] });
  return { root, builder };
}

test('Zig reference discovery handles comments, strings, escapes and computed inputs', () => {
  const references = zigFileReferences(`
// @import("ignored.zig")
const text = "@embedFile(\\\"ignored\\\")";
const char = '"';
const raw =
  \\\\@import("ignored.zig")
;
const a = @import("std");
const b = @import("nested/value.zig");
const c = @embedFile("data\\x20file.txt");
const d = @embedFile(prefix ++ "/value.txt");
`);
  assert.deepEqual(references.files, [{ path: 'nested/value.zig', imported: true }, { path: 'data file.txt', imported: false }]);
  assert.equal(references.computed, true);
});

test('C, C++ and Zig share a target and link through a static dependency with incremental imports/resources', { skip: !haveZig }, async t => {
  const { root, builder } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const cold = await builder.build();
  assert.equal(cold.compiled, 5);
  assert.equal((await runProcess([cold.outputs.app], { cwd: root })).stdout.trim(), '42');
  const warm = await builder.build();
  assert.equal(warm.compiled, 0);
  assert.equal(warm.linked, 0);
  assert.equal(warm.workers?.completedCommands, 0);
  const commands = JSON.parse(await readFile(join(cold.buildDir, 'compile_commands.json'), 'utf8')) as { file: string; arguments: string[] }[];
  const command = commands.find(entry => entry.file.endsWith('/math.zig'))!;
  assert.equal(command.arguments[1], 'build-obj');
  assert(command.arguments.includes('-j1'));
  assert(!command.arguments.includes('-std=c11'));
  await writeFile(join(root, 'nested/value.zig'), 'pub const value: c_int = 26;\n');
  const changedImport = await builder.build();
  assert.equal(changedImport.compiled, 1);
  assert.equal((await runProcess([changedImport.outputs.app], { cwd: root })).stdout.trim(), '43');
  await writeFile(join(root, 'number.txt'), '8\n');
  const changedResource = await builder.build();
  assert.equal(changedResource.compiled, 1);
  assert.equal((await runProcess([changedResource.outputs.app], { cwd: root })).stdout.trim(), '44');
  assert.equal((await builder.build()).workers?.completedCommands, 0);
});

test('a Zig main links with C in the same executable and Zig exports work in shared libraries', { skip: !haveZig }, async t => {
  const { root } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'zig-main.zig'), 'extern fn from_c() c_int;\npub fn main() void { if (from_c() != 5) @panic("wrong C result"); }\n');
  const builder = new ProjectBuilder({ rootDir: root, cpuFeatures: false, jobs: 2, profile: 'release', scheduler: { adaptive: false } });
  builder.addExecutable('zig-main', { sources: ['zig-main.zig', 'support.c'] });
  builder.addSharedLibrary('shared', { sources: ['math.zig', 'support.c', 'support.cpp'] });
  builder.addExecutable('shared-main', { sources: ['main.c'], dependencies: ['shared'] });
  const built = await builder.build();
  await runProcess([built.outputs['zig-main']], { cwd: root });
  assert.equal((await runProcess([built.outputs['shared-main']], { cwd: root })).stdout.trim(), '42');
  assert.equal((await builder.build()).workers?.completedCommands, 0);
});

test('generated Zig sources and explicit computed-resource dependencies share the build graph', { skip: !haveZig }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'clank generated zig '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.c'), 'int answer(void); int main(void) { return answer() != 42; }\n');
  const builder = new ProjectBuilder({ rootDir: root, cpuFeatures: false, profile: 'release', jobs: 2, scheduler: { adaptive: false } });
  builder.addTask({ name: 'generate', phase: 'build', inputs: [], outputs: [buildPath('generated/math.zig'), buildPath('generated/config.zig'), buildPath('generated/value.txt')],
    async action(ctx) {
      await mkdir(ctx.resolve(buildPath('generated')), { recursive: true });
      await writeFile(ctx.resolve(buildPath('generated/math.zig')), 'const config = @import("configuration");\nexport fn answer() c_int { return config.value + 40; }\n');
      await writeFile(ctx.resolve(buildPath('generated/config.zig')), 'const name = "value.txt";\npub const value = @as(c_int, @embedFile(name)[0]) - \'0\';\n');
      await writeFile(ctx.resolve(buildPath('generated/value.txt')), '2');
    } });
  builder.addExecutable('app', { sources: ['main.c', buildPath('generated/math.zig')],
    zigModules: { configuration: buildPath('generated/config.zig') },
    zigInputs: [buildPath('generated/value.txt')], tasks: ['generate'] });
  const built = await builder.build();
  await runProcess([built.outputs.app], { cwd: root });
  assert.equal((await builder.build()).workers?.completedCommands, 0);
});

test('sourceTree discovers Zig roots and invalid Zig cannot link stale outputs', { skip: !haveZig }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'clank zig errors '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  const file = join(root, 'src/root.zig');
  await writeFile(file, 'export fn answer() c_int { return 42; }\n');
  const builder = new ProjectBuilder({ rootDir: root, cpuFeatures: false, profile: 'release', jobs: 2 });
  builder.addStaticLibrary('lib', { sources: [sourceTree('src')], zigFlags: ['-O', 'ReleaseSafe'] });
  const first = await builder.build();
  assert.equal(first.compiled, 1);
  await writeFile(file, 'export fn answer() c_int { return missing_symbol; }\n');
  await assert.rejects(() => builder.build(), /Command failed/);
  await writeFile(file, 'export fn answer() c_int { return 43; }\n');
  assert.equal((await builder.build()).compiled, 1);
});

test('mixed Zig/C archives cross-compile for all six supported OS/architecture pairs', { skip: !haveZig }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'clank zig cross '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'math.zig'), 'export fn zig_answer() c_int { return 42; }\n');
  await writeFile(join(root, 'math.c'), 'int from_c(void) { return 5; }\n');
  const builder = new ProjectBuilder({ rootDir: root, cpuFeatures: false, profile: 'release', jobs: 2, scheduler: { adaptive: false } });
  builder.addStaticLibrary('mixed', { sources: ['math.zig', 'math.c'] });
  for (const triple of ['x86_64-linux-musl', 'aarch64-linux-musl', 'x86_64-macos', 'aarch64-macos', 'x86_64-windows-gnu', 'aarch64-windows-gnu']) builder.addCrossTarget(triple);
  const built = await builder.build();
  assert.equal(built.compiled, 12);
  for (const result of Object.values(built.crossTargets!)) {
    assert.equal((await readFile(result.outputs.mixed)).subarray(0, 8).toString(), '!<arch>\n');
  }
  assert.equal((await builder.build()).workers?.completedCommands, 0);
});
