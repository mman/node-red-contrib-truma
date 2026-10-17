/**
 * Reads a `.lin` capture back, streaming rather than slurping so that a long
 * recording does not have to fit in memory.
 */

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { CaptureFormatError, CaptureParser, type CaptureEvent } from './format.js';

export interface ReadCaptureResult {
  header: Record<string, string>;
  events: CaptureEvent[];
}

/** Stream a capture's events, in order. */
export async function* readCaptureEvents(path: string): AsyncGenerator<CaptureEvent> {
  const parser = new CaptureParser();
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      for (const event of parser.push(line)) yield event;
    }
  } catch (err) {
    if (err instanceof CaptureFormatError) throw err.withFile(path);
    throw err;
  } finally {
    lines.close();
    input.close();
  }
  for (const event of parser.end()) yield event;
}

/** Read a whole capture into memory, header included. */
export async function readCapture(path: string): Promise<ReadCaptureResult> {
  const parser = new CaptureParser();
  const events: CaptureEvent[] = [];
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) events.push(...parser.push(line));
    events.push(...parser.end());
  } catch (err) {
    if (err instanceof CaptureFormatError) throw err.withFile(path);
    throw err;
  } finally {
    lines.close();
    input.close();
  }
  return { header: { ...parser.headerFields }, events };
}
