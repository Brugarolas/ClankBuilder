import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { scanHeaders, parseDepfile } from './depfile.ts';

/** Read ordinary Zig strings, including escapes JSON does not support. */
function zigString(token: string): string {
  return token.slice(1, -1).replace(/\\(?:x([\da-fA-F]{2})|u\{([\da-fA-F]+)\}|([\s\S]))/g,
    (_match, byte: string | undefined, unicode: string | undefined, char: string | undefined) => {
      if (byte) return String.fromCharCode(parseInt(byte, 16));
      if (unicode) return String.fromCodePoint(parseInt(unicode, 16));
      return ({ n: '\n', r: '\r', t: '\t' } as Record<string, string>)[char!] ?? char!;
    });
}

/** Ignore comments, quoted identifiers and multiline strings when finding imports. */
export function zigFileReferences(code: string, modules: ReadonlySet<string> = new Set()): { files: { path: string; imported: boolean }[]; computed: boolean; cImport: boolean } {
  const tokens = (code.match(/\/\/[^\r\n]*|\\\\[^\r\n]*|'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F]+\}|[\s\S])|[^'\\])'|@?"(?:\\[\s\S]|[^"\\])*"|@[A-Za-z_][A-Za-z_0-9]*|[A-Za-z_][A-Za-z_0-9]*|[^\s]/g) ?? [])
    .filter(token => !token.startsWith('//') && !token.startsWith('\\\\'));
  const files: { path: string; imported: boolean }[] = [];
  let computed = false, cImport = false;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === '@cImport') cImport = true;
    if (!['@import', '@embedFile'].includes(tokens[i]) || tokens[i + 1] !== '(') continue;
    if (!tokens[i + 2]?.startsWith('"') || tokens[i + 3] !== ')') { computed = true; continue; }
    const path = zigString(tokens[i + 2]);
    const imported = tokens[i] === '@import';
    if (imported && (['std', 'builtin', 'root'].includes(path) || modules.has(path))) continue;
    if (imported && !/[./\\]/.test(path)) { computed = true; continue; }
    files.push({ path, imported });
  }
  return { files, computed, cImport };
}

/** Follow imported roots and embedded resources; extra directories are conservative inputs. */
export async function zigDependencies(source: string, extra: readonly string[], root: string,
  includes: readonly string[], buildBase: string, modules: Readonly<Record<string, string>> = {}): Promise<{ dependencies: string[]; searchPaths: string[] }> {
  const dependencies = new Set<string>();
  const searchPaths = new Set([dirname(source), ...includes, ...extra]);
  const visited = new Set<string>();
  let cImport = false;
  const walk = async (input: string, imported: boolean): Promise<void> => {
    const path = resolve(input);
    const visit = `${imported}:${path}`;
    if (visited.has(visit)) return;
    visited.add(visit);
    const info = await stat(path);
    if (info.isDirectory()) {
      searchPaths.add(path);
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || ['.git', '.hg', '.svn', 'node_modules', '.zig-cache', 'zig-cache', 'zig-out', '.clank-cache'].includes(entry.name)) continue;
        const child = join(path, entry.name);
        if (child === buildBase) continue;
        await walk(child, true);
      }
      return;
    }
    dependencies.add(path);
    if (!imported || extname(path) !== '.zig') return;
    const references = zigFileReferences(await readFile(path, 'utf8'), new Set(Object.keys(modules)));
    if (references.computed && !extra.length) {
      throw new Error(`Computed or unknown named Zig import in ${path}: declare computed dependencies with zigInputs and named modules with zigModules.`);
    }
    cImport ||= references.cImport;
    for (const reference of references.files) {
      const child = isAbsolute(reference.path) ? reference.path : resolve(dirname(path), reference.path);
      searchPaths.add(dirname(child));
      // Zig can ignore imports in unreferenced declarations. A missing candidate
      // remains covered by the include-search tree, rather than failing eagerly.
      try { await stat(child); } catch { continue; }
      await walk(child, reference.imported);
    }
  };
  await walk(source, true);
  for (const module of Object.values(modules)) await walk(module, true);
  for (const input of extra) await walk(input, true);
  if (cImport) for (const header of await scanHeaders(root, [...includes, dirname(source)], buildBase)) dependencies.add(header);
  return { dependencies: [...dependencies].sort(), searchPaths: [...searchPaths] };
}

/** C translation depfiles, when retained by Zig, supplement project/header scanning. */
export async function zigCImportDependencies(cache: string, root: string): Promise<string[]> {
  const found = new Set<string>();
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith('.d')) {
        for (const dependency of parseDepfile(await readFile(path, 'utf8'), root)) {
          if (!dependency.startsWith(cache + '/') && !dependency.startsWith(cache + '\\')) found.add(dependency);
        }
      }
    }
  };
  await walk(cache);
  return [...found];
}
