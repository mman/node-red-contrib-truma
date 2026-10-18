/**
 * Builds a synthetic but realistic bus conversation: a CP Plus polling, and a
 * real iNet box answering. Used to drive the decoder tests and to generate the
 * committed fixtures, so that the whole pipeline can be exercised before any
 * hardware is wired up.
 *
 * Everything here is constructed from the protocol as documented and from the
 * exact byte sequences inetbox.py sends, so it is a statement of what we
 * believe the bus looks like. The moment a real capture exists it supersedes
 * this - and comparing the two is the point.
 */

import { checksumFor } from '../src/lin/checksum.js';
import { LIN_ID, rawPid } from '../src/lin/pid.js';
import { segment } from '../src/lin/transport.js';
import type { CaptureEvent } from '../src/capture/format.js';
import { COMMAND_STATUS, COMMAND_TIME, encodeFieldsFull } from '../src/truma/fields.js';
import { SID, TRUMA_IDENTIFIER, TRUMA_NAD } from '../src/truma/decoder.js';
import { encodeStatusBuffer } from '../src/truma/statusbuffer.js';
import { tempToCode } from '../src/truma/conversions.js';
import { packTempPair } from '../src/truma/display.js';

/** One LIN frame on the wire: break, sync, PID, eight data bytes, checksum. */
export function wireFrame(id: number, data: Uint8Array | number[], breakBytes = 1): number[] {
  const pid = rawPid(id);
  const bytes = Array.from(data);
  if (bytes.length !== 8) throw new Error(`frame data must be 8 bytes, got ${bytes.length}`);
  return [...new Array(breakBytes).fill(0x00), 0x55, pid, ...bytes, checksumFor(id, pid, bytes)];
}

/** A header the master sent that nobody answered. */
export function wireHeader(id: number, breakBytes = 1): number[] {
  return [...new Array(breakBytes).fill(0x00), 0x55, rawPid(id)];
}

/** Pad a short transport payload the way the bus does, with 0xFF. */
function padFF(bytes: number[]): number[] {
  return [...bytes, ...new Array(Math.max(0, 8 - bytes.length)).fill(0xff)];
}

/** The 20-byte status payload the CP Plus reports for a heating setup. */
export function statusPayload(overrides: Partial<Record<string, number>> = {}): Uint8Array {
  return encodeFieldsFull(COMMAND_STATUS, {
    target_temp_room: tempToCode(21.5),
    heating_mode: 1, // eco
    el_power_level: 900,
    target_temp_water: tempToCode(60),
    energy_mix: 0b01, // gas
    current_temp_water: tempToCode(19),
    current_temp_room: tempToCode(21),
    operating_status: 5, // on
    ...overrides,
  } as Record<string, number>);
}

export function timePayload(hours = 14, minutes = 5, seconds = 30): Uint8Array {
  return encodeFieldsFull(COMMAND_TIME, {
    wall_time_hours: hours,
    wall_time_minutes: minutes,
    wall_time_seconds: seconds,
    clock_mode: 0,
    clock_source: 2,
  });
}

/** A full status buffer, as carried inside a transfer. */
export function statusBuffer(cid: number, commandCounter: number, payload: Uint8Array): Uint8Array {
  return encodeStatusBuffer({ cid, commandCounter, payload });
}

/**
 * A transfer: identifier echo then a status buffer, segmented across frames.
 * `linId` decides the direction - 0x3C from the CP Plus, 0x3D from the iNet box.
 */
export function transferFrames(
  linId: number,
  sid: number,
  buffer: Uint8Array,
  breakBytes = 1,
): number[] {
  const payload = Uint8Array.from([...TRUMA_IDENTIFIER.subarray(2), ...buffer]);
  return segment(TRUMA_NAD, sid, payload).flatMap((f) => wireFrame(linId, f, breakBytes));
}

export interface SessionOptions {
  /** Break bytes before each sync byte, to mimic a particular UART. */
  breakBytes?: number;
  /** Include the initialisation handshake. */
  handshake?: boolean;
}

/**
 * The initialisation handshake, as the CP Plus performs it when a slave is
 * registered via its "PR SET" menu, with the iNet box's answers.
 */
export function handshakeFrames(breakBytes = 1): number[] {
  const id = Array.from(TRUMA_IDENTIFIER);
  return [
    // Read by identifier, broadcast, then the iNet box identifying itself.
    ...wireFrame(
      LIN_ID.TP_MASTER_TO_SLAVE,
      [0x7f, 0x06, SID.READ_BY_IDENTIFIER, 0x00, ...id],
      breakBytes,
    ),
    ...wireFrame(LIN_ID.TP_SLAVE_TO_MASTER, [TRUMA_NAD, 0x06, 0xf2, ...id, 0x00], breakBytes),
    // Assign node address, then the acknowledgement.
    ...wireFrame(
      LIN_ID.TP_MASTER_TO_SLAVE,
      [0x7f, 0x06, SID.ASSIGN_NAD, ...id, TRUMA_NAD],
      breakBytes,
    ),
    ...wireFrame(LIN_ID.TP_SLAVE_TO_MASTER, padFF([TRUMA_NAD, 0x01, 0xf0]), breakBytes),
  ];
}

