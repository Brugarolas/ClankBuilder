import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CommandError, runProcess } from './process.ts';

export interface BinaryCheck {
  readonly name: string;
  readonly args: readonly string[];
  /** Defaults to the validation root. */
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: readonly RegExp[];
  readonly stderr?: readonly RegExp[];
  /** Optional additional combined stdout/stderr log, relative to logsDir. */
  readonly logFile?: string;
}

export interface BinaryCheckResult {
  readonly test: string;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

export interface BinaryValidationOptions {
  readonly executable: string;
  readonly checks: readonly BinaryCheck[];
  readonly rootDir: string;
  readonly logsDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

/** Run every check with captured diagnostics, write tests.json even on failure, then reject failures. */
export async function validateBinary(options: BinaryValidationOptions): Promise<readonly BinaryCheckResult[]> {
  if (!options.checks.length) throw new Error('Binary validation requires at least one check');
  await mkdir(options.logsDir, { recursive: true });
  const results: BinaryCheckResult[] = [];
  try {
    for (const check of options.checks) {
      console.log(`Test ${check.name}`);
      let code: number | null = null, stdout = '', stderr = '', error: string | undefined;
      try {
        const run = await runProcess([options.executable, ...check.args], {
          cwd: resolve(options.rootDir, check.cwd ?? '.'),
          env: { ...(options.env ?? process.env), ...check.env }, timeoutMs: options.timeoutMs ?? 180_000,
        });
        ({ code, stdout, stderr } = run);
        for (const [stream, patterns] of [[stdout, check.stdout], [stderr, check.stderr]] as const) {
          for (const pattern of patterns ?? []) {
            // A caller may reuse a regex with /g or /y across checks.
            if (!new RegExp(pattern.source, pattern.flags).test(stream)) throw new Error(`Missing expected output: ${pattern}`);
          }
        }
      } catch (failure) {
        if (failure instanceof CommandError) ({ exitCode: code, stdout, stderr } = failure);
        error = failure instanceof Error ? failure.message : String(failure);
      }
      results.push({ test: check.name, code, stdout, stderr, ...(error ? { error } : {}) });
      if (check.logFile) {
        if (!/^[\w.-]+$/.test(check.logFile)) throw new Error(`Invalid validation log filename: ${check.logFile}`);
        await writeFile(join(options.logsDir, check.logFile), stdout + stderr);
      }
      if (error) {
        const status = code === null ? 'signal, timeout or launch error' : `${code} / 0x${(code >>> 0).toString(16).padStart(8, '0')}`;
        const detail = code !== null && (code >>> 0) === 0xc00000fd ? ' (STATUS_STACK_OVERFLOW)' : '';
        console.error(`FAIL ${check.name}: ${status}${detail}\n${error}`);
      }
    }
  } finally {
    await writeFile(join(options.logsDir, 'tests.json'), JSON.stringify(results, null, 2) + '\n');
  }
  const failures = results.filter(result => result.error);
  if (failures.length) throw new Error(`Binary validation failures: ${failures.map(result => result.test).join(', ')}`);
  return results;
}
