/**
 * Last-known state on disk, so a restart does not start blind.
 *
 * A node that has just opened the port knows nothing until the CP Plus next
 * pushes its settings, which at rest is up to a minute away - and the worker
 * needs the last command counter it used, or its next upload may be refused.
 * The file is written atomically (temp file plus rename) so a power cut
 * mid-write leaves the previous version rather than half of the new one.
 *
 * What is persisted is for consumers and for the counter only. It is never
 * used to seed a write: that must come from a settings push in this session.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { TrumaState } from './truma/state.js';

export const PERSIST_VERSION = 1;

export interface Persisted {
  version: number;
  /** Wall-clock time of the save, ms since the epoch. */
  savedAt: number;
  state: TrumaState;
  commandCounter: number | null;
}

/** Read a persisted file; undefined when there is none or it is unusable. */
export function readPersisted(path: string): Persisted | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as Partial<Persisted>;
    if (parsed.version !== PERSIST_VERSION || typeof parsed.savedAt !== 'number' || !parsed.state) {
      return undefined;
    }
    return {
      version: PERSIST_VERSION,
      savedAt: parsed.savedAt,
      state: parsed.state,
      commandCounter: typeof parsed.commandCounter === 'number' ? parsed.commandCounter : null,
    };
  } catch {
    return undefined;
  }
}

export function writePersisted(path: string, data: Omit<Persisted, 'version'>): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: PERSIST_VERSION, ...data }));
  renameSync(tmp, path);
}
