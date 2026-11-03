import { describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseCapture } from '../src/capture/format.js';
import { replay } from '../src/replay.js';
import { LIN_ID } from '../src/lin/pid.js';
import { TRUMA_NAD } from '../src/truma/decoder.js';
import { encodeStatusBuffer } from '../src/truma/statusbuffer.js';
import {
  ASSIGN_NAD_ACK,
  DATA_PENDING_IDLE,
  DATA_PENDING_READY,
  DOWNLOAD_ACK,
  HEARTBEAT_ANSWER,
  IDENTIFIER_PAGE_ANSWERS,
  UPLOAD_FIRST_FRAME,
  isAssignNad,
  isDownload,
  isHeartbeat,
  isUploadRequest,
  readByIdentifierPage,
  uploadFrames,
} from '../src/truma/slave-duties.js';
import { PIPELINED_CAPTURES, fixture, hex, toHex } from './helpers.js';

const REAL = readdirSync(join(__dirname, 'fixtures'))
  .filter((f) => f.startsWith('real-') && f.endsWith('.lin'))
  .sort();

/**
 * Every transport request the CP Plus sent, paired with the 0x3D answer from
 * NAD 3 that followed within two frames, across every real fixture.
 */
function requestsAndAnswers() {
  const out: {
    name: string;
    request: { nad: number; sid: number; payload: Uint8Array };
    answer?: string;
  }[] = [];
  for (const name of REAL) {
    const result = replay(parseCapture(fixture(name)).events);
    const frames = result.linEvents.filter((e) => e.kind === 'frame');
    const services = result.trumaEvents.filter(
      (e) => e.kind === 'service' && e.direction === 'from-cp-plus',
    );
    for (const s of services) {
      if (s.kind !== 'service') continue;
      const at = frames.findIndex(
        (f) => f.kind === 'frame' && f.tMs >= s.tMs && f.id === LIN_ID.TP_MASTER_TO_SLAVE,
      );
      const answerFrame = frames
        .slice(at + 1, at + 3)
        .find(
          (f) =>
            f.kind === 'frame' && f.id === LIN_ID.TP_SLAVE_TO_MASTER && f.data[0] === TRUMA_NAD,
        );
      out.push({
        name,
        request: { nad: s.nad, sid: s.sid, payload: s.payload },
        answer: answerFrame && answerFrame.kind === 'frame' ? toHex(answerFrame.data) : undefined,
      });
    }
  }
  return out;
}

