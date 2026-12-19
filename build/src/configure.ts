import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { stableHash } from '../extended.ts';
import { ContentFingerprints, parseDepfile, parseMsvcIncludes, validFile } from './depfile.ts';
import { IncludeState, parseIncludeSearch } from './include-state.ts';
import { CommandError } from './process.ts';
import { isSubPath } from './sources.ts';
import type { BuildTask, Definition, Definitions, FileInput, ProcessResult, TaskContext } from './types.ts';

export type ConfigurationValues = Readonly<Record<string, Definition | undefined>>;
export interface CompilerCheckOptions {
  readonly language?: 'c' | 'cxx';
  readonly headers?: readonly string[];
  readonly flags?: readonly string[];
  readonly includeDirs?: readonly FileInput[];
  readonly defines?: Definitions;
  readonly libraries?: readonly string[];
  readonly inputs?: readonly FileInput[];
}
export interface ConfigureHeaderOptions extends CompilerCheckOptions {
  readonly name: string;
  readonly output: FileInput;
  readonly template?: FileInput;
  readonly configure: (checks: CompilerChecks, context: TaskContext) => ConfigurationValues | Promise<ConfigurationValues>;
  readonly dependencies?: readonly string[];
  readonly envInputs?: readonly string[];
  readonly version?: string;
  readonly phase?: 'prepare' | 'build';
}
interface ProbeRecord {
  version: 1; success: boolean; dependencies: string[]; fingerprint: string;
  searchPaths: string[]; searchFingerprint: string;
}

async function atomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, text); await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
}
function includes(headers: readonly string[] = []): string {
  return headers.map(header => `#include ${/^[<"]/.test(header) ? header : `<${header}>`}`).join('\n') + '\n';
}

