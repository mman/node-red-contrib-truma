/**
 * What the iNet box says on the bus, byte for byte, with provenance.
 *
 * Every constant here was read off real captures of a genuine iNet box
 * answering a CP Plus, not taken from documentation - counts are from the
 * whole capture set as of 2026-10-19. The responder in slave.ts composes its
 * answers from these; the shadow conformance tests replay the captures and
 * hold the responder to them.
 *
 * Pure data and matchers. No state, no I/O.
 */

import { TRUMA_IDENTIFIER, TRUMA_NAD } from './decoder.js';
import { NAD_BROADCAST, segment } from '../lin/transport.js';

/** The two bytes of the identifier the box echoes at the head of every transfer payload. */
export const IDENTIFIER_TAIL: readonly number[] = [0x00, 0x1f];

/**
 * Frame 0x18, which only the iNet box answers: the data-pending flag.
 * `FE FF…` while it has nothing to upload (every idle poll, thousands of
 * them), `FF…` from the moment an upload is pending until the first poll
 * after the last buffer has gone.
 */
export const DATA_PENDING_IDLE: readonly number[] = [
  0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
];
export const DATA_PENDING_READY: readonly number[] = [
  0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
];

/**
 * Read by Identifier answers, keyed by the request's identifier (selector)
 * byte. Three pages were ever asked of the box:
 *
 *   0x00  broadcast (NAD 0x7F) `7f 06 b2 00 17 46 00 1f`, 5907 answers seen
 *   0x20  addressed (NAD 0x03) `03 06 b2 20 17 46 00 1f`, during registration
 *   0x22  addressed (NAD 0x03) `03 06 b2 22 17 46 00 1f`, during registration
 *
 * Page 0x23 is asked of the other two slaves only. Anything else is left
 * unanswered, as the real box leaves it.
 */
export const IDENTIFIER_PAGE_ANSWERS: Readonly<Record<number, readonly number[]>> = {
  0x00: [0x03, 0x06, 0xf2, 0x17, 0x46, 0x00, 0x1f, 0x00],
  0x20: [0x03, 0x04, 0xf2, 0x03, 0x01, 0x05, 0xff, 0xff],
  0x22: [0x03, 0x04, 0xf2, 0x03, 0x07, 0x00, 0xff, 0xff],
};

/** Truma heartbeat `03 05 b9 00 1f 00 00 ff`, answered 979 of 982 times seen. */
export const HEARTBEAT_ANSWER: readonly number[] = [0x03, 0x02, 0xf9, 0x00, 0xff, 0xff, 0xff, 0xff];

/** Acknowledgement of a completed 0xBB download, 44 of 44 seen. */
export const DOWNLOAD_ACK: readonly number[] = [0x03, 0x01, 0xfb, 0xff, 0xff, 0xff, 0xff, 0xff];

/**
 * Acknowledgement of Assign NAD. Sent once, when the panel's "PR SET" pairs
 * the box; never asked again after a slave or master restart. Harmless to
 * answer whenever asked.
 */
export const ASSIGN_NAD_ACK: readonly number[] = [0x03, 0x01, 0xf0, 0xff, 0xff, 0xff, 0xff, 0xff];

/** Service ids on the bus, request and response. */
export const SID_ASSIGN_NAD = 0xb0;
export const SID_READ_BY_IDENTIFIER = 0xb2;
export const SID_HEARTBEAT = 0xb9;
export const SID_REQUEST_UPLOAD = 0xba;
export const SID_DOWNLOAD = 0xbb;
/** The response id of an upload: 0xBA + 0x40. */
export const UPLOAD_SID = 0xfa;

/**
 * The first frame of every upload the real box sent: NAD, first-frame PCI
 * with length 0x29 = 41 (the SID plus 40 bytes: the two identifier bytes and
 * a 38-byte buffer), the SID, then the first four payload bytes.
 */
export const UPLOAD_FIRST_FRAME: readonly number[] = [
  0x03, 0x10, 0x29, 0xfa, 0x00, 0x1f, 0x00, 0x1e,
];

/** The shape every transport request and message has once reassembled. */
export interface TpLike {
  nad: number;
  sid: number;
  /** Bytes after the SID. */
  payload: Uint8Array;
}

function startsWith(payload: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  if (payload.length < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (payload[offset + i] !== prefix[i]) return false;
  return true;
}

const IDENTIFIER = Array.from(TRUMA_IDENTIFIER);

/**
 * The selector page of a Read by Identifier aimed at the box, or undefined
 * when the request is for some other device or not a Read by Identifier.
 * The request carries `<page> <supplier16> <function16>`; the box answers
 * when the identifier is its own, whether the NAD is broadcast or its own.
 */
export function readByIdentifierPage(msg: TpLike): number | undefined {
  if (msg.sid !== SID_READ_BY_IDENTIFIER) return undefined;
  if (msg.nad !== NAD_BROADCAST && msg.nad !== TRUMA_NAD) return undefined;
  if (msg.payload.length < 5 || !startsWith(msg.payload, IDENTIFIER, 1)) return undefined;
  return msg.payload[0]!;
}

/** True for the Truma heartbeat addressed to the box. */
export function isHeartbeat(msg: TpLike): boolean {
  return (
    msg.sid === SID_HEARTBEAT && msg.nad === TRUMA_NAD && startsWith(msg.payload, IDENTIFIER_TAIL)
  );
}

/** True for the CP Plus asking the box to upload what it has pending. */
export function isUploadRequest(msg: TpLike): boolean {
  return (
    msg.sid === SID_REQUEST_UPLOAD &&
    msg.nad === TRUMA_NAD &&
    startsWith(msg.payload, IDENTIFIER_TAIL)
  );
}

/** True for a completed download of a status buffer to the box. */
export function isDownload(msg: TpLike): boolean {
  return (
    msg.sid === SID_DOWNLOAD && msg.nad === TRUMA_NAD && startsWith(msg.payload, IDENTIFIER_TAIL)
  );
}

/** True for Assign NAD carrying the box's identifier and its address. */
export function isAssignNad(msg: TpLike): boolean {
  return (
    msg.sid === SID_ASSIGN_NAD &&
    msg.nad === NAD_BROADCAST &&
    startsWith(msg.payload, IDENTIFIER) &&
    msg.payload[msg.payload.length - 1] === TRUMA_NAD
  );
}

/**
 * The seven 0x3D data fields that carry one 38-byte status buffer up to the
 * CP Plus, exactly as the real box segments them. The buffer is the output
 * of encodeStatusBuffer, which already pads to 38.
 */
export function uploadFrames(buffer: Uint8Array): Uint8Array[] {
  if (buffer.length !== 38)
    throw new Error(`an upload carries a 38-byte buffer, got ${buffer.length}`);
  return segment(TRUMA_NAD, UPLOAD_SID, Uint8Array.from([...IDENTIFIER_TAIL, ...buffer]));
}
