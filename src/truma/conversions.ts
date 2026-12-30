/**
 * Scaling and enumerations for the values Truma puts in its status buffers.
 *
 * Every enumeration is exposed as plain data so that consumers get both the raw
 * code and a label. inetbox.py translated codes to localised strings inside the
 * decoder and published only the string, which loses information when a code
 * turns up that nobody has seen yet - and on a bus this incompletely
 * reverse-engineered, that happens. Here an unrecognised code still decodes,
 * and says so.
 */

/**
 * Temperatures travel as tenths of a Kelvin. These three values all mean "not
 * set" rather than a temperature; 0x0000 is what inetbox.py writes to turn a
 * setpoint off, while 0xAAA and 0xAAAA are what the CP Plus sends.
 */
export const TEMP_OFF_CODES: readonly number[] = [0x0000, 0x0aaa, 0xaaaa];

/** Decode a temperature code to °C, or null when it means "not set". */
export function tempFromCode(code: number): number | null {
  if (TEMP_OFF_CODES.includes(code)) return null;
  // Tenths of a Kelvin. Rounded to one decimal to avoid binary-float artefacts
  // such as 19.000000000000004.
  return Math.round((code / 10 - 273) * 10) / 10;
}

/**
 * Encode °C back to a temperature code. Null, and anything below 5 °C, becomes
 * the "not set" code - the CP Plus rejects setpoints below its own minimum, and
 * inetbox.py settled on 0x0000 for this rather than 0xAAA.
 */
export function tempToCode(celsius: number | null): number {
  if (celsius === null || celsius < 5) return 0x0000;
  return Math.round((celsius + 273) * 10);
}

/** Battery voltage, reported as tenths of a volt in a single byte. */
export function voltageFromByte(byte: number): number {
  return Math.round((byte / 10) * 10) / 10;
}

/**
 * Error code, stored as two bytes where the second is the hundreds part.
 * Zero means no error.
 */
export function errorCodeFromBytes(bytes: Uint8Array | number[]): number {
  const b = Array.from(bytes);
  return (b[1] ?? 0) * 100 + (b[0] ?? 0);
}

export interface Enumerated<T extends number = number> {
  code: T;
  label: string;
  /** False when the code is not one we have a name for. */
  known: boolean;
}

/** Look a code up in a table, keeping the code when there is no name for it. */
export function enumerate(table: Readonly<Record<number, string>>, code: number): Enumerated {
  const label = table[code];
  return label === undefined
    ? { code, label: `unknown (0x${code.toString(16).padStart(2, '0')})`, known: false }
    : { code, label, known: true };
}

/** Reverse lookup, for encoding a label back to its code. */
export function codeFor(
  table: Readonly<Record<number, string>>,
  label: string,
): number | undefined {
  for (const [code, name] of Object.entries(table)) {
    if (name === label) return Number(code);
  }
  return undefined;
}

/**
 * Operating status. The first four codes are inetbox.py's; the last three were
 * observed on a real Combi 6 E, which never reported any of inetbox.py's.
 *
 * The readings are from behaviour rather than documentation: 0x02 appears
 * whenever everything is switched off, 0x06 for a few seconds immediately
 * after heating is enabled, and 0x07 for as long as it runs - identically for
 * gas, electricity and mix. The operator describes the panel's burner icon as
 * blinking while heating is active regardless of the energy source, which is
 * what 0x07 corresponds to.
 *
 * One caveat on 0x06. It also persisted throughout a genuine fault, when the
 * boiler was heated dry and the Combi reported error 632. That is consistent
 * with 'starting' if the unit keeps retrying ignition, but it means the label
 * rests on a shorter observation than the others. Note also that an error is
 * signalled through error_code rather than here: the fault never produced
 * inetbox.py's 0x01 'warning'.
 */
export const OPERATING_STATUS: Readonly<Record<number, string>> = {
  0: 'off',
  1: 'warning',
  2: 'standby',
  4: 'starting',
  5: 'on',
  6: 'starting',
  7: 'heating',
};

