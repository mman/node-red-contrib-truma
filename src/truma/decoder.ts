/**
 * Turns LIN frames into Truma-level events.
 *
 * This is where the generic LIN layers meet Truma's own conventions: that the
 * iNet box lives at node address 0x03 with identifier 17 46 00 1F, that frame
 * 0x18 carries a one-byte "I have an update" flag, and that the payload of a
 * 0xBA/0xBB transfer is two bytes of echoed identifier followed by a status
 * buffer.
 *
 * Both directions of the transport layer are reassembled. inetbox.py only ever
 * reassembled master-to-slave and merely logged the other direction, which is
 * why it could not see what a real iNet box uploads - and that upload is
 * exactly what we need in order to learn the control path without transmitting
 * anything ourselves.
 */

import type { LinEvent } from '../lin/framer.js';
import { LIN_ID } from '../lin/pid.js';
import {
  NAD_BROADCAST,
  RSID_NEGATIVE,
  RSID_OFFSET,
  TpReassembler,
  serviceName,
  type TpMessage,
} from '../lin/transport.js';
import { decodeAcFrame, isAcFrame, type AcFields } from './ac.js';
import { decodeDisplayFrame, isDisplayFrame, type DisplayFields } from './display.js';
import {
  StatusBufferError,
  decodeStatusBuffer,
  hasStatusBufferPreamble,
  type StatusBuffer,
} from './statusbuffer.js';

/** Node address a Truma iNet box answers to. */
export const TRUMA_NAD = 0x03;

/** The iNet box's LIN slave identifier. */
export const TRUMA_IDENTIFIER = Uint8Array.from([0x17, 0x46, 0x00, 0x1f]);

/**
 * The last two identifier bytes, which Truma echoes at the start of a transfer
 * payload and inside a heartbeat request.
 */
export const TRUMA_IDENTIFIER_TAIL = TRUMA_IDENTIFIER.subarray(2);

export const SID = {
  ASSIGN_NAD: 0xb0,
  READ_BY_IDENTIFIER: 0xb2,
  /** Not in the LIN specification; named from observed behaviour. */
  HEARTBEAT: 0xb9,
  /** CP Plus asks the iNet box to upload its settings. */
  REQUEST_UPLOAD: 0xba,
  /** CP Plus pushes its current settings down to the iNet box. */
  DOWNLOAD: 0xbb,
} as const;

/** Which end of the bus a message came from, derived from the LIN frame id. */
export type TrumaDirection = 'from-cp-plus' | 'from-inetbox';

export interface TrumaDisplayEvent {
  kind: 'display';
  id: number;
  fields: DisplayFields;
  tMs: number;
}

export interface TrumaAcEvent {
  kind: 'ac';
  id: number;
  fields: AcFields;
  tMs: number;
}

export interface TrumaDataPendingEvent {
  kind: 'data-pending';
  /** Raw flag byte: 0xFE means "waiting for updates", 0xFF "update ready". */
  flag: number;
  updateReady: boolean;
  tMs: number;
}

export interface TrumaStatusBufferEvent {
  kind: 'status-buffer';
  direction: TrumaDirection;
  /** Service identifier the buffer travelled under. */
  sid: number;
  buffer: StatusBuffer;
  tMs: number;
}

export interface TrumaServiceEvent {
  kind: 'service';
  direction: TrumaDirection;
  nad: number;
  sid: number;
  name: string;
  payload: Uint8Array;
  /** True when the message is a response rather than a request. */
  isResponse: boolean;
  /** True for an explicit negative response. */
  negative: boolean;
  /** False when addressed to some other slave. */
  forUs: boolean;
  tMs: number;
}

export interface TrumaUnansweredEvent {
  kind: 'unanswered';
  id: number;
  tMs: number;
}

/**
 * A transport slot the master filled with all-ones because it had nothing to
 * send. Seen roughly once a second on a real idle bus.
 *
 * Worth a kind of its own rather than being pushed through the reassembler:
 * 0xFF is not a legal node address and 0xF is not a legal PCI, so reassembly
 * would report a protocol error for what is in fact completely normal traffic.
 */
export interface TrumaIdleSlotEvent {
  kind: 'idle-slot';
  id: number;
  tMs: number;
}

export interface TrumaProblemEvent {
  kind: 'problem';
  /** `checksum` is a LIN frame error, the rest come from higher layers. */
  reason: 'checksum' | 'transport' | 'status-buffer' | 'noise';
  detail: string;
  tMs: number;
}

export type TrumaEvent =
  | TrumaDisplayEvent
  | TrumaAcEvent
  | TrumaDataPendingEvent
  | TrumaStatusBufferEvent
  | TrumaServiceEvent
  | TrumaUnansweredEvent
  | TrumaIdleSlotEvent
  | TrumaProblemEvent;

export interface DecoderStats {
  displayFrames: number;
  acFrames: number;
  statusBuffers: number;
  statusBufferChecksumBad: number;
  serviceMessages: number;
  dataPending: number;
  idleSlots: number;
  problems: number;
  /** Messages addressed to a node address that is not ours or broadcast. */
  foreignNad: number;
}

export class TrumaDecoder {
  /** One reassembler per direction; they interleave on the bus. */
  private readonly fromMaster = new TpReassembler();
  private readonly fromSlave = new TpReassembler();