/** Compile/link probes never execute destination binaries, so they also work when crossing. */
export class CompilerChecks {
  private tail: Promise<unknown>;
  private readonly hash: ContentFingerprints;
  private readonly search: IncludeState;
  private executed = 0;
  private cached = 0;
  private readonly context: TaskContext;
  private readonly defaults: CompilerCheckOptions;
  constructor(context: TaskContext, defaults: CompilerCheckOptions = {}) {
    this.tail = Promise.resolve(); this.hash = new ContentFingerprints();
    this.context = context; this.defaults = defaults;
    this.search = new IncludeState(new Set([context.outputBase, context.cacheBase]));
  }
  get statistics(): { executed: number; cached: number } { return { executed: this.executed, cached: this.cached }; }
  async finish(): Promise<void> { await this.tail; }
  private options(options: CompilerCheckOptions): CompilerCheckOptions {
    return { ...this.defaults, ...options,
      headers: [...(this.defaults.headers ?? []), ...(options.headers ?? [])],
      flags: [...(this.defaults.flags ?? []), ...(options.flags ?? [])],
      includeDirs: [...(this.defaults.includeDirs ?? []), ...(options.includeDirs ?? [])],
      libraries: [...(this.defaults.libraries ?? []), ...(options.libraries ?? [])],
      inputs: [...(this.defaults.inputs ?? []), ...(options.inputs ?? [])],
      defines: { ...this.defaults.defines, ...options.defines } };
  }
  private probe(stage: 'compile' | 'link', source: string, options: CompilerCheckOptions): Promise<boolean> {
    // One command per configuration action keeps its scheduler CPU reservation accurate.
    const operation = this.tail.then(() => this.execute(stage, source, this.options(options)));
    this.tail = operation.catch(() => {});
    return operation;
  }
  private async execute(stage: 'compile' | 'link', source: string, options: CompilerCheckOptions): Promise<boolean> {
    const ctx = this.context, tc = ctx.compiler, msvc = tc.family === 'msvc';
    const language = options.language ?? 'c';
    const flags = [...ctx.compileFlags(language), `${msvc ? '/I' : '-I'}${ctx.rootDir}`,
      ...(options.includeDirs ?? []).map(input => `${msvc ? '/I' : '-I'}${ctx.resolve(input)}`)];
    for (const [name, value] of Object.entries(options.defines ?? {})) {
      if (!/^[a-zA-Z_]\w*$/.test(name)) throw new Error(`Invalid configuration macro: ${name}`);
      flags.push(`${msvc ? '/D' : '-D'}${name}${value === null ? '' : `=${typeof value === 'boolean' ? Number(value) : value}`}`);
    }
    flags.push(...(options.flags ?? []));
    const libraries = [...ctx.linkFlags(), ...(options.libraries ?? []).map(lib => lib.startsWith('-') || isAbsolute(lib) || /\.(a|lib|so|dylib)$/i.test(lib)
      ? lib : msvc ? `${lib}.lib` : `-l${lib}`)];
    const libraryFiles = libraries.filter(lib => !lib.startsWith('-') && (isAbsolute(lib) || /\.(a|lib|so|dylib)$/i.test(lib))).map(lib => ctx.resolve(lib));
    const explicit = [...(options.inputs ?? []).map(input => ctx.resolve(input))];
    for (const file of libraryFiles) if (await validFile(file)) explicit.push(file);
    const includeRoots: string[] = [];
    for (let i = 0; i < flags.length; i++) {
      if (['-I', '-isystem', '-iquote', '-idirafter', '/I'].includes(flags[i])) { if (flags[i + 1]) includeRoots.push(ctx.resolve(flags[++i])); }
      else if (flags[i].startsWith('-I') || (msvc && flags[i].startsWith('/I'))) includeRoots.push(ctx.resolve(flags[i].slice(2)));
    }
    ctx.trackInputs(explicit);
    const text = includes(options.headers) + source + '\n';
    const key = await this.hash.group(explicit, [ctx.toolchainKey, stage, language, ...flags, ...libraries, text]);
    const base = join(ctx.cacheDir, 'configure');
    const recordPath = join(base, `${key}.json`);
    try {
      const previous: ProbeRecord = JSON.parse(await readFile(recordPath, 'utf8'));
      if (previous.version === 1 && typeof previous.success === 'boolean' &&
        Array.isArray(previous.dependencies) && previous.dependencies.every(path => typeof path === 'string') &&
        Array.isArray(previous.searchPaths) && previous.searchPaths.every(path => typeof path === 'string') &&
        await this.hash.group(previous.dependencies, [key]) === previous.fingerprint &&
        await this.search.fingerprint(previous.searchPaths) === previous.searchFingerprint) {
        ctx.trackInputs(previous.dependencies); ctx.trackDirectories(previous.searchPaths);
        this.cached++; return previous.success;
      }
    } catch { /* Missing, stale or corrupt probe records are recomputed. */ }
    await mkdir(base, { recursive: true });
    const directory = await mkdtemp(join(base, 'probe-'));
    const file = join(directory, language === 'c' ? 'test.c' : 'test.cpp');
    const output = join(directory, stage === 'compile' ? (msvc ? 'test.obj' : 'test.o') : (process.platform === 'win32' ? 'test.exe' : 'test'));
    const depfile = join(directory, 'test.d');
    const compiler = language === 'c' ? tc.cCompiler : tc.cxxCompiler;
    const driver = language === 'c' ? tc.cCompilerArgs ?? [] : tc.cxxCompilerArgs ?? [];
    const command = msvc ? [compiler, ...driver, ...flags, '/showIncludes', file,
      `/Fo${join(directory, 'test.obj')}`, `/Fd${join(directory, 'test.pdb')}`,
      ...(stage === 'compile' ? ['/c'] : [`/Fe${output}`, '/link', '/NOLOGO', ...libraries])]
      : [compiler, ...driver, ...flags, '-v', '-MD', '-MF', depfile,
        ...(stage === 'compile' ? ['-c'] : []), file, ...(stage === 'link' ? libraries : []), '-o', output];
    try {
      await writeFile(file, text);
      let success = true, result: Pick<ProcessResult, 'stdout' | 'stderr'>;
      try { result = await ctx.capture(command); }
      catch (error) {
        if (!(error instanceof CommandError)) throw error;
        result = error; success = false;
      }
      if (/D9002|unknown (?:argument|warning option|option)|unrecognized command.line option/i.test(result.stderr + result.stdout)) success = false;
      let dependencies: string[] = [];
      if (msvc) dependencies = [...parseMsvcIncludes(result.stdout).dependencies, ...parseMsvcIncludes(result.stderr).dependencies];
      else try { dependencies = parseDepfile(await readFile(depfile, 'utf8'), ctx.rootDir); } catch { /* Failed before writing dependencies. */ }
      dependencies = [...new Set([...explicit, ...dependencies.filter(path => path !== file && !isSubPath(directory, path))])];
      const searchPaths = [...new Set([ctx.rootDir, ...(options.includeDirs ?? []).map(input => ctx.resolve(input)),
        ...includeRoots, ...parseIncludeSearch(result.stderr), ...dependencies.map(path => dirname(path)),
        ...libraryFiles.map(path => dirname(path))])]
        .filter(path => path !== ctx.outputBase && !isSubPath(ctx.outputBase, path));
      ctx.trackInputs(dependencies); ctx.trackDirectories(searchPaths);
      const record: ProbeRecord = { version: 1, success, dependencies,
        fingerprint: await this.hash.group(dependencies, [key]), searchPaths,
        searchFingerprint: await this.search.fingerprint(searchPaths) };
      await atomic(recordPath, JSON.stringify(record));
      this.executed++; return success;
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  compiles(source: string, options: CompilerCheckOptions = {}): Promise<boolean> { return this.probe('compile', source, options); }
  links(source: string, options: CompilerCheckOptions = {}): Promise<boolean> { return this.probe('link', source, options); }
  hasHeader(header: string, options: CompilerCheckOptions = {}): Promise<boolean> {
    return this.compiles(`int main(void) { return 0; }`, { ...options, headers: [...(options.headers ?? []), header] });
  }
  hasFunction(name: string, options: CompilerCheckOptions = {}): Promise<boolean> {
    const linkage = (options.language ?? this.defaults.language) === 'cxx' ? 'extern "C"' : 'extern';
    return this.links(`${!(options.headers?.length || this.defaults.headers?.length) ? `${linkage} void ${name}(void);` : ''}
      int main(void) { void (*volatile address)(void) = (void (*)(void))&${name}; return address == 0; }`, options);
  }
  hasType(type: string, options: CompilerCheckOptions = {}): Promise<boolean> {
    return this.compiles(`typedef char clank_type_exists[sizeof(${type}) > 0 ? 1 : -1];`, options);
  }
  async sizeofType(type: string, options: CompilerCheckOptions = {}, maximum = 65536): Promise<number | undefined> {
    if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error('Invalid maximum type size');
    if (!(await this.hasType(type, options))) return undefined;
    const assertion = (options.language ?? this.defaults.language) === 'cxx' ? 'static_assert' : '_Static_assert';
    const fits = (size: number) => this.compiles(`${assertion}(sizeof(${type}) <= ${size}, "type size");`, options);
    let high = Math.min(8, maximum);
    while (!(await fits(high))) { if (high === maximum) return undefined; high = Math.min(maximum, high * 2); }
    let low = 1;
    while (low < high) { const mid = Math.floor((low + high) / 2); if (await fits(mid)) high = mid; else low = mid + 1; }
    return low;
  }
  hasFlag(flag: string, options: CompilerCheckOptions = {}): Promise<boolean> {
    const flags = [...(options.flags ?? []), flag, ...(flag.startsWith('-Wno-') ? [`-W${flag.slice(5)}`] : []),
      this.context.compiler.family === 'msvc' ? '/WX' : '-Werror'];
    return this.compiles('int main(void) { return 0; }', { ...options, flags });
  }
  hasLibrary(library: string, options: CompilerCheckOptions = {}): Promise<boolean> {
    return this.links('int main(void) { return 0; }', { ...options, libraries: [...(options.libraries ?? []), library] });
  }
}

function truthy(value: Definition | undefined): boolean {
  return value !== undefined && value !== null && value !== false && value !== 0 && value !== '' &&
    !(typeof value === 'string' && /^(?:0|OFF|NO|FALSE|N|IGNORE|NOTFOUND|.*-NOTFOUND)$/i.test(value));
}

/** Render regular defines or LLVM/CMake-style header templates, without invoking CMake. */
export function renderConfigureHeader(values: ConfigurationValues, template?: string): string {
  for (const name of Object.keys(values)) if (!/^[a-zA-Z_]\w*$/.test(name)) throw new Error(`Invalid configuration macro: ${name}`);
  if (template !== undefined) {
    return template.replace(/^([ \t]*)#cmakedefine(01)?\s+([a-zA-Z_]\w*)([^\r\n]*)/gm, (_, space: string, numeric: string | undefined, name: string, suffix: string) =>
      numeric ? `${space}#define ${name} ${Number(truthy(values[name]))}` : truthy(values[name])
        ? `${space}#define ${name}${suffix}` : `${space}/* #undef ${name} */`)
      .replace(/@([a-zA-Z_]\w*)@|\$\{([a-zA-Z_]\w*)\}/g, (_, atName: string | undefined, variable: string | undefined) => {
        const name = atName ?? variable!;
        return values[name] === undefined || values[name] === null ? '' : String(typeof values[name] === 'boolean' ? Number(values[name]) : values[name]);
      });
  }
  return '/* Generated by Clank Builder. */\n#pragma once\n' + Object.entries(values).sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => value === undefined || value === null ? `/* #undef ${name} */` : `#define ${name} ${typeof value === 'boolean' ? Number(value) : value}`).join('\n') + '\n';
}

export function createConfigureHeaderTask(options: ConfigureHeaderOptions): BuildTask {
  return { name: options.name, inputs: [...(options.inputs ?? []), ...(options.template ? [options.template] : [])],
    outputs: [options.output], dependencies: options.dependencies, envInputs: options.envInputs,
    phase: options.phase ?? 'prepare', usesToolchain: true,
    version: stableHash(JSON.stringify({ ...options, configure: options.configure.toString() })),
    action: async context => {
      const checks = new CompilerChecks(context, options);
      let values: ConfigurationValues;
      try { values = await options.configure(checks, context); } finally { await checks.finish(); }
      const template = options.template ? await readFile(context.resolve(options.template), 'utf8') : undefined;
      const text = renderConfigureHeader(values, template), output = context.resolve(options.output);
      try { if (await readFile(output, 'utf8') === text) return; } catch { /* First configuration. */ }
      await atomic(output, text);
    } };
}