/**
 * A heartbeat request and its answer, byte for byte as the real bus carries
 * them: the request is a five-byte single frame `b9 00 1f 00 00` (372 of 372
 * occurrences across the real captures), not the three-byte one inetbox.py's
 * notes suggest.
 */
export function heartbeatFrames(breakBytes = 1): number[] {
  return [
    ...wireFrame(
      LIN_ID.TP_MASTER_TO_SLAVE,
      padFF([TRUMA_NAD, 0x05, SID.HEARTBEAT, 0x00, 0x1f, 0x00, 0x00]),
      breakBytes,
    ),
    ...wireFrame(LIN_ID.TP_SLAVE_TO_MASTER, padFF([TRUMA_NAD, 0x02, 0xf9, 0x00]), breakBytes),
  ];
}

/** The three display frames the CP Plus broadcasts. */
export function displayFrames(breakBytes = 1): number[] {
  const target = packTempPair(tempToCode(21.5), tempToCode(60));
  const current = packTempPair(tempToCode(21), tempToCode(19));
  return [
    // 0x20: setpoints, energy mix 'gas/mix', energy mode, vent mode 'eco'.
    ...wireFrame(LIN_ID.DISPLAY_0, [...target, 0xfa, 0x09, 0xb1, 0x00, 0x00], breakBytes),
    // 0x21: measured temperatures, status 'on'.
    ...wireFrame(LIN_ID.DISPLAY_1, [...current, 0x00, 0x00, 0x02, 0x00, 0x00], breakBytes),
    // 0x22: 13.3 V, heating on, boiler hot heating, normal.
    ...wireFrame(LIN_ID.DISPLAY_2, [0x85, 0xf0, 0x31, 0x04, 0x00, 0x00, 0x00, 0x00], breakBytes),
  ];
}

/**
 * A complete session: handshake, display frames, the CP Plus pushing its
 * settings down, an unanswered poll, and the iNet box uploading settings back.
 */
export function sessionBytes(options: SessionOptions = {}): number[] {
  const { breakBytes = 1, handshake = true } = options;
  const out: number[] = [];

  if (handshake) out.push(...handshakeFrames(breakBytes));
  out.push(...heartbeatFrames(breakBytes));
  out.push(...displayFrames(breakBytes));

  // The iNet box has nothing to announce yet.
  out.push(...wireFrame(LIN_ID.DATA_PENDING, padFF([0xfe]), breakBytes));

  // CP Plus pushes its settings down; the iNet box acknowledges.
  out.push(
    ...transferFrames(
      LIN_ID.TP_MASTER_TO_SLAVE,
      SID.DOWNLOAD,
      statusBuffer(COMMAND_STATUS.cid, 0x11, statusPayload()),
      breakBytes,
    ),
  );
  out.push(...wireFrame(LIN_ID.TP_SLAVE_TO_MASTER, padFF([TRUMA_NAD, 0x01, 0xfb]), breakBytes));

  // A poll nobody answers: the master moves straight on to the next break.
  out.push(...wireHeader(LIN_ID.TP_SLAVE_TO_MASTER, breakBytes));

  // CP Plus asks for an upload; the iNet box sends a settings buffer back.
  // The request is segmented on the real bus - a first frame advertising
  // eleven bytes, then one consecutive frame - in 93 of 93 occurrences across
  // the real captures. A single-frame request would be a different protocol.
  out.push(
    ...wireFrame(
      LIN_ID.TP_MASTER_TO_SLAVE,
      [TRUMA_NAD, 0x10, 0x0b, SID.REQUEST_UPLOAD, 0x00, 0x1f, 0x00, 0x1e],
      breakBytes,
    ),
    ...wireFrame(
      LIN_ID.TP_MASTER_TO_SLAVE,
      [TRUMA_NAD, 0x21, 0x00, 0x00, 0x22, 0xff, 0xff, 0xff],
      breakBytes,
    ),
  );
  out.push(
    ...transferFrames(
      LIN_ID.TP_SLAVE_TO_MASTER,
      SID.REQUEST_UPLOAD + 0x40,
      statusBuffer(
        COMMAND_STATUS.cidWrite,
        0x12,
        statusPayload().subarray(0, COMMAND_STATUS.writeLen),
      ),
      breakBytes,
    ),
  );

  // The clock buffer, which is a different command id.
  out.push(
    ...transferFrames(
      LIN_ID.TP_MASTER_TO_SLAVE,
      SID.DOWNLOAD,
      statusBuffer(COMMAND_TIME.cid, 0x13, timePayload()),
      breakBytes,
    ),
  );

  return out;
}

/**
 * Turn a byte stream into capture events, pacing the timestamps as 9600 baud
 * would: a byte takes about 1.04 ms, and the chunking mimics a UART delivering
 * whatever had accumulated.
 */
export function pacedCapture(bytes: number[], chunkSize = 4, startMs = 0): CaptureEvent[] {
  const MS_PER_BYTE = 10 / 9.6;
  const out: CaptureEvent[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.slice(i, i + chunkSize);
    out.push({
      kind: 'rx',
      tMs: Math.round((startMs + (i + slice.length) * MS_PER_BYTE) * 1000) / 1000,
      bytes: Uint8Array.from(slice),
    });
  }
  return out;
}
