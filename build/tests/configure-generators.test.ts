import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import ProjectBuilder, { buildPath, renderConfigureHeader, detectToolchain } from '../index.ts';
import { createTest } from './test-runner.ts';
const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));
function available(name: 'auto' | 'zig'): boolean { try { detectToolchain(name); return true; } catch { return false; } }

test('configure headers render booleans, absent values and LLVM templates', () => {
  assert.equal(renderConfigureHeader({ YES: true, NO: false, ZERO: 0, NAME: 'value' },
    '#cmakedefine YES\n#cmakedefine NO\n#cmakedefine01 ZERO\n#define NAME "@NAME@"\n'),
    '#define YES\n/* #undef NO */\n#define ZERO 0\n#define NAME "value"\n');
  assert.match(renderConfigureHeader({ SIZE: 8, BOOL: false, ABSENT: undefined }), /#define SIZE 8/);
  assert.match(renderConfigureHeader({ ABSENT: undefined }), /#undef ABSENT/);
  assert.equal(renderConfigureHeader({ VERSION: 19 }, '#define VERSION ${VERSION}\n'), '#define VERSION 19\n');
  assert.throws(() => buildPath('../outside.h'), /inside/);
  assert.throws(() => renderConfigureHeader({ 'INVALID-NAME': true }), /Invalid/);
});

test('compiler checks cache positive/negative results, track discovered headers and never rerun on warm builds', { skip: !available('auto') }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'clank configure '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'local.h'), 'struct local_type { char data[3]; };\n');
  await writeFile(join(root, 'config.h.in'), '#cmakedefine01 HAVE_STDINT\n#cmakedefine01 OPTIONAL\n#define LOCAL_SIZE @LOCAL_SIZE@\n');
  await writeFile(join(root, 'main.c'), '#include <config.h>\n#include "local.h"\n_Static_assert(HAVE_STDINT, "stdint");\n_Static_assert(sizeof(struct local_type)==LOCAL_SIZE,"size");\nint main(void) { return OPTIONAL; }\n');
  const samples: { executed: number; cached: number }[] = [];
  const builder = new ProjectBuilder({ rootDir: root, cpuFeatures: false, jobs: 2, includeDirs: [buildPath('include')] });
  builder.addConfigureHeader({ name: 'config', output: buildPath('include/config.h'), template: 'config.h.in',
    async configure(checks) {
      const HAVE_STDINT = await checks.hasHeader('stdint.h');
      assert.equal(await checks.hasFunction('puts', { headers: ['stdio.h'] }), true);
      assert.equal(await checks.hasFunction('clank_missing_function_157'), false);
      assert.equal(await checks.hasType('clank_missing_type_157'), false);
      assert.equal(await checks.hasFlag('-fclank-missing-flag-157'), false);
      assert.equal(await checks.hasLibrary('clank_missing_library_157'), false);
      const OPTIONAL = await checks.hasHeader('optional.h');
      const LOCAL_SIZE = await checks.sizeofType('struct local_type', { headers: ['local.h'] });
      samples.push(checks.statistics);
      return { HAVE_STDINT, OPTIONAL, LOCAL_SIZE };
    } });
  builder.addExecutable('app', { sources: ['main.c'], tasks: ['config'] });
  const first = await builder.build();
  assert.ok(samples[0].executed > 0);
  assert.equal(spawnSync(first.outputs.app).status, 0);
  const warm = await builder.build();
  assert.equal(warm.compiled, 0); assert.equal(warm.workers!.completedCommands, 0);
  assert.equal(samples.length, 1);
  await writeFile(join(root, 'config.h.in'), '/* template change */\n' + await readFile(join(root, 'config.h.in'), 'utf8'));
  await builder.build();
  assert.equal(samples[1].executed, 0); assert.ok(samples[1].cached > 0);
  await writeFile(join(root, 'local.h'), 'struct local_type { char data[7]; };\n');
  await writeFile(join(root, 'optional.h'), '/* newly available */\n');
  const changed = await builder.build();
  assert.ok(samples[2].executed > 0);
  assert.equal(spawnSync(changed.outputs.app).status, 1);
  assert.match(await readFile(join(changed.buildDir, 'include/config.h'), 'utf8'), /#define LOCAL_SIZE 7/);
});

