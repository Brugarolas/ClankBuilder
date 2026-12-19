import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ProjectBuilder, { detectToolchain, collectFiles, type ToolchainName } from '../index.ts';

import { createTest } from './test-runner.ts';
const test = createTest(process.versions.bun ? require('bun:test') : await import('node:test'));
const compilers: ToolchainName[] = process.platform === 'win32' ? ['mingw', 'clang-mingw'] : ['gcc', 'clang'];
for (const toolchain of compilers) {
  let available = true;
  try { detectToolchain(toolchain); } catch { available = false; }
  test(`${toolchain}: PGO runs four inputs concurrently, reuses workers and merges isolated profiles`, { skip: !available }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'clank parallel pgo ')));
    try {
      await writeFile(join(root, 'helper.c'), 'int work(int n) { int sum=0; for(int i=0;i<100+n;i++) sum+=i%7; return sum; }');
      await writeFile(join(root, 'main.c'), `
#include <stdio.h>
#ifdef _WIN32
#include <windows.h>
#define WAIT() Sleep(5)
#else
#include <unistd.h>
#define WAIT() usleep(5000)
#endif
int work(int);
int main(int argc, char **argv) {
  if(argc!=2) return 1;
  FILE *input=fopen(argv[1], "r"); if(!input) return 2;
  int index=fgetc(input)-'0'; fclose(input);
  char path[40]; snprintf(path,sizeof(path),"started-%d",index);
  FILE *marker=fopen(path,"w"); if(!marker) return 3;
  fputs("started",marker); fclose(marker);
  int ready=0;
  for(int attempt=0;attempt<1000;attempt++) {
    ready=0;
    for(int i=0;i<4;i++) {
      snprintf(path,sizeof(path),"started-%d",i);
      marker=fopen(path,"r"); if(marker) {ready++; fclose(marker);}
    }
    if(ready==4) break;
    WAIT();
  }
  if(ready!=4) return 4; /* A serial implementation cannot pass this barrier. */
  printf("%d:%d\\n",index,work(index)); return 0;
}`);
      const inputs = Array.from({ length: 6 }, (_, index) => `input-${index}.data`);
      await Promise.all(inputs.map((file, index) => writeFile(join(root, file), String(index))));
      const builder = new ProjectBuilder({ rootDir: root, toolchain, profile: 'release', jobs: 4,
        scheduler: { adaptive: false, memoryMiB: 4096, jobserver: false } });
      builder.addExecutable('app', { sources: ['main.c', 'helper.c'] });
      builder.setPGO(true).setPGOTraining(inputs, { timeoutMs: 8000 });
      const result = await builder.build();
      assert.equal(result.pgo!.inputs, 6);
      assert.equal(result.pgo!.training.peakActive, 4);
      assert.equal(result.workers!.peakActive, 4);
      assert.equal(result.workers!.workersCreated, 4);
      assert.equal(result.compiled, 4);
      if (toolchain === 'gcc' || toolchain === 'mingw') {
        assert.equal(result.pgo!.merging!.actions, 3);
        assert.equal(result.pgo!.merging!.peakActive, 2);
        assert.equal((await collectFiles(result.buildDir, '.gcda')).length, 2);
      } else {
        assert.equal((await collectFiles(result.cacheDir!, '.profraw')).length, 6);
        assert.equal((await collectFiles(result.cacheDir!, '.profdata')).length, 1);
      }
      const warm = await builder.build({ pgo: 'use' });
      assert.equal(warm.compiled, 0);
      assert.equal(warm.workers!.workersCreated, 0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}
