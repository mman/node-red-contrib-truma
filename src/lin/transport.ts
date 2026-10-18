/**
 * The LIN 2.x diagnostic transport layer, carried in frames 0x3C and 0x3D.
 *
 * This is LIN's own segmentation scheme, not ISO 15765: each eight-byte frame
 * begins with a node address and a PCI byte, and messages longer than a single
 * frame are split into a first frame plus consecutive frames.
 *
 * Deliberately generic. Nothing Truma-specific lives here - not the node
 * address we care about, not the identifier echo that Truma puts at the start
 * of its payloads. That belongs in src/truma/, so this module stays a plain
 * reading of the LIN specification and can be tested as such.
 */

/** Addresses every slave is required to listen to. */
export const NAD_BROADCAST = 0x7f;
/** Not a legal slave address, which is what makes the framer's probe safe. */
export const NAD_UNASSIGNED = 0x00;

/** Positive responses echo the request's SID with this added. */
export const RSID_OFFSET = 0x40;
/** A response carrying this instead of an RSID reports a failure. */
export const RSID_NEGATIVE = 0x7f;

export const SERVICE_ID_NAMES: Readonly<Record<number, string>> = {
  0xb0: 'Assign NAD',
  0xb1: 'Assign Frame Identifier',
  0xb2: 'Read by Identifier',
  0xb3: 'Conditional Change NAD',
  0xb4: 'Data Dump',
  0xb5: 'Assign NAD via Slave Node Position Detection',
  0xb6: 'Save Configuration',
  0xb7: 'Assign Frame Identifier Range',
  // Not part of the LIN specification - these are Truma's own services,
  // named from observed behaviour rather than from any documentation.
  0xb9: 'Heartbeat (Truma)',
  0xba: 'Request Data Upload (Truma)',
  0xbb: 'Data Download (Truma)',
};

/** A human label for a service or response identifier. */
export function serviceName(sid: number): string {
  const direct = SERVICE_ID_NAMES[sid];
  if (direct) return direct;
  if (sid === RSID_NEGATIVE) return 'Negative response';
  const request = SERVICE_ID_NAMES[sid - RSID_OFFSET];
  if (request) return `Response to ${request}`;
  return `unknown (0x${sid.toString(16).padStart(2, '0')})`;
}

export type TpFrameType = 'single' | 'first' | 'consecutive' | 'reserved';

export interface TpFrame {
  nad: number;
  type: TpFrameType;
  /** Service (or response) identifier. Absent on consecutive frames. */
  sid?: number;
  /** Total message length in bytes including the SID. Absent on consecutive frames. */
  length?: number;
  /** Sequence number, 1..15 wrapping. Consecutive frames only. */
  sequenceNumber?: number;
  /** Message bytes carried by this frame, excluding the SID. */
  payload: Uint8Array;
}

/**
 * Split one transport frame's eight data bytes into its parts.
 *
 * The length field of a single or first frame counts the SID, so the payload a
 * complete message carries is one byte shorter than `length`.
 */
export function parseTpFrame(data: Uint8Array): TpFrame {
  if (data.length < 2) throw new Error(`transport frame too short: ${data.length} bytes`);
  const nad = data[0]!;
  const pci = data[1]!;
  const kind = pci >> 4;

  if (kind === 0x0) {
    const length = pci & 0x0f;
    const sid = data[2];
    return {
      nad,
      type: 'single',
      sid,
      length,
      // `length` counts the SID, so one less byte of payload follows it.
      payload: data.slice(3, 3 + Math.max(0, length - 1)),
    };
  }

  if (kind === 0x1) {
    // Twelve-bit length: the low nibble of the PCI is the high nibble of it.
    const length = ((pci & 0x0f) << 8) | data[2]!;
    return { nad, type: 'first', sid: data[3], length, payload: data.slice(4) };
  }

  if (kind === 0x2) {
    return { nad, type: 'consecutive', sequenceNumber: pci & 0x0f, payload: data.slice(2) };
  }

  return { nad, type: 'reserved', payload: data.slice(2) };
}

export interface TpMessage {
  kind: 'message';
  nad: number;
  sid: number;
  /** Message bytes after the SID, trimmed to the advertised length. */
  payload: Uint8Array;
  /** True when assembled from a first frame plus consecutive frames. */
  segmented: boolean;
}

export interface TpProblem {
  kind: 'problem';
  reason:
    | 'consecutive-without-first'
    | 'sequence-gap'
    | 'nad-mismatch'
    | 'first-frame-interrupted'
    | 'reserved-pci';
  detail: string;
}

export type TpResult = TpMessage | TpProblem;

/**
 * Reassembles one direction of the transport layer.
 *
 * One instance per direction: master-to-slave and slave-to-master are
 * independent conversations that interleave on the bus, and feeding both into a
 * single reassembler would splice unrelated messages together. inetbox.py only
 * ever reassembled the master-to-slave direction, which is why it could not
 * observe what a real iNet box uploads.
 */
