/**
 * Air conditioning: frames 0x17 and 0x08, and command id 0x34.
 *
 * None of this appears in inetbox.py or in the WomoLIN notes, which cover the
 * Combi heater only. It was worked out from a single capture in which the
 * operator sent eight SMS commands to a real iNet box - vent at three fan
 * speeds, cool at 22 °C at four fan speeds, then off - which varies mode and
 * speed independently and so separates the two bytes rather than confounding
 * them.
 *
 * Three carriers, all agreeing:
 *
 *   0x17  <ambient16> <setpoint16> <speed> <mode> 00 ff
 *         Broadcast continuously, like the display frames.
 *
 *   0x08  <setpoint16> <speed> <mode> 00 00 7b ff
 *         Sent only in short bursts, at the moment something changes.
 *
 *   cid 0x34  <mode> 00 <speed> 01 <setpoint16> 00 00 00 00 <water16>
 *         Uploaded by the iNet box over the transport layer, alongside the
 *         heating settings buffer.
 *
 * Bytes 0-1 of 0x17 are the air conditioner's own sensor: the same value is
 * carried at offset 0x08 of the read form the CP Plus pushes under cid 0x35,
 * beside the Combi's room reading, and it climbed from 6 to 13 °C over an
 * hour of the unit heating while the Combi's reading stayed within a degree.
 */

import { LIN_ID } from '../lin/pid.js';
import { enumerate, tempFromCode, type Enumerated } from './conversions.js';

/**
 * What the air conditioner is doing.
 *
 * The panel offers four modes - vent, cool, hot and auto - and the codes run
 * sequentially from 0x04 in that order. `vent` and `cool` were attested first:
 * an SMS naming each produced the corresponding byte. `hot` and `auto` were
 * then set on their own from the Truma app, each in its own capture, and the
 * box uploaded 0x06 and 0x07 for them - so all four rest on a command that
 * named the mode, not on the order of a menu.
 */
export const AC_MODE: Readonly<Record<number, string>> = {
  0x00: 'off',
  0x04: 'vent',
  0x05: 'cool',
  0x06: 'hot',
  0x07: 'auto',
};

/**
 * Fan speed. The panel and the SMS interface offer low, mid, high and night;
 * 0x70 appears when the unit is switched off. 0x77 is what the real box
 * uploads for the fan in `auto` mode - twice in the panel walk-through and in
 * every auto command from the app, whose fan selector is greyed out in that
 * mode - while frame 0x17 keeps reporting the speed the unit actually picked.
 * So it is a request for the unit to choose, not a speed: the planner writes
 * it whenever the mode is auto and refuses a chosen speed there, and nothing
 * can ask for it by name.
 */
export const AC_FAN_SPEED: Readonly<Record<number, string>> = {
  0x70: 'off',
  0x71: 'low',
  0x72: 'mid',
  0x73: 'high',
  0x74: 'night',
  0x77: 'auto',
};

export interface AcFields {
  mode: Enumerated;
  fanSpeed: Enumerated;
  /** Target temperature in °C, or null when not cooling. */
  targetTemp: number | null;
  /**
   * A second temperature carried only by frame 0x17. Probably the unit's own
   * sensor; see the note at the top of this file.
   */
  ambientTemp?: number | null;
  /** Bytes with no known meaning, keyed `frame_<id>_byte_<n>`. */
  unknown: Record<string, number>;
}

function u16(data: Uint8Array, offset: number): number {
  return data[offset]! | (data[offset + 1]! << 8);
}

/** True for the frame ids this module decodes. */
export function isAcFrame(id: number): boolean {
  return id === LIN_ID.AC_STATUS || id === LIN_ID.AC_CHANGE;
}

/**
 * Decode one air-conditioning frame.
 *
 * Returns undefined for an id this module does not handle, so a caller can
 * tell "not an AC frame" from "an AC frame with nothing in it".
 */
export function decodeAcFrame(id: number, data: Uint8Array): AcFields | undefined {
  if (data.length < 8) return undefined;
  const name = id.toString(16).padStart(2, '0');

  if (id === LIN_ID.AC_STATUS) {
    return {
      ambientTemp: tempFromCode(u16(data, 0)),
      targetTemp: tempFromCode(u16(data, 2)),
      fanSpeed: enumerate(AC_FAN_SPEED, data[4]!),
      mode: enumerate(AC_MODE, data[5]!),
      unknown: { [`frame_${name}_byte_6`]: data[6]!, [`frame_${name}_byte_7`]: data[7]! },
    };
  }

  if (id === LIN_ID.AC_CHANGE) {
    return {
      targetTemp: tempFromCode(u16(data, 0)),
      fanSpeed: enumerate(AC_FAN_SPEED, data[2]!),
      mode: enumerate(AC_MODE, data[3]!),
      unknown: {
        [`frame_${name}_byte_4`]: data[4]!,
        [`frame_${name}_byte_5`]: data[5]!,
        [`frame_${name}_byte_6`]: data[6]!,
        [`frame_${name}_byte_7`]: data[7]!,
      },
    };
  }

  return undefined;
}