  readonly stats: DecoderStats = {
    displayFrames: 0,
    acFrames: 0,
    statusBuffers: 0,
    statusBufferChecksumBad: 0,
    serviceMessages: 0,
    dataPending: 0,
    idleSlots: 0,
    problems: 0,
    foreignNad: 0,
  };

  reset(): void {
    this.fromMaster.reset();
    this.fromSlave.reset();
  }

  push(events: Iterable<LinEvent>): TrumaEvent[] {
    const out: TrumaEvent[] = [];
    for (const event of events) out.push(...this.pushOne(event));
    return out;
  }

  private pushOne(event: LinEvent): TrumaEvent[] {
    if (event.kind === 'discarded') {
      this.stats.problems += 1;
      return [
        {
          kind: 'problem',
          reason: 'noise',
          detail: `${event.bytes.length} byte(s) could not be framed (${event.reason})`,
          tMs: event.tMs,
        },
      ];
    }

    if (event.kind === 'unanswered-header') {
      return [{ kind: 'unanswered', id: event.id, tMs: event.tMs }];
    }

    const { id, data, tMs } = event;

    if (!event.checksumOk) {
      // A frame that fails its checksum must not reach the transport layer:
      // feeding a corrupt frame into reassembly would corrupt the message and
      // then look like a protocol error somewhere else entirely.
      this.stats.problems += 1;
      return [
        {
          kind: 'problem',
          reason: 'checksum',
          detail: `frame 0x${id.toString(16)} checksum ${event.checksum
            .toString(16)
            .padStart(2, '0')}, expected different (${event.checksumKind})`,
          tMs,
        },
      ];
    }

    if (isDisplayFrame(id)) {
      const fields = decodeDisplayFrame(id, data);
      if (!fields) return [];
      this.stats.displayFrames += 1;
      return [{ kind: 'display', id, fields, tMs }];
    }

    if (isAcFrame(id)) {
      const fields = decodeAcFrame(id, data);
      if (!fields) return [];
      this.stats.acFrames += 1;
      return [{ kind: 'ac', id, fields, tMs }];
    }

    if (id === LIN_ID.DATA_PENDING) {
      const flag = data[0]!;
      this.stats.dataPending += 1;
      return [{ kind: 'data-pending', flag, updateReady: flag === 0xff, tMs }];
    }

    if (id === LIN_ID.TP_MASTER_TO_SLAVE || id === LIN_ID.TP_SLAVE_TO_MASTER) {
      // An all-ones data field is the bus at rest, not a message. Feeding it to
      // the reassembler would read 0xFF as a node address and 0xF as a PCI, and
      // report a protocol error for ordinary idle traffic.
      if (data.every((b) => b === 0xff)) {
        this.stats.idleSlots += 1;
        return [{ kind: 'idle-slot', id, tMs }];
      }

      const direction: TrumaDirection =
        id === LIN_ID.TP_MASTER_TO_SLAVE ? 'from-cp-plus' : 'from-inetbox';
      const reassembler = id === LIN_ID.TP_MASTER_TO_SLAVE ? this.fromMaster : this.fromSlave;
      const out: TrumaEvent[] = [];
      for (const result of reassembler.push(data)) {
        if (result.kind === 'problem') {
          this.stats.problems += 1;
          out.push({ kind: 'problem', reason: 'transport', detail: result.detail, tMs });
          continue;
        }
        out.push(...this.onTpMessage(result, direction, tMs));
      }
      return out;
    }

    return [];
  }

  private onTpMessage(message: TpMessage, direction: TrumaDirection, tMs: number): TrumaEvent[] {
    const { nad, sid, payload } = message;
    const forUs = nad === TRUMA_NAD || nad === NAD_BROADCAST;
    if (!forUs) this.stats.foreignNad += 1;

    // A transfer carries two bytes of echoed identifier and then a status
    // buffer. Both the request (0xBB) and the response to an upload request
    // (0xBA + 0x40) use this shape.
    const isTransfer =
      sid === SID.DOWNLOAD ||
      sid === SID.REQUEST_UPLOAD ||
      sid === SID.DOWNLOAD + RSID_OFFSET ||
      sid === SID.REQUEST_UPLOAD + RSID_OFFSET;

    if (isTransfer && payload.length > TRUMA_IDENTIFIER_TAIL.length) {
      const body = payload.subarray(TRUMA_IDENTIFIER_TAIL.length);
      if (hasStatusBufferPreamble(body)) {
        try {
          const buffer = decodeStatusBuffer(body);
          this.stats.statusBuffers += 1;
          if (!buffer.checksumOk) this.stats.statusBufferChecksumBad += 1;
          return [{ kind: 'status-buffer', direction, sid, buffer, tMs }];
        } catch (err) {
          this.stats.problems += 1;
          return [
            {
              kind: 'problem',
              reason: 'status-buffer',
              detail: err instanceof StatusBufferError ? err.message : String(err),
              tMs,
            },
          ];
        }
      }
    }

    this.stats.serviceMessages += 1;
    return [
      {
        kind: 'service',
        direction,
        nad,
        sid,
        name: serviceName(sid),
        payload,
        // Responses echo the request's SID with 0x40 added, so anything at or
        // above that range coming back from the slave is a response.
        isResponse: direction === 'from-inetbox',
        negative: sid === RSID_NEGATIVE,
        forUs,
        tMs,
      },
    ];
  }
}