/**
 * Heating mode, which the CP Plus presents as a fan level.
 *
 * `0x0A` is labelled "boost" by inetbox.py. That is wrong, and this is the one
 * place where this project knowingly contradicts it. Two independent
 * observations fix the values, neither relying on anyone's recollection:
 *
 *  - An operator sent their iNet box an SMS setting the fan to HIGH. The buffer
 *    the box uploaded in reply carried `0x0A`.
 *  - The same operator then cycled the panel eco -> high -> boost -> high ->
 *    eco. The bus showed 0x01 -> 0x0A -> 0x0B -> 0x0A -> 0x01, a palindrome
 *    whose centre is boost whatever order anyone remembers.
 *
 * Two quirks worth knowing. SMS control and the Truma app offer only eco and
 * high, so boost is panel-only. And the panel would not offer boost at a 17 °C
 * setpoint - the operator had to raise the target to 23 °C first - so the mode
 * may not be independent of the target, which anything writing these fields
 * should establish rather than assume; high at 17 °C, sent from the app, was
 * accepted and pushed back unchanged.
 */
export const HEATING_MODE: Readonly<Record<number, string>> = {
  0: 'off',
  1: 'eco',
  10: 'high',
  11: 'boost',
};

/** Two bits: gas, electricity, or both. */
export const ENERGY_MIX: Readonly<Record<number, string>> = {
  0b00: 'none',
  0b01: 'gas',
  0b10: 'electricity',
  0b11: 'mix',
};

/** Electric heating power in watts; only these three values are accepted. */
export const EL_POWER_LEVELS: readonly number[] = [0, 900, 1800];

/**
 * Water setpoints the CP Plus accepts, in °C. The panel and the SMS interface
 * name 40 "eco" and 60 "hot"; 200 is the boost setting.
 */
export const TARGET_TEMP_WATER_VALUES: readonly number[] = [0, 40, 60, 200];

/**
 * Clock display mode. Confirmed by switching the panel between the two: the
 * byte follows, while the hours field stays 24-hour on the wire regardless, so
 * this setting is cosmetic and a consumer should ignore it when reading time.
 */
export const CLOCK_MODE: Readonly<Record<number, string>> = { 0: '24h', 1: '12h' };

export const CLOCK_SOURCE: Readonly<Record<number, string>> = { 1: 'manual', 2: 'inetbox' };

/**
 * Enumerations for the display frames (0x20-0x22). These are read off the
 * CP Plus display rather than from its settings, and are less well understood -
 * the question marks are inetbox.py's own and are kept here because pretending
 * to certainty would be worse than admitting the gap.
 */
export const ENERGY_MIX_DISPLAY: Readonly<Record<number, string>> = {
  0x00: 'electricity',
  0xfa: 'gas/mix',
};

export const ENERGY_MODE: Readonly<Record<number, string>> = {
  0x00: 'gas',
  0x09: 'mix/electricity 1',
  0x12: 'mix/electricity 2',
};

export const ENERGY_MODE_2: Readonly<Record<number, string>> = {
  0x1: 'gas',
  0x2: 'electricity',
  0x3: 'gas/electricity',
};

/**
 * Fan-only ventilation level, in the display frames. All ten numbered levels
 * were observed by stepping the panel through them, along with eco and high.
 */
export const VENT_MODE: Readonly<Record<number, string>> = {
  0x00: 'off',
  0x01: 'vent 1',
  0x02: 'vent 2',
  0x03: 'vent 3',
  0x04: 'vent 4',
  0x05: 'vent 5',
  0x06: 'vent 6',
  0x07: 'vent 7',
  0x08: 'vent 8',
  0x09: 'vent 9',
  0x0a: 'vent 10',
  0x0b: 'eco',
  0x0d: 'high',
};

/**
 * Byte 5 of frame 0x21: two independent nibbles, not one enumeration.
 *
 * inetbox.py reads this byte as a flat table in which `0x31` means "error" and
 * `0x32` "fatal error". Real captures say otherwise, and the two halves move
 * independently:
 *
 *   - In a capture of the operator stepping through the ventilation levels, the
 *     high nibble sweeps 0, 2, 3, 4, 5, 6, 7 with the low nibble fixed at 1 and
 *     `error_code` zero throughout.
 *   - In a capture of the heater running on gas, electricity and mix, the high
 *     nibble stays at 2 while the low nibble moves 1 -> 2 -> 3.
 *
 * So `0x31` is a normal state - fan level 3 - and occurs with no error in four
 * separate captures; `0x32` has never been observed at all. Reporting either as
 * a fault would tell an owner their heater is broken while it is quietly
 * running its fan, which is a far worse failure than admitting ignorance.
 *
 * The nibbles are therefore exposed separately and labelled only as far as the
 * evidence goes. What the low nibble counts is not settled: it tracked the
 * energy source in the mix capture, but 1 also appears with the heater off, so
 * "operating state" fits better than "source".
 */