describe('slave duties, held to every real capture', () => {
  const pairs = requestsAndAnswers();

  it('answers Read by Identifier with the page the real box gave, and no other page', () => {
    let checked = 0;
    for (const { request, answer, name } of pairs) {
      const page = readByIdentifierPage(request);
      if (page === undefined) continue;
      const ours = IDENTIFIER_PAGE_ANSWERS[page];
      if (answer !== undefined) {
        // The real box answered: we must have the page, and match it.
        expect(ours, `${name} page 0x${page.toString(16)}`).toBeDefined();
        expect(toHex(Uint8Array.from(ours!)), `${name} page 0x${page.toString(16)}`).toBe(answer);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(1000);
    // All three pages seen on the bus are present; nothing else is.
    expect(Object.keys(IDENTIFIER_PAGE_ANSWERS).map(Number).sort()).toEqual([0x00, 0x20, 0x22]);
  });

  it('answers the heartbeat exactly as the real box did', () => {
    const beats = pairs.filter((p) => isHeartbeat(p.request) && p.answer !== undefined);
    expect(beats.length).toBeGreaterThan(50);
    for (const b of beats) expect(b.answer).toBe(toHex(Uint8Array.from(HEARTBEAT_ANSWER)));
  });

  it('acknowledges a download exactly as the real box did', () => {
    // A download carrying a status buffer is decoded as a status-buffer
    // event rather than a service, so it is paired with its answer here.
    let checked = 0;
    for (const name of REAL) {
      const result = replay(parseCapture(fixture(name)).events);
      const frames = result.linEvents.filter((e) => e.kind === 'frame');
      for (const e of result.trumaEvents) {
        if (e.kind !== 'status-buffer' || e.direction !== 'from-cp-plus') continue;
        expect(isDownload({ nad: TRUMA_NAD, sid: 0xbb, payload: hex('00 1f') }), name).toBe(true);
        const at = frames.findIndex((f) => f.kind === 'frame' && f.tMs >= e.tMs);
        const answer = frames
          .slice(at, at + 3)
          .find(
            (f) =>
              f.kind === 'frame' && f.id === LIN_ID.TP_SLAVE_TO_MASTER && f.data[0] === TRUMA_NAD,
          );
        if (!answer || answer.kind !== 'frame') continue;
        expect(toHex(answer.data), name).toBe(toHex(Uint8Array.from(DOWNLOAD_ACK)));
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it('recognises an upload request and never mistakes anything else for one', () => {
    const asks = pairs.filter((p) => isUploadRequest(p.request));
    expect(asks.length).toBeGreaterThan(20);
    for (const a of asks) expect(a.request.sid).toBe(0xba);
    const notAsked = pairs.filter((p) => p.request.sid === 0xba && !isUploadRequest(p.request));
    expect(notAsked).toEqual([]);
  });

  it('recognises the registration’s Assign NAD', () => {
    const assigns = pairs.filter((p) => isAssignNad(p.request));
    expect(assigns.length).toBeGreaterThan(0);
    expect(assigns.every((a) => a.name === 'real-prset-registration.lin')).toBe(true);
    expect(toHex(Uint8Array.from(ASSIGN_NAD_ACK))).toBe('03 01 f0 ff ff ff ff ff');
  });

  it('does not claim requests meant for the other two slaves', () => {
    for (const { request } of pairs) {
      if (request.nad === 0x01 || request.nad === 0x02) {
        expect(readByIdentifierPage(request)).toBeUndefined();
        expect(isHeartbeat(request)).toBe(false);
        expect(isUploadRequest(request)).toBe(false);
        expect(isDownload(request)).toBe(false);
      }
    }
  });

  it('uses the two data-pending answers the real box used, and only those', () => {
    const flags = new Set<string>();
    for (const name of REAL) {
      const result = replay(parseCapture(fixture(name)).events);
      for (const e of result.linEvents) {
        if (e.kind === 'frame' && e.id === LIN_ID.DATA_PENDING) flags.add(toHex(e.data));
      }
    }
    expect([...flags].sort()).toEqual(
      [
        toHex(Uint8Array.from(DATA_PENDING_IDLE)),
        toHex(Uint8Array.from(DATA_PENDING_READY)),
      ].sort(),
    );
  });

  it('segments an upload into the exact frames the real box sent, for every real upload', () => {
    let checked = 0;
    for (const name of REAL) {
      // See PIPELINED_CAPTURES: one of them has a first frame with no complete
      // buffer behind it, so wire groups and reassembled buffers do not pair.
      if (PIPELINED_CAPTURES.has(name)) continue;
      const result = replay(parseCapture(fixture(name)).events);
      const frames = result.linEvents.filter((e) => e.kind === 'frame');
      const real: string[][] = [];
      for (const f of frames) {
        if (f.kind !== 'frame' || f.id !== LIN_ID.TP_SLAVE_TO_MASTER || f.data[0] !== TRUMA_NAD)
          continue;
        if ((f.data[1]! & 0xf0) === 0x10) real.push([]);
        else if ((f.data[1]! & 0xf0) !== 0x20) continue;
        if (real.length) real[real.length - 1]!.push(toHex(f.data));
      }
      const uploads = result.trumaEvents.filter(
        (e) => e.kind === 'status-buffer' && e.direction === 'from-inetbox',
      );
      expect(real.length, name).toBe(uploads.length);
      uploads.forEach((u, i) => {
        if (u.kind !== 'status-buffer') return;
        const buffer = encodeStatusBuffer({
          cid: u.buffer.cid,
          commandCounter: u.buffer.commandCounter,
          payload: u.buffer.payload,
        });
        const ours = uploadFrames(buffer).map(toHex);
        expect(ours, `${name} upload ${i}`).toEqual(real[i]);
        expect(ours[0]).toBe(toHex(Uint8Array.from(UPLOAD_FIRST_FRAME)));
        checked += 1;
      });
    }
    expect(checked).toBeGreaterThan(25);
  });

  it('refuses a buffer that is not 38 bytes', () => {
    expect(() => uploadFrames(hex('00 1e 00 00'))).toThrow(/38-byte/);
  });
});
