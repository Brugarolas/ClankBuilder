import type { normalizeArchitecture } from '../arch.ts';

/** Kept self-contained: these functions are embedded in the published package. */
export function normalizeNpmOperatingSystem(platform: string): string | undefined {
  switch (platform) {
    case 'windows': case 'win32': return 'windows';
    case 'macos': case 'darwin': return 'macos';
    case 'linux': case 'android': case 'freebsd': case 'openbsd': case 'netbsd':
    case 'sunos': case 'aix': return platform;
    default: return undefined;
  }
}

type BinaryManifest = {
  name: string;
  platforms: Record<string, { directory: string; binary: string }>;
};

/** No imports or module-scoped values may be referenced by this function. */
export function createNpmRuntime(
  require: NodeRequire, root: string,
  normalizeArch: typeof normalizeArchitecture,
  normalizeOS: typeof normalizeNpmOperatingSystem,
) {
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');
  const os = require('node:os') as typeof import('node:os');
  const childProcess = require('node:child_process') as typeof import('node:child_process');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'clank-npm.json'), 'utf8')) as BinaryManifest;

  function hostArchitecture(): string {
    // Match Clank's host detection, including an x64 Node running under Rosetta.
    if (process.platform === 'darwin' && process.arch === 'x64') {
      try {
        if (childProcess.execFileSync('/usr/sbin/sysctl', ['-in', 'sysctl.proc_translated'], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        }).trim() === '1') return 'arm64';
      } catch { /* Optional on older macOS versions. */ }
    }
    const native = normalizeArch(os.machine());
    return native === 'unknown' ? process.arch : native;
  }

  function select(platform: string = process.platform, architecture: string = hostArchitecture()) {
    const cpu = normalizeArch(architecture);
    const key = `${normalizeOS(platform) ?? platform}_${cpu === 'x64' ? 'x86_64' : cpu}`;
    const selected = Object.hasOwn(manifest.platforms, key) ? manifest.platforms[key] : undefined;
    if (!selected) {
      throw new Error(`${manifest.name} has no binary for ${key}. Available: ${Object.keys(manifest.platforms).join(', ')}`);
    }
    const executable = path.join(root, selected.directory, selected.binary);
    if (!fs.existsSync(executable) || !fs.statSync(executable).isFile()) {
      throw new Error(`Missing binary for ${key}. Reinstall ${manifest.name} on this machine.`);
    }
    return { key, executable };
  }

  function install(platform?: string, architecture?: string): void {
    const selected = select(platform, architecture);
    if (normalizeOS(platform ?? process.platform) !== 'windows') {
      fs.chmodSync(selected.executable, fs.statSync(selected.executable).mode | 0o111);
    }
    // Validate the selected executable before removing any other platform.
    for (const [key, entry] of Object.entries(manifest.platforms)) {
      if (key !== selected.key) fs.rmSync(path.join(root, entry.directory), { recursive: true, force: true });
    }
  }

  function run(args: string[]): void {
    const selected = select();
    // Also works with --ignore-scripts: selection and permissions need no download.
    if (process.platform !== 'win32') {
      const mode = fs.statSync(selected.executable).mode;
      if ((mode & 0o111) !== 0o111) fs.chmodSync(selected.executable, mode | 0o111);
    }
    const child = childProcess.spawn(selected.executable, args, { stdio: 'inherit', shell: false });
    const handlers = new Map<NodeJS.Signals, () => void>();
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      const handler = () => { if (!child.killed) child.kill(signal); };
      handlers.set(signal, handler);
      process.on(signal, handler);
    }
    const cleanup = () => { for (const [signal, handler] of handlers) process.removeListener(signal, handler); };
    child.once('error', error => {
      cleanup();
      console.error(`${manifest.name}: ${error.message}`);
      process.exitCode = 1;
    });
    child.once('exit', (code, signal) => {
      cleanup();
      if (signal) {
        try { process.kill(process.pid, signal); }
        catch { process.exitCode = 128 + (os.constants.signals[signal] ?? 1); }
      } else process.exitCode = code ?? 1;
    });
  }

  return { select, install, run };
}