export class TpReassembler {
  private nad = 0;
  private sid = 0;
  private expected = 0;
  private parts: number[] = [];
  private nextSequence = 1;
  private assembling = false;

  reset(): void {
    this.assembling = false;
    this.parts = [];
  }

  /** True while a first frame is waiting for its consecutive frames. */
  get inProgress(): boolean {
    return this.assembling;
  }

  push(data: Uint8Array): TpResult[] {
    const frame = parseTpFrame(data);
    const out: TpResult[] = [];

    switch (frame.type) {
      case 'single':
        if (this.assembling) {
          out.push({
            kind: 'problem',
            reason: 'first-frame-interrupted',
            detail: `single frame for SID 0x${frame.sid?.toString(16)} arrived while ${this.parts.length} of ${this.expected} bytes were still outstanding`,
          });
          this.reset();
        }
        out.push({
          kind: 'message',
          nad: frame.nad,
          sid: frame.sid ?? 0,
          payload: frame.payload,
          segmented: false,
        });
        return out;

      case 'first':
        if (this.assembling) {
          out.push({
            kind: 'problem',
            reason: 'first-frame-interrupted',
            detail: `new first frame arrived with ${this.parts.length} of ${this.expected} bytes outstanding`,
          });
        }
        this.nad = frame.nad;
        this.sid = frame.sid ?? 0;
        // The advertised length counts the SID, which has already been read.
        this.expected = Math.max(0, (frame.length ?? 0) - 1);
        this.parts = Array.from(frame.payload);
        this.nextSequence = 1;
        this.assembling = true;
        // A first frame whose own payload already satisfies the length needs no
        // continuation. Not seen on this bus, but cheap to handle correctly.
        if (this.parts.length >= this.expected) out.push(this.complete());
        return out;

      case 'consecutive': {
        if (!this.assembling) {
          out.push({
            kind: 'problem',
            reason: 'consecutive-without-first',
            detail: `consecutive frame ${frame.sequenceNumber} with no first frame in progress`,
          });
          return out;
        }
        if (frame.nad !== this.nad) {
          // A continuation addressed to a different node cannot belong to the
          // message in progress. Splicing it in would hand one slave's bytes
          // to another's message with no complaint. Never seen on this bus -
          // the master does not interleave - but three slaves share 0x3D, so
          // the case is real.
          out.push({
            kind: 'problem',
            reason: 'nad-mismatch',
            detail: `consecutive frame from NAD 0x${frame.nad.toString(16)} while assembling a message from NAD 0x${this.nad.toString(16)}`,
          });
          this.reset();
          return out;
        }
        if (frame.sequenceNumber !== this.nextSequence) {
          out.push({
            kind: 'problem',
            reason: 'sequence-gap',
            detail: `expected consecutive frame ${this.nextSequence}, got ${frame.sequenceNumber}`,
          });
          this.reset();
          return out;
        }
        this.parts.push(...frame.payload);
        this.nextSequence = (this.nextSequence % 15) + 1;
        if (this.parts.length >= this.expected) out.push(this.complete());
        return out;
      }

      case 'reserved':
        out.push({
          kind: 'problem',
          reason: 'reserved-pci',
          detail: `PCI 0x${data[1]!.toString(16)} is reserved`,
        });
        return out;
    }
  }

  private complete(): TpMessage {
    const payload = Uint8Array.from(this.parts.slice(0, this.expected));
    const message: TpMessage = {
      kind: 'message',
      nad: this.nad,
      sid: this.sid,
      payload,
      segmented: true,
    };
    this.reset();
    return message;
  }
}

/**
 * Split a message into transport frames addressed to `nad`.
 *
 * Unused while we only observe the bus, but kept here next to the parsing it
 * mirrors. The shape follows what inetbox.py sends and what the CP Plus has
 * been seen to accept: a first frame carrying four payload bytes, then
 * consecutive frames of six.
 */
export function segment(nad: number, sid: number, payload: Uint8Array): Uint8Array[] {
  const length = payload.length + 1; // the SID counts toward the length
  if (length > 0x0fff) throw new Error(`message too long for LIN transport: ${length} bytes`);

  if (payload.length <= 5) {
    // Fits in a single frame: NAD, PCI, SID, up to five payload bytes.
    const frame = new Uint8Array(8).fill(0xff);
    frame[0] = nad;
    frame[1] = length & 0x0f;
    frame[2] = sid;
    frame.set(payload, 3);
    return [frame];
  }

  const first = new Uint8Array(8);
  first[0] = nad;
  first[1] = 0x10 | ((length >> 8) & 0x0f);
  first[2] = length & 0xff;
  first[3] = sid;
  first.set(payload.subarray(0, 4), 4);

  const out = [first];
  let offset = 4;
  let sequence = 1;
  while (offset < payload.length) {
    const frame = new Uint8Array(8);
    frame[0] = nad;
    frame[1] = 0x20 | sequence;
    frame.set(payload.subarray(offset, offset + 6), 2);
    out.push(frame);
    offset += 6;
    sequence = (sequence % 15) + 1;
  }
  return out;
}
