import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function fixture(name: string): string {
  return readFileSync(join(__dirname, 'fixtures', name), 'utf8');
}

/**
 * Parse a loose hex string into bytes. Whitespace and newlines are ignored, so
 * frames can be written inline the way they appear in a capture or a log.
 */
export function hex(s: string): Uint8Array {
  const cleaned = s.replace(/[\s]+/g, '');
  if (cleaned.length % 2 !== 0) throw new Error(`hex string has odd length: ${s}`);
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const byte = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) throw new Error(`not hex: ${s}`);
    out[i] = byte;
  }
  return out;
}

/** Render bytes the way the capture format and the logs do. */
export function toHex(bytes: Uint8Array | number[]): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
}

/** Split a byte array into chunks of `size`, to exercise chunk boundaries. */
export function chunks(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.slice(i, i + size));
  return out;
}

/**
 * Deterministic pseudo-random chunking, used to assert that the framer's output
 * does not depend on how the operating system split the stream.
 */
export function randomChunks(bytes: Uint8Array, seed: number, maxSize = 13): Uint8Array[] {
  let state = seed >>> 0 || 1;
  const next = () => {
    // xorshift32 - deterministic across platforms, good enough to shuffle sizes
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
  const out: Uint8Array[] = [];
  let i = 0;
  while (i < bytes.length) {
    const size = 1 + Math.floor(next() * maxSize);
    out.push(bytes.slice(i, i + size));
    i += size;
  }
  return out;
}
