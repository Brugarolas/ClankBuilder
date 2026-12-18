import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { stableHash } from '../extended.ts';
import { parseDepfile } from './depfile.ts';
import type { BuildGenerator, BuildTask, GeneratorContext, TaskContext } from './types.ts';

export function generatorContext(generator: BuildGenerator, context: TaskContext): GeneratorContext {
  const tool = typeof generator.tool === 'object' && 'target' in generator.tool
    ? context.executables[generator.tool.target] : context.resolve(generator.tool);
  if (!tool) throw new Error(`Generator ${generator.name}: unknown executable target`);
  return { ...context, tool, inputs: generator.inputs.map(input => context.resolve(input)),
    outputs: generator.outputs.map(output => context.resolve(output)) };
}

export function generatorCommand(generator: BuildGenerator, context: TaskContext): string[] {
  const resolved = generatorContext(generator, context);
  // Literal arguments stay literal; only buildPath() values are resolved.
  const actual = typeof generator.args === 'function' ? generator.args(resolved) : generator.args.map(arg => typeof arg === 'string' ? arg : context.resolve(arg));
  if (actual.some(arg => typeof arg !== 'string')) throw new Error(`Generator ${generator.name}: argv must contain strings`);
  return [resolved.tool, ...actual];
}

export function createGeneratorTask(generator: BuildGenerator): BuildTask {
  if (!generator.outputs.length) throw new Error(`Generator ${generator.name} must declare outputs`);
  return {
    name: generator.name, phase: 'build', inputs: generator.inputs,
    outputs: [...generator.outputs, ...(generator.depfile ? [generator.depfile] : [])],
    dependencies: generator.dependencies, envInputs: generator.envInputs,
    cpuWeight: generator.cpuWeight, memoryMiB: generator.memoryMiB,
    version: stableHash(JSON.stringify({ ...generator, args: typeof generator.args === 'function' ? generator.args.toString() : generator.args })),
    signature: context => generatorCommand(generator, context),
    action: async context => {
      const resolved = generatorContext(generator, context);
      for (const output of [...resolved.outputs, ...(generator.depfile ? [context.resolve(generator.depfile)] : [])]) {
        await mkdir(dirname(output), { recursive: true });
      }
      await context.run(generatorCommand(generator, context));
      if (generator.depfile) context.trackInputs(parseDepfile(await readFile(context.resolve(generator.depfile), 'utf8'), context.rootDir));
    },
  };
}
