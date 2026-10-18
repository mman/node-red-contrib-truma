/**
 * The display frames, LIN ids 0x20, 0x21 and 0x22.
 *
 * The CP Plus broadcasts these constantly and they mirror what is on its
 * screen. They are read-only - settings cannot be changed through them - and
 * inetbox.py notes it is not even clear whether a real iNet box looks at them
 * at all. They are useful to us because they arrive without any handshake, so
 * a purely passive listener sees them immediately.
 *
 * The two temperatures in 0x20 and 0x21 are packed into three bytes as a pair
 * of twelve-bit values sharing the middle byte's nibbles, which is why they do
 * not look like the sixteen-bit fields in the status buffers.
 *
 * Several bytes have no known meaning. They are decoded as raw numbers rather
 * than dropped: they are the raw material for working out what is left.
 */

import { LIN_ID } from '../lin/pid.js';
import {
  CP_PLUS_DISPLAY_STATUS,
  ENERGY_MIX_DISPLAY,
  ENERGY_MODE,
  ENERGY_MODE_2,
  HEATING_STATUS,
  HEATING_STATUS_2,
  VENT_MODE,
  VENT_OR_OPERATING_LEVEL,
  VENT_OR_OPERATING_STATE,
  enumerate,
  tempFromCode,
  voltageFromByte,
  type Enumerated,
} from './conversions.js';

export interface DisplayFields {
  /** °C, or null when the setpoint is off. */
  targetTempRoom?: number | null;
  targetTempWater?: number | null;
  currentTempRoom?: number | null;
  currentTempWater?: number | null;
  energyMix?: Enumerated;
  energyMode?: Enumerated;
  energyMode2?: Enumerated;
  ventMode?: Enumerated;
  /**
   * Byte 5 of frame 0x21, split into its two nibbles. See
   * VENT_OR_OPERATING_LEVEL for why this is not one enumeration.
   */
  ventOrOperatingLevel?: Enumerated;
  ventOrOperatingState?: Enumerated;
  voltage?: number;
  cpPlusDisplayStatus?: Enumerated;
  heatingStatus?: Enumerated;
  heatingStatus2?: Enumerated;
  /** Bytes with no known meaning, keyed `frame_<id>_byte_<n>`. */
  unknown: Record<string, number>;
}

/** The first of the pair: low byte plus the low nibble of the shared byte. */
function low12(data: Uint8Array, lowByte: number, sharedByte: number): number {
  return data[lowByte]! | ((data[sharedByte]! & 0x0f) << 8);
}

/** The second of the pair: high byte plus the high nibble of the shared byte. */
function high12(data: Uint8Array, highByte: number, sharedByte: number): number {
  return (data[highByte]! << 4) | ((data[sharedByte]! & 0xf0) >> 4);
}

function unknownBytes(id: number, data: Uint8Array, offsets: number[]): Record<string, number> {
  const out: Record<string, number> = {};
  const name = id.toString(16).padStart(2, '0');
  for (const offset of offsets) out[`frame_${name}_byte_${offset}`] = data[offset]!;
  return out;
}

/** True for the LIN ids this module can decode. */
export function isDisplayFrame(id: number): boolean {
  return id === LIN_ID.DISPLAY_0 || id === LIN_ID.DISPLAY_1 || id === LIN_ID.DISPLAY_2;
}

/**
 * Decode one display frame's eight data bytes.
 *
 * Returns undefined for an id this module does not handle, so the caller can
 * tell "not a display frame" from "a display frame with nothing in it".
 */
export function decodeDisplayFrame(id: number, data: Uint8Array): DisplayFields | undefined {
  if (data.length < 8) return undefined;

  switch (id) {
    case LIN_ID.DISPLAY_0:
      return {
        targetTempRoom: tempFromCode(low12(data, 0, 1)),
        targetTempWater: tempFromCode(high12(data, 2, 1)),
        energyMix: enumerate(ENERGY_MIX_DISPLAY, data[3]!),
        energyMode: enumerate(ENERGY_MODE, data[4]!),
        energyMode2: enumerate(ENERGY_MODE_2, data[5]! & 0x0f),
        ventMode: enumerate(VENT_MODE, data[5]! >> 4),
        unknown: unknownBytes(id, data, [6, 7]),
      };

    case LIN_ID.DISPLAY_1:
      return {
        currentTempRoom: tempFromCode(low12(data, 0, 1)),
        currentTempWater: tempFromCode(high12(data, 2, 1)),
        ventOrOperatingLevel: enumerate(VENT_OR_OPERATING_LEVEL, data[5]! >> 4),
        ventOrOperatingState: enumerate(VENT_OR_OPERATING_STATE, data[5]! & 0x0f),
        unknown: unknownBytes(id, data, [3, 4, 6, 7]),
      };

    case LIN_ID.DISPLAY_2:
      return {
        voltage: voltageFromByte(data[0]!),
        cpPlusDisplayStatus: enumerate(CP_PLUS_DISPLAY_STATUS, data[1]!),
        heatingStatus: enumerate(HEATING_STATUS, data[2]!),
        heatingStatus2: enumerate(HEATING_STATUS_2, data[3]!),
        unknown: unknownBytes(id, data, [4, 5, 6, 7]),
      };

    default:
      return undefined;
  }
}

/**
 * Pack a pair of twelve-bit values back into three bytes. Only used for
 * building test fixtures, but it belongs next to the unpacking it inverts.
 */
export function packTempPair(first: number, second: number): [number, number, number] {
  return [first & 0xff, ((first >> 8) & 0x0f) | ((second & 0x0f) << 4), (second >> 4) & 0xff];
}