export const VENT_OR_OPERATING_LEVEL: Readonly<Record<number, string>> = {
  0: 'none',
  2: 'level 2',
  3: 'level 3',
  4: 'level 4',
  5: 'level 5',
  6: 'level 6',
  7: 'level 7',
};

export const VENT_OR_OPERATING_STATE: Readonly<Record<number, string>> = {
  0x1: 'off',
  0x2: 'on',
  0x3: 'on (3)',
};

/**
 * Frame 0x22 byte 1: a state code with one flag mixed into it.
 *
 * inetbox.py reads the byte as a flat table whose labels for the low values
 * ("standby, ac off/on", "fatal error") do not survive the captures here. What
 * the bus does instead:
 *
 *  - 0x70 is the value whenever the Combi runs without heating the room:
 *    every water-only level, every fan-only vent level, and the fan run-on
 *    after the burner goes out, all with error_code 0. Room heating is 0xf0,
 *    which never once appears in those captures. That makes bit 7 the one
 *    clean "is the room being heated" signal in the protocol; operating_status
 *    cannot tell, since it reports 7 for water-only and vent-only too.
 *  - Bit 0x20 is a flag of its own, not part of the state. Strip it and the
 *    eight observed values collapse into four states, each seen with the flag
 *    both set and clear: standby (0x00/0x20), boiler off (0x40/0x60), combi on
 *    with the room heating off (0x50/0x70) and heating on (0xd0/0xf0).
 *
 * What the flag means is not settled, and nothing here depends on knowing.
 * Every flag-clear sighting in the whole capture set falls in one recording,
 * real-master-reboot, where the Truma system was powered down and restarted:
 * the flag went clear at the power cut and had not come back ten minutes
 * later, with the real iNet box answering frame 0x18 throughout. So it is not
 * "an iNet box is registered", and - see below - it is not an error either.
 *
 * Two labels were wrong before, both of them inetbox.py's reading of a
 * flag-clear value as a fault:
 *
 *  - 0xd0 was "error". It is the flag-clear twin of "heating on", and the
 *    settings buffers prove it: real-master-reboot ends on 0xd0 with heating
 *    mode eco, target 23 °C, operating_status "on" and error_code 0. A second
 *    bus says the same - a CP Plus C4.04.01 with no iNet box ever registered,
 *    logged in danielfett/inetbox.py#54, reports 0xd0 for a running gas
 *    burner, 0x50 for the fan run-on after switch-off and 0x00 at rest: our
 *    0xf0, 0x70 and 0x20 with the flag clear. Reporting that as "error" told
 *    an owner their heater was broken while it was heating their room.
 *  - 0x60 was "boiler error (?)". It is the flag-set twin of 0x40 and appears
 *    in thirteen of the real fixtures, including whole runs with error_code 0
 *    from first frame to last, so it is an ordinary state.
 *
 * The twins carry the same label deliberately: the state is what a consumer
 * wants, and the flag is still there in `code` for anyone decoding further.
 */
export const CP_PLUS_DISPLAY_STATUS: Readonly<Record<number, string>> = {
  0x00: 'standby',
  0x20: 'standby',
  0x40: 'boiler off',
  0x60: 'boiler off',
  0x50: 'combi on, room heating off',
  0x70: 'combi on, room heating off',
  0xd0: 'heating on',
  0xf0: 'heating on',
};

/**
 * Bit 7, set in exactly the two codes that mean the room is being heated
 * (0xd0 and 0xf0) and in no other value ever seen. Testing the bit rather
 * than the whole byte is what keeps the reading right when the 0x20 flag is
 * clear; see the table above.
 */
export const CP_PLUS_DISPLAY_ROOM_HEATING = 0x80;

export const HEATING_STATUS: Readonly<Record<number, string>> = {
  0x10: 'boiler eco done',
  0x11: 'boiler eco heating',
  0x30: 'boiler hot done',
  0x31: 'boiler hot heating',
};

export const HEATING_STATUS_2: Readonly<Record<number, string>> = {
  0x04: 'normal',
  0x05: 'error',
  0xfe: 'normal (?)',
  0xff: 'fatal error (?)',
};
