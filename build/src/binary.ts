import { readFile } from 'node:fs/promises';
import type { Architecture } from '../arch.ts';

export interface BinaryIdentity {
  readonly platform: 'win32' | 'linux' | 'darwin';
  readonly architecture: Architecture;
}

/** Inspect the executable itself; neither its filename nor the host defines its architecture. */
export function inspectBinaryHeader(data: Buffer): BinaryIdentity {
  if (data.length >= 64 && data.toString('ascii', 0, 2) === 'MZ') {
    const pe = data.readUInt32LE(60);
    if (pe < 64 || pe + 6 > data.length || data.toString('ascii', pe, pe + 4) !== 'PE\0\0') {
      throw new Error('Invalid PE signature');
    }
    const architecture = ({ 0x14c: 'x86', 0x8664: 'x64', 0x1c4: 'arm', 0xaa64: 'arm64' } as const)[data.readUInt16LE(pe + 4)];
    if (architecture) return { platform: 'win32', architecture };
  } else if (data.length >= 20 && data.subarray(0, 4).equals(Buffer.from([0x7f, 69, 76, 70]))) {
    if (![1, 2].includes(data[4]) || ![1, 2].includes(data[5])) throw new Error('Invalid ELF header');
    const machine = data[5] === 1 ? data.readUInt16LE(18) : data.readUInt16BE(18);
    const architecture = ({ 3: 'x86', 62: 'x64', 40: 'arm', 183: 'arm64', 243: 'riscv64',
      258: 'loong64', 21: 'ppc64', 22: data[4] === 2 ? 's390x' : 's390',
      8: data[4] === 2 ? 'mips64' : 'mips' } as const)[machine];
    if (architecture) return { platform: 'linux', architecture };
  } else if (data.length >= 8 && [0xfeedface, 0xfeedfacf].includes(data.readUInt32LE(0))) {
    const architecture = ({ 7: 'x86', 0x1000007: 'x64', 12: 'arm', 0x100000c: 'arm64' } as const)[data.readUInt32LE(4)];
    if (architecture) return { platform: 'darwin', architecture };
  }
  throw new Error('Unsupported or truncated executable header');
}

export async function verifyBinary(file: string, platform: NodeJS.Platform, architecture: Architecture): Promise<void> {
  const actual = inspectBinaryHeader(await readFile(file));
  if (actual.platform !== platform || actual.architecture !== architecture) {
    throw new Error(`Wrong executable architecture/platform: ${file} is ${actual.platform}/${actual.architecture}, expected ${platform}/${architecture}`);
  }
}
