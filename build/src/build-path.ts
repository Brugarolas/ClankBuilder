import { isAbsolute, resolve, sep } from 'node:path';
import type { FileInput } from './types.ts';

export function resolveBuildPath(root: string, buildDir: string, input: FileInput): string {
  if (typeof input === 'string') return resolve(root, input);
  const path = input.path;
  if (input.kind !== 'build-path' || !path || isAbsolute(path) || /^[a-zA-Z]:/.test(path) || path.split(/[/\\]/).includes('..')) {
    throw new Error(`Invalid configuration-relative build path: ${path}`);
  }
  const result = resolve(buildDir, path);
  if (result !== buildDir && !result.startsWith(buildDir + sep)) throw new Error(`Build path escapes its configuration: ${path}`);
  return result;
}