test('native generators build with libraries/configuration, generate cross sources and track depfiles', { skip: !available('auto') || !available('zig') }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'clank-host-generator-'));
  const zigCache = await mkdtemp(join(tmpdir(), 'clank-host-zig-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(zigCache, { recursive: true, force: true }));
  const previous = process.env.ZIG_GLOBAL_CACHE_DIR; process.env.ZIG_GLOBAL_CACHE_DIR = zigCache;
  try {
    await writeFile(join(root, 'schema.txt'), '4'); await writeFile(join(root, 'extra.txt'), '2');
    await writeFile(join(root, 'format.c'), 'int format_value(int n) { return n+1; }\n');
    await writeFile(join(root, 'generator.c'), `
#include <stdio.h>
#include <host_config.h>
int format_value(int);
static void escaped(FILE *f,const char *s) { for(;*s;s++) { if(*s==' '||*s=='\\\\'||*s==':'||*s=='#') fputc('\\\\',f); fputc(*s,f); } }
int main(int argc,char **argv) {
  if(argc!=4 || POINTER_BYTES!=sizeof(void*)) return 1;
  FILE *in=fopen(argv[1],"r"); if(!in) return 2; int n=fgetc(in)-'0'; fclose(in);
  in=fopen("extra.txt","r"); if(!in) return 3; n+=fgetc(in)-'0'; fclose(in);
  FILE *out=fopen(argv[2],"w"); if(!out) return 4;
  fprintf(out,"int generated(void) { return %d; }\\n",format_value(n)); fclose(out);
  out=fopen(argv[3],"w"); if(!out) return 5;
  escaped(out,argv[2]); fputs(": ",out); escaped(out,argv[1]); fputs(" extra.txt\\n",out); fclose(out); return 0;
}`);
    await writeFile(join(root, 'main.c'), '#include <target_config.h>\n_Static_assert(POINTER_BYTES==8,"target pointer");\nint generated(void); int answer(void) { return generated(); }\n');
    const builder = new ProjectBuilder({ rootDir: root, cpuFeatures: false, jobs: 2, includeDirs: [buildPath('include')] });
    builder.addConfigureHeader({ name: 'host-config', output: buildPath('include/host_config.h'),
      configure: async checks => ({ POINTER_BYTES: await checks.sizeofType('void *') }) });
    builder.addConfigureHeader({ name: 'target-config', output: buildPath('include/target_config.h'),
      configure: async checks => ({ POINTER_BYTES: await checks.sizeofType('void *') }) });
    builder.addStaticLibrary('format', { sources: ['format.c'] });
    builder.addHostExecutable('generator', { sources: ['generator.c'], dependencies: ['format'], tasks: ['host-config'] });
    builder.addGenerator({ name: 'generate', tool: { target: 'generator' }, inputs: ['schema.txt'],
      outputs: [buildPath('generated/value.c')], depfile: buildPath('generated/value.d'),
      args: context => [context.inputs[0], context.outputs[0], context.resolve(buildPath('generated/value.d'))] });
    builder.addStaticLibrary('core', { sources: ['main.c', buildPath('generated/value.c')], tasks: ['target-config', 'generate'] });
    builder.addCrossTarget('x86_64-linux-musl'); builder.addCrossTarget('aarch64-linux-musl');
    const first = await builder.build({ only: ['core'] });
    assert.ok(first.hostTools!.generator);
    for (const result of Object.values(first.crossTargets!)) {
      assert.match(await readFile(join(result.buildDir, 'generated/value.c'), 'utf8'), /return 7/);
    }
    const warm = await builder.build({ only: ['core'] });
    assert.equal(warm.compiled, 0); assert.equal(warm.linked, 0); assert.equal(warm.workers!.completedCommands, 0);
    await writeFile(join(root, 'extra.txt'), '5');
    const changed = await builder.build({ only: ['core'] });
    assert.equal(changed.compiled, 2);
    for (const result of Object.values(changed.crossTargets!)) {
      assert.match(await readFile(join(result.buildDir, 'generated/value.c'), 'utf8'), /return 10/);
    }
    await builder.clean();
    await assert.rejects(readFile(first.hostTools!.generator));
  } finally { if (previous === undefined) delete process.env.ZIG_GLOBAL_CACHE_DIR; else process.env.ZIG_GLOBAL_CACHE_DIR = previous; }
});

test('generator cycles and foreign executable tools fail before commands run', { skip: !available('zig') }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'clank-generator-validation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src')); await writeFile(join(root, 'src/main.c'), 'int main(void) { return 0; }');
  const foreign = new ProjectBuilder({ rootDir: root, cpuFeatures: false });
  foreign.addExecutable('tool', { sources: ['src/main.c'] });
  foreign.addGenerator({ name: 'gen', tool: { target: 'tool' }, args: [], inputs: [], outputs: [buildPath('value.h')] });
  foreign.addExecutable('app', { sources: ['src/main.c'], tasks: ['gen'] });
  foreign.addCrossTarget(process.platform === 'win32' ? 'aarch64-linux-musl' : 'x86_64-windows-gnu');
  await assert.rejects(foreign.build({ dryRun: true, only: ['app'] }), /native executable/);
  const cyclic = new ProjectBuilder({ rootDir: root, cpuFeatures: false, toolchain: 'zig' });
  cyclic.addExecutable('tool', { sources: ['src/main.c'], tasks: ['gen'] });
  cyclic.addGenerator({ name: 'gen', tool: { target: 'tool' }, args: [], inputs: [], outputs: [buildPath('cycle.h')] });
  await assert.rejects(cyclic.build({ dryRun: true, only: ['tool'] }), /Cyclic/);
  const invalidPhase = new ProjectBuilder({ rootDir: root, cpuFeatures: false, toolchain: 'zig' });
  invalidPhase.addTask({ name: 'late', phase: 'build', outputs: [buildPath('late.h')], action() {} });
  invalidPhase.addTask({ name: 'early', inputs: [buildPath('late.h')], outputs: [buildPath('early.h')], action() {} });
  invalidPhase.addExecutable('app', { sources: ['src/main.c'], tasks: ['early'] });
  await assert.rejects(invalidPhase.build({ dryRun: true }), /Prepare task.*build-phase/);
});

test('sources generated at the configuration root ignore compiler bookkeeping and track callback argv', { skip: !available('auto') }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'clank-generated-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let value = 1;
  const builder = new ProjectBuilder({ rootDir: root, cpuFeatures: false, jobs: 2 });
  builder.addGenerator({ name: 'generate', tool: process.execPath, inputs: [], outputs: [buildPath('generated.c')],
    args: context => ['-e', `require('node:fs').writeFileSync(process.argv[1], ${JSON.stringify(`int generated(void) { return ${value}; }`)})`, context.outputs[0]] });
  builder.addStaticLibrary('core', { sources: [buildPath('generated.c')], tasks: ['generate'] });
  const first = await builder.build();
  assert.equal(first.compiled, 1);
  const warm = await builder.build();
  assert.equal(warm.compiled, 0); assert.equal(warm.workers!.completedCommands, 0);
  value = 2;
  const changed = await builder.build();
  assert.equal(changed.compiled, 1);
  assert.match(await readFile(join(changed.buildDir, 'generated.c'), 'utf8'), /return 2/);
});
