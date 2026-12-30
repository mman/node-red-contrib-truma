import { describe, expect, it } from 'vitest';
import { parseCapture } from '../src/capture/format.js';
import { replay } from '../src/replay.js';
import { LIN_ID } from '../src/lin/pid.js';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALL_COMMANDS,
  COMMAND_AC,
  COMMAND_ENERGY,
  COMMAND_STATUS,
  COMMAND_TIME,
  COMMAND_AC_TIMER,
  COMMAND_TIMER,
  commandMatchFor,
  decodeFieldsToObject,
} from '../src/truma/fields.js';
import {
  CLOCK_MODE,
  CP_PLUS_DISPLAY_STATUS,
  EL_POWER_LEVELS,
  ENERGY_MIX,
  HEATING_MODE,
  OPERATING_STATUS,
  TARGET_TEMP_WATER_VALUES,
  TEMP_OFF_CODES,
  VENT_MODE,
  enumerate,
  errorCodeFromBytes,
  tempFromCode,
} from '../src/truma/conversions.js';
import { encodeStatusBuffer } from '../src/truma/statusbuffer.js';
import { segment } from '../src/lin/transport.js';
import { SID, TRUMA_IDENTIFIER, TRUMA_NAD } from '../src/truma/decoder.js';
import { AC_FAN_SPEED, AC_MODE } from '../src/truma/ac.js';
import { randomChunks } from './helpers.js';
import { fixture } from './helpers.js';

/**
 * A real capture: 55 seconds from a Truma CP Plus sitting idle, with a genuine
 * iNet box answering on the bus. Recorded 2026-10-16 from a Raspberry Pi tapping
 * /dev/serial0, with the panel showing no heating, no air conditioning and no
 * water heating.
 *
 * This is the fixture that matters most. The synthetic ones state what we
 * believe the protocol to be; this one states what it actually is.
 */
const CAPTURE = parseCapture(fixture('real-idle-inetbox.lin'));

describe('real capture: idle CP Plus with an iNet box', () => {
  const result = replay(CAPTURE.events);

  it('was recorded from a real port, and says so', () => {
    expect(CAPTURE.header.fields.port).toBe('/dev/serial0');
    expect(CAPTURE.header.fields.baud).toBe('9600');
    expect(CAPTURE.header.fields.note).toContain('idle');
  });

  it('decodes without a single error', () => {
    // The whole point of the exercise. Real traffic, real breaks, real chunk
    // boundaries, nothing fudged.
    expect(result.stats.framesTotal).toBeGreaterThan(300);
    expect(result.stats.checksumBad).toBe(0);
    expect(result.stats.bytesDiscarded).toBe(0);
    expect(result.stats.parityRejects).toBe(0);
    expect(result.stats.transportProblems).toBe(0);
    expect(result.trumaEvents.filter((e) => e.kind === 'problem')).toEqual([]);
  });

  it('leaves nothing unframed at the end', () => {
    expect(result.pendingBytes).toBe(0);
  });

  it('sees the real iNet box answering', () => {
    expect(result.state.meta.inetboxPresent).toBe(true);
    const fromInetbox = result.trumaEvents.filter(
      (e) => e.kind === 'service' && e.direction === 'from-inetbox' && e.forUs,
    );
    expect(fromInetbox.length).toBeGreaterThan(0);
  });

  it('reads the panel state the operator reported: everything idle', () => {
    const { settings, display } = result.state;
    expect(settings.targetTempRoom).toBeNull(); // no heating
    expect(settings.targetTempWater).toBeNull(); // no water heating
    expect(settings.heatingMode?.label).toBe('off');
    expect(settings.elPowerLevel).toBe(0);
    expect(settings.errorCode).toBe(0);
    expect(display.ventMode?.label).toBe('off');
  });

  it('reads plausible temperatures that agree between the two sources', () => {
    const { settings, display } = result.state;
    // The status buffer and the display frames are independent paths through
    // the protocol; agreeing to within a tenth is a strong correctness signal.
    expect(settings.currentTempRoom).toBeGreaterThan(10);
    expect(settings.currentTempRoom).toBeLessThan(20);
    expect(Math.abs(settings.currentTempRoom! - display.currentTempRoom!)).toBeLessThan(1);
    expect(Math.abs(settings.currentTempWater! - display.currentTempWater!)).toBeLessThan(1);
    expect(display.voltage).toBeGreaterThan(11);
    expect(display.voltage).toBeLessThan(15);
  });

  it('reads a wall clock that looks like a wall clock', () => {
    // A clock decoded from the right offsets reads as a real time of day; from
    // the wrong ones it would not.
    expect(result.state.settings.wallTime).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    const [h, m, s] = result.state.settings.wallTime!.split(':').map(Number);
    expect(h).toBeLessThan(24);
    expect(m).toBeLessThan(60);
    expect(s).toBeLessThan(60);
  });

  it('sees both the status and the clock command ids', () => {
    expect(result.state.meta.seenCids).toContain(COMMAND_STATUS.cid);
    expect(result.state.meta.seenCids).toContain(COMMAND_TIME.cid);
  });

  it('handles the headers the master left unanswered', () => {
    const unanswered = result.linEvents.filter((e) => e.kind === 'unanswered-header');
    expect(unanswered.length).toBeGreaterThan(5);
    // All of them are the slave-to-master poll, which is what goes unanswered
    // when nobody has anything queued.
    expect(
      unanswered.every((e) => e.kind === 'unanswered-header' && e.id === LIN_ID.TP_SLAVE_TO_MASTER),
    ).toBe(true);
  });

  it('recognises the master’s idle slots rather than calling them errors', () => {
    // All-0xFF transport frames are the bus at rest. Reading them as messages
    // would mean an error report roughly once a second on any healthy bus.
    const idle = result.trumaEvents.filter((e) => e.kind === 'idle-slot');
    expect(idle.length).toBeGreaterThan(5);
  });

  it('carries air conditioning on frame 0x17, idle and holding its setpoint', () => {
    // inetbox.py and the WomoLIN notes cover the heater only; this id is the
    // air conditioner, worked out later from a capture that drove it by SMS.
    // Here it is simply idle, which is why the payload never varies.
    const frames = result.linEvents.filter((e) => e.kind === 'frame' && e.id === LIN_ID.AC_STATUS);
    expect(frames.length).toBeGreaterThan(10);
    expect(frames.every((f) => f.kind === 'frame' && f.checksumOk)).toBe(true);

    const states = new Set(
      result.trumaEvents
        .filter((e) => e.kind === 'ac')
        .map((e) => (e.kind === 'ac' ? `${e.fields.mode.label}/${e.fields.fanSpeed.label}` : '')),
    );
    expect([...states]).toEqual(['off/low']);

    // The stored setpoint survives the unit being off, which is how we later
    // noticed it changing when the panel was used.
    const targets = new Set(
      result.trumaEvents
        .filter((e) => e.kind === 'ac')
        .map((e) => (e.kind === 'ac' ? e.fields.targetTemp : null)),
    );
    expect([...targets]).toEqual([22]);
  });

  it('decodes identically however the bytes are re-chunked', () => {
    // The capture preserves the kernel's real chunk boundaries; re-splitting
    // them must not change a thing.
    const shape = (events: unknown[]) =>
      JSON.stringify(events, (key, value) =>
        key === 'tMs' || key === 'headerTMs' || key === 'dataStartTMs'
          ? undefined
          : value instanceof Uint8Array
            ? Array.from(value)
            : value,
      );
    const reference = shape(result.linEvents);
    for (const rechunk of [
      { mode: 'fixed' as const, size: 1 },
      { mode: 'fixed' as const, size: 5 },
      { mode: 'fixed' as const, size: 128 },
      { mode: 'random' as const, seed: 11 },
      { mode: 'random' as const, seed: 2026 },
    ]) {
      expect(shape(replay(CAPTURE.events, { rechunk }).linEvents), JSON.stringify(rechunk)).toBe(
        reference,
      );
    }
  });

  it('survives byte-at-a-time delivery with no loss', () => {
    const bytes = CAPTURE.events
      .filter((e) => e.kind === 'rx')
      .flatMap((e) => Array.from((e as { bytes: Uint8Array }).bytes));
    const chunked = randomChunks(Uint8Array.from(bytes), 7).map((b, i) => ({
      kind: 'rx' as const,
      tMs: i,
      bytes: b,
    }));
    const again = replay(chunked);
    expect(again.stats.framesTotal).toBe(result.stats.framesTotal);
    expect(again.stats.checksumBad).toBe(0);
  });
});

/**
 * Segments cut from a 12-minute panel walkthrough recorded 2026-10-17, in which
 * the operator worked through heating, water and air conditioning by hand. The
 * fixture notes record what was set; these tests assert that the decoder agrees
 * with what the human did.
 */
describe('real capture: panel walkthrough', () => {
  it('follows the room target from off to 21 °C and then to 23 °C', () => {
    // A transition rather than a steady state: watching a field move is what
    // pins its offset down, and it is what a single snapshot cannot show.
    const result = replay(parseCapture(fixture('real-heat-eco-21-then-23.lin')).events);
    const targets: (number | null)[] = [];
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer' || e.buffer.cid !== COMMAND_STATUS.cid) continue;
      const t = tempFromCode(
        decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload).target_temp_room as number,
      );
      if (targets.at(-1) !== t) targets.push(t);
    }
    // The window opens just after the setpoint was first dialled in, so the
    // preceding "off" lives in the idle fixture rather than this one.
    expect(targets).toEqual([21, 23]);
    expect(result.state.settings.heatingMode?.label).toBe('eco');
    expect(result.state.settings.targetTempWater).toBeNull();
  });

  it('shows the burner changing state as the heating starts', () => {
    // operating_status moved 0x02 -> 0x06 -> 0x07 as the burner lit. None of
    // those three values appear in inetbox.py's table, which lists 0, 1, 4, 5.
    const result = replay(parseCapture(fixture('real-heat-eco-21-then-23.lin')).events);
    const seen = new Set<number>();
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer' || e.buffer.cid !== COMMAND_STATUS.cid) continue;
      seen.add(decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload).operating_status as number);
    }
    expect(seen.size).toBeGreaterThan(1);
    expect([...seen].every((v) => [0x02, 0x06, 0x07].includes(v))).toBe(true);
  });

  it('follows the water target through 40 °C and 60 °C', () => {
    const result = replay(parseCapture(fixture('real-water-40-60.lin')).events);
    const targets = new Set<number | null>();
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer' || e.buffer.cid !== COMMAND_STATUS.cid) continue;
      const fields = decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload);
      targets.add(tempFromCode(fields.target_temp_water as number));
    }
    // Both documented water setpoints appear, and they are values the CP Plus
    // is known to accept.
    expect(targets.has(40)).toBe(true);
    expect(targets.has(60)).toBe(true);
    for (const t of targets) {
      if (t !== null) expect(TARGET_TEMP_WATER_VALUES).toContain(t);
    }
  });

  it('sees a heating mode that inetbox.py does not document', () => {
    // The operator cycled through a third mode beyond off/eco/boost.
    const result = replay(parseCapture(fixture('real-heat-high-boost.lin')).events);
    const modes = new Set<number>();
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer' || e.buffer.cid !== COMMAND_STATUS.cid) continue;
      modes.add(decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload).heating_mode as number);
    }
    expect(modes.has(0x01)).toBe(true); // eco
    expect(modes.has(0x0a)).toBe(true); // boost, per inetbox.py
    expect(modes.has(0x0b)).toBe(true); // the newly observed one
  });

  describe('air conditioning, which no prior project documents', () => {
    const result = replay(parseCapture(fixture('real-ac-on-23.lin')).events);
    const framesOf = (id: number) =>
      result.linEvents.filter((e) => e.kind === 'frame' && e.id === id && e.checksumOk);

    it('carries the AC setpoint in frame 0x17, and it reaches 23.0 °C', () => {
      // The operator set the air conditioning to cool at 23 °C. Read as a
      // little-endian deci-Kelvin pair, bytes 2-3 say exactly that.
      const setpoints = new Set(
        framesOf(0x17).map((f) =>
          f.kind === 'frame' ? tempFromCode(f.data[2]! | (f.data[3]! << 8)) : null,
        ),
      );
      expect(setpoints.has(23)).toBe(true);
      // And it was 22.0 before the change, so the field tracks the panel.
      expect(setpoints.has(22)).toBe(true);
    });

    it('emits frame 0x08 only in bursts, when something changes', () => {
      const bursts = framesOf(0x08);
      expect(bursts.length).toBeGreaterThan(0);
      // Far rarer than the continuously broadcast status frame.
      expect(bursts.length).toBeLessThan(framesOf(0x17).length / 4);
    });

    it('agrees between 0x08 and 0x17 on the setpoint and mode bytes', () => {
      // 0x08's first four bytes are 0x17's bytes 2-5, which is what ties the
      // two frames to the same subsystem.
      const seenIn17 = new Set(
        framesOf(0x17).map((f) =>
          f.kind === 'frame' ? Array.from(f.data.subarray(2, 6)).join(',') : '',
        ),
      );
      for (const f of framesOf(0x08)) {
        if (f.kind !== 'frame') continue;
        expect(seenIn17).toContain(Array.from(f.data.subarray(0, 4)).join(','));
      }
    });

    it('recovers from a genuine single-frame corruption on the real bus', () => {
      // This segment contains one frame that failed its checksum - a real bit
      // error over twelve minutes of traffic. The framer must report it and
      // carry straight on, which is the whole reason resynchronisation matters.
      expect(result.stats.checksumBad).toBe(1);
      expect(result.stats.bytesDiscarded).toBe(0);
      expect(result.stats.framesTotal).toBeGreaterThan(600);
      expect(result.state.meta.inetboxPresent).toBe(true);
    });
  });
});

/**
 * The control path, captured from a real iNet box on 2026-10-17.
 *
 * The operator sent their box three SMS commands. Each one made the box set the
 * 0x18 flag to 0xFF, the CP Plus ask for an upload with service 0xBA, and the
 * box answer on 0x3D. That exchange is the only part of the protocol this
 * project cannot exercise for itself without transmitting, so these fixtures
 * are what a future write path gets built against.
 *
 * Each command produces not one buffer but four, in a fixed order: an
 * undocumented 0x36, the settings buffer 0x32, that same 0x32 again, and an
 * undocumented 0x34. Both unknown ids carry the water setpoint, so they look
 * boiler-related, but their layouts have not been worked out.
 */
describe('real capture: the control path, driven by SMS', () => {
  const FIXTURES = [
    'real-sms-upload-eco-40',
    'real-sms-upload-high-60',
    'real-sms-upload-off',
  ] as const;

  const load = (name: string) => replay(parseCapture(fixture(`${name}.lin`)).events);

  const uploadsIn = (name: string) =>
    load(name).trumaEvents.filter(
      (e): e is Extract<typeof e, { kind: 'status-buffer' }> =>
        e.kind === 'status-buffer' && e.direction === 'from-inetbox',
    );

  /** The settings buffer, which the box sends twice; they are identical. */
  const settingsUpload = (name: string) => {
    const settings = uploadsIn(name).filter((e) => e.buffer.cid === COMMAND_STATUS.cidWrite);
    expect(settings.length, `${name}: the box sends the settings buffer twice`).toBe(2);
    expect(Array.from(settings[0]!.buffer.payload)).toEqual(
      Array.from(settings[1]!.buffer.payload),
    );
    return settings[0]!;
  };

  it('announces an update on frame 0x18 before uploading', () => {
    const result = load('real-sms-upload-eco-40');
    // 0xFE is "waiting for updates"; 0xFF is "I have something for you".
    const firstReady = result.trumaEvents.findIndex(
      (e) => e.kind === 'data-pending' && e.updateReady,
    );
    const firstUpload = result.trumaEvents.findIndex(
      (e) => e.kind === 'status-buffer' && e.direction === 'from-inetbox',
    );
    expect(firstReady).toBeGreaterThanOrEqual(0);
    expect(firstReady).toBeLessThan(firstUpload);
  });

  it('uploads four buffers per command, in a fixed order', () => {
    for (const name of FIXTURES) {
      expect(
        uploadsIn(name).map((e) => e.buffer.cid),
        name,
      ).toEqual([0x36, COMMAND_STATUS.cidWrite, COMMAND_STATUS.cidWrite, 0x34]);
    }
  });

  it('uses two command ids that inetbox.py does not know', () => {
    // Neither 0x34 nor 0x36 is in inetbox.py, which knows 0x33, 0x3D and 0x15.
    // Both have since been decoded - 0x34 as air conditioning plus the energy
    // selection, 0x36 as the energy buffer. Both carry the water setpoint, at
    // different offsets.
    for (const cid of [0x34, 0x36]) {
      const found = uploadsIn('real-sms-upload-high-60').filter((e) => e.buffer.cid === cid);
      expect(found).toHaveLength(1);
      expect(found[0]!.buffer.checksumOk).toBe(true);
      expect(Buffer.from(found[0]!.buffer.payload).toString('hex')).toContain('020d');
    }
    const uploads = uploadsIn('real-sms-upload-high-60');
    expect(uploads.find((e) => e.buffer.cid === 0x34)!.buffer.spec?.name).toBe('air conditioning');
    expect(uploads.find((e) => e.buffer.cid === 0x36)!.buffer.spec?.name).toBe('energy');
  });

  it('uploads a write-form buffer carrying exactly what the SMS asked for', () => {
    // SMS: fan ECO, water ECO (40 °C), room 19 °C.
    const { buffer } = settingsUpload('real-sms-upload-eco-40');
    expect(buffer.form).toBe('write');
    expect(buffer.checksumOk).toBe(true);
    expect(buffer.length).toBe(COMMAND_STATUS.writeLen);

    const f = decodeFieldsToObject(COMMAND_STATUS, buffer.payload);
    expect(tempFromCode(f.target_temp_room as number)).toBe(19);
    expect(tempFromCode(f.target_temp_water as number)).toBe(40);
    expect(f.heating_mode).toBe(0x01);
    expect(f.energy_mix).toBe(0b01);
    expect(f.el_power_level).toBe(0);
  });

  it('proves heating mode 0x0A is "high", correcting inetbox.py', () => {
    // The operator's SMS named the fan level HIGH, and this is the buffer the
    // box uploaded in response. No recollection is involved: the command and
    // the resulting byte are both on the record.
    const f = decodeFieldsToObject(
      COMMAND_STATUS,
      settingsUpload('real-sms-upload-high-60').buffer.payload,
    );
    expect(f.heating_mode).toBe(0x0a);
    expect(enumerate(HEATING_MODE, f.heating_mode as number).label).toBe('high');
    expect(tempFromCode(f.target_temp_water as number)).toBe(60);
  });

  it('uploads an all-off buffer when the SMS switches everything off', () => {
    const f = decodeFieldsToObject(
      COMMAND_STATUS,
      settingsUpload('real-sms-upload-off').buffer.payload,
    );
    expect(tempFromCode(f.target_temp_room as number)).toBeNull();
    expect(tempFromCode(f.target_temp_water as number)).toBeNull();
    expect(f.heating_mode).toBe(0);
  });

  it('advances the command counter across uploads, by more than one', () => {
    // Every buffer the CP Plus pushes carries counter 0; the box's uploads
    // carry an increasing one, and the steps are irregular. An implementation
    // must carry the value forward rather than assume it increments by one.
    const counters = FIXTURES.flatMap((n) => uploadsIn(n).map((e) => e.buffer.commandCounter));
    expect(counters).toEqual([1, 2, 5, 7, 8, 9, 12, 13, 14, 15, 18, 22]);
    for (let i = 1; i < counters.length; i += 1) {
      expect(counters[i]!).toBeGreaterThan(counters[i - 1]!);
    }
  });

  it('rebuilds the exact frames the real iNet box put on the wire', () => {
    // The decisive test for writing. Take what the box uploaded, re-encode the
    // buffer and re-segment it with our own code, then compare against the
    // frames actually observed. If these match, a transmit path built on this
    // code would be byte-correct - established without transmitting anything.
    for (const name of FIXTURES) {
      const result = load(name);

      // Group the box's transport frames into messages: a first frame opens
      // one, consecutive frames continue it.
      const messages: number[][][] = [];
      for (const e of result.linEvents) {
        if (e.kind !== 'frame' || e.id !== LIN_ID.TP_SLAVE_TO_MASTER) continue;
        const data = Array.from(e.data);
        if (data[0] !== TRUMA_NAD) continue;
        const pci = data[1]! & 0xf0;
        if (pci === 0x10) messages.push([data]);
        else if (pci === 0x20 && messages.length > 0) messages.at(-1)!.push(data);
      }

      const uploads = uploadsIn(name);
      expect(messages.length, `${name}: one segmented message per uploaded buffer`).toBe(
        uploads.length,
      );

      uploads.forEach((upload, i) => {
        const rebuilt = segment(
          TRUMA_NAD,
          upload.sid,
          Uint8Array.from([
            ...TRUMA_IDENTIFIER.subarray(2),
            ...encodeStatusBuffer({
              cid: upload.buffer.cid,
              commandCounter: upload.buffer.commandCounter,
              payload: upload.buffer.payload,
            }),
          ]),
        ).map((f) => Array.from(f));
        expect(rebuilt, `${name}: message ${i}`).toEqual(messages[i]);
      });
    }
  });
});

/**
 * The three water temperature levels, set from the panel on 2026-10-17.
 *
 * The CP Plus offers water as eco / hot / boost rather than as a temperature.
 * inetbox.py maps those to 40, 60 and 200 °C; only 40 and 60 had ever been seen
 * on a real bus here, so 200 was taken on trust. This fixture settles it.
 */
describe('real capture: the three water temperature levels', () => {
  const result = replay(parseCapture(fixture('real-water-levels.lin')).events);

  const waterTargets = () => {
    const seen: (number | null)[] = [];
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer' || e.buffer.cid !== COMMAND_STATUS.cid) continue;
      const t = tempFromCode(
        decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload).target_temp_water as number,
      );
      if (seen.at(-1) !== t) seen.push(t);
    }
    return seen;
  };

  it('steps through boost, hot and eco exactly as the panel labels them', () => {
    // The window opens on the first buffer after boost was selected, so the
    // preceding "off" is outside it.
    expect(waterTargets()).toEqual([200, 60, 40, null]);
  });

  it('confirms every documented water setpoint, 200 °C included', () => {
    // 200 °C is plainly not a temperature the boiler reaches; it is the code
    // the panel uses for boost. Worth confirming before anything writes it.
    for (const target of waterTargets()) {
      if (target !== null) expect(TARGET_TEMP_WATER_VALUES).toContain(target);
    }
    expect(waterTargets()).toContain(200);
  });

  it('decodes cleanly', () => {
    expect(result.stats.checksumBad).toBe(0);
    expect(result.stats.transportProblems).toBe(0);
  });
});

/**
 * The three heating fan levels, set from the panel on 2026-10-17.
 *
 * The operator cycled eco -> high -> boost -> high -> eco. That sequence is a
 * palindrome, so whichever value sits in the middle is boost no matter what
 * order anyone remembers - which is what makes this fixture decisive rather
 * than merely suggestive.
 */
describe('real capture: the three heating fan levels', () => {
  const result = replay(parseCapture(fixture('real-fan-levels.lin')).events);

  const modeSequence = () => {
    const seen: number[] = [];
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer' || e.buffer.cid !== COMMAND_STATUS.cid) continue;
      const mode = decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload).heating_mode as number;
      if (seen.at(-1) !== mode) seen.push(mode);
    }
    return seen;
  };

  it('steps through the fan levels and back again', () => {
    expect(modeSequence()).toEqual([0x00, 0x01, 0x0a, 0x0b, 0x0a, 0x01, 0x00]);
  });

  it('puts boost in the middle of the palindrome, which identifies it', () => {
    const seq = modeSequence();
    // Mirror-symmetric, so the centre value is boost whatever order the
    // operator recalls. Established without relying on anyone's memory.
    expect(seq).toEqual([...seq].reverse());
    expect(seq[Math.floor(seq.length / 2)]).toBe(0x0b);
  });

  it('labels the levels as the panel does, contradicting inetbox.py', () => {
    const label = (code: number) => enumerate(HEATING_MODE, code).label;
    expect(label(0x00)).toBe('off');
    expect(label(0x01)).toBe('eco');
    expect(label(0x0a)).toBe('high'); // inetbox.py says "boost" here; it is wrong
    expect(label(0x0b)).toBe('boost');
    expect([...modeSequence()].every((m) => enumerate(HEATING_MODE, m).known)).toBe(true);
  });

  it('shows the target being raised, which the panel required for boost', () => {
    // The operator found boost unavailable at 17 °C and had to raise the
    // setpoint to 23 °C first. Writing a mode may therefore not be independent
    // of the target - something a write path has to establish before relying
    // on it.
    const targets: (number | null)[] = [];
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer' || e.buffer.cid !== COMMAND_STATUS.cid) continue;
      const t = tempFromCode(
        decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload).target_temp_room as number,
      );
      if (targets.at(-1) !== t) targets.push(t);
    }
    expect(targets).toEqual([17, 23, null]);
  });

  it('decodes cleanly', () => {
    expect(result.stats.checksumBad).toBe(0);
    expect(result.stats.transportProblems).toBe(0);
  });
});

/**
 * Electric and mixed heating, set over Bluetooth on 2026-10-17 with the van on
 * shore power.
 *
 * This is the capture that completes the write path. Every earlier recording
 * ran on gas at 0 W, so `el_power_level` was always zero - and a mirrored field
 * that is always zero is indistinguishable from one that is not mirrored at
 * all. At 900 W and 1800 W the mirrors finally become observable.
 *
 * It also decoded the last two unknown command ids. The panel shows the energy
 * source as a gas bottle, one flash (900 W), two flashes (1800 W), or a bottle
 * combined with one or two flashes for the two mix levels; the bytes below move
 * exactly in step with that.
 */
describe('real capture: electric and mixed energy', () => {
  const result = replay(parseCapture(fixture('real-electric-mix.lin')).events);

  const uploads = (cid: number) =>
    result.trumaEvents.filter(
      (e): e is Extract<typeof e, { kind: 'status-buffer' }> =>
        e.kind === 'status-buffer' && e.direction === 'from-inetbox' && e.buffer.cid === cid,
    );

  it('observes every energy mix and both electric power levels', () => {
    const combos = new Set<string>();
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer' || e.buffer.cid !== COMMAND_STATUS.cid) continue;
      const f = decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload);
      combos.add(`${f.energy_mix}/${f.el_power_level}`);
    }
    // gas, electricity and mix; 0, 900 and 1800 W. The two mix combinations
    // are what the panel calls mix 1 and mix 2.
    expect(combos).toContain('1/0'); // gas
    expect(combos).toContain('2/900'); // electricity, one flash
    expect(combos).toContain('2/1800'); // electricity, two flashes
    expect(combos).toContain('3/900'); // mix 1
    expect(combos).toContain('3/1800'); // mix 2
    for (const combo of combos) {
      const [mix, power] = combo.split('/').map(Number);
      expect(enumerate(ENERGY_MIX, mix!).known).toBe(true);
      expect(EL_POWER_LEVELS).toContain(power!);
    }
  });

  it('confirms that el_power_level really is mirrored on a real write', () => {
    // The decisive check for the encoder. Our segment/encode path fills both
    // 0x04 and 0x08; if the box filled only one, every buffer we produced
    // would differ from a genuine one in a way no earlier capture could show.
    const seen = uploads(COMMAND_STATUS.cidWrite).map((e) => e.buffer.payload);
    expect(seen.length).toBeGreaterThan(5);
    let nonZero = 0;
    for (const payload of seen) {
      const at04 = payload[0x04]! | (payload[0x05]! << 8);
      const at08 = payload[0x08]! | (payload[0x09]! << 8);
      expect(at08, 'the mirror must match the primary').toBe(at04);
      if (at04 !== 0) nonZero += 1;
    }
    expect(
      nonZero,
      'and it must have been non-zero somewhere, or this proves nothing',
    ).toBeGreaterThan(3);
  });

  it('decodes command id 0x36 as the energy buffer', () => {
    // Previously an unknown layout. Its two substantive fields are mirrored
    // the same way the status buffer mirrors them.
    const seen = uploads(COMMAND_ENERGY.cidWrite);
    expect(seen.length).toBeGreaterThan(3);
    const combos = new Set<string>();
    for (const e of seen) {
      const f = decodeFieldsToObject(COMMAND_ENERGY, e.buffer.payload);
      expect(enumerate(ENERGY_MIX, f.energy_mix as number).known).toBe(true);
      expect(EL_POWER_LEVELS).toContain(f.el_power_level as number);
      combos.add(`${f.energy_mix}/${f.el_power_level}`);
      // Mirrors agree, which is what decodeFields reports via mirrorMismatch.
      expect(e.buffer.payload[0x00]).toBe(e.buffer.payload[0x02]);
      expect(e.buffer.payload[0x06]).toBe(e.buffer.payload[0x0a]);
      expect(e.buffer.payload[0x07]).toBe(e.buffer.payload[0x0b]);
    }
    expect(combos.size).toBeGreaterThan(2);
  });

  it('carries the energy selection in the air-conditioning buffer too', () => {
    // 0x34 is the one buffer sent for every kind of change, and three of its
    // bytes that were previously unknown turn out to be the energy mix, the
    // electric power and the water setpoint.
    const seen = uploads(COMMAND_AC.cidWrite);
    expect(seen.length).toBeGreaterThan(0);
    for (const e of seen) {
      const f = decodeFieldsToObject(COMMAND_AC, e.buffer.payload);
      expect(enumerate(ENERGY_MIX, f.energy_mix as number).known).toBe(true);
      expect(EL_POWER_LEVELS).toContain(f.el_power_level as number);
    }
    expect(
      seen.some(
        (e) => (decodeFieldsToObject(COMMAND_AC, e.buffer.payload).el_power_level as number) > 0,
      ),
    ).toBe(true);
  });

  it('reports the burner running, whatever the energy source', () => {
    // The operator describes the panel's burner icon as blinking while heating
    // is active regardless of source. operating_status behaves the same way:
    // it reaches 0x07 and stays there across gas, electricity and mix.
    const statuses: string[] = [];
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer' || e.buffer.cid !== COMMAND_STATUS.cid) continue;
      const code = decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload)
        .operating_status as number;
      const label = enumerate(OPERATING_STATUS, code).label;
      if (statuses.at(-1) !== label) statuses.push(label);
    }
    // The window closes while the heater is still running, so the return to
    // standby falls outside it.
    expect(statuses).toEqual(['standby', 'starting', 'heating']);
  });

  it('decodes cleanly, with no unknown enum codes anywhere', () => {
    expect(result.stats.checksumBad).toBe(0);
    expect(result.stats.transportProblems).toBe(0);
    expect(result.state.settings.energyMix?.known).toBe(true);
    expect(result.state.settings.operatingStatus?.known).toBe(true);
  });
});

/**
 * The timer and the clock, set on the panel on 2026-10-17 with deliberately
 * unmistakable values.
 *
 * 05:23 and 21:47 share no digit with the wall clock, and 23 and 47 are both
 * above 0x10 so no BCD encoding could produce them. 19:43 crosses the
 * twelve-hour boundary, which is what distinguishes a 24-hour hours byte from
 * a 12-hour one with a flag.
 */
describe('real capture: the timer and the clock', () => {
  const result = replay(parseCapture(fixture('real-timer-and-clock.lin')).events);

  const buffersOf = (cid: number) =>
    result.trumaEvents.filter(
      (e): e is Extract<typeof e, { kind: 'status-buffer' }> =>
        e.kind === 'status-buffer' && e.buffer.cid === cid,
    );

  it('reads the clock as 24-hour, through both settings', () => {
    const times = new Set<string>();
    for (const e of buffersOf(COMMAND_TIME.cid)) {
      const f = decodeFieldsToObject(COMMAND_TIME, e.buffer.payload);
      times.add(
        `${String(f.wall_time_hours).padStart(2, '0')}:${String(f.wall_time_minutes).padStart(2, '0')}`,
      );
    }
    expect(times).toContain('03:07');
    // 19 rather than 07 with a flag, which is what settles the format.
    expect(times).toContain('19:43');
  });

  it('leaves the clock’s unknown bytes untouched by a time change', () => {
    // Bytes 3 and 4 read 01 01 in every capture and did not move across two
    // full clock changes, so whatever they are, they are not the time.
    const seen = new Set<string>();
    for (const e of buffersOf(COMMAND_TIME.cid)) {
      seen.add(`${e.buffer.payload[3]},${e.buffer.payload[4]}`);
    }
    expect([...seen]).toEqual(['1,1']);
  });

  it('decodes the timer schedule exactly as it was set', () => {
    const timers = buffersOf(COMMAND_TIMER.cid);
    expect(timers.length).toBeGreaterThan(0);
    const f = decodeFieldsToObject(COMMAND_TIMER, timers[0]!.buffer.payload);
    expect(f.timer_start_hours).toBe(5);
    expect(f.timer_start_minutes).toBe(23);
    expect(f.timer_stop_hours).toBe(21);
    expect(f.timer_stop_minutes).toBe(47);
    expect(tempFromCode(f.timer_target_temp_room as number)).toBe(19);
    expect(f.timer_heating_mode).toBe(0x01);
  });

  it('is 24 bytes, not the 27 inetbox.py declares', () => {
    // The length is why its schedule offsets are three too high.
    expect(COMMAND_TIMER.readLen).toBe(24);
    for (const e of buffersOf(COMMAND_TIMER.cid)) {
      expect(e.buffer.length).toBe(24);
      expect(e.buffer.checksumOk).toBe(true);
    }
  });

  it('clears the active flag but keeps the schedule when switched off', () => {
    const states = buffersOf(COMMAND_TIMER.cid).map((e) => {
      const f = decodeFieldsToObject(COMMAND_TIMER, e.buffer.payload);
      return `${f.timer_active}@${f.timer_start_hours}:${f.timer_start_minutes}`;
    });
    // Turned on, then off, with 05:23 still configured either way.
    expect(states).toEqual(['1@5:23', '0@5:23']);
  });

  it('surfaces the timer in the decoded state', () => {
    expect(result.state.settings.timerStart).toBe('05:23');
    expect(result.state.settings.timerStop).toBe('21:47');
    expect(result.state.settings.timerTargetTempRoom).toBe(19);
  });

  it('gives the shorter write form a layout of its own', () => {
    // The write form 0x3C is 18 bytes and places the schedule at 0x0C, so
    // reading it with the 24-byte layout would silently produce wrong times.
    expect(COMMAND_TIMER.writeFields).toBeDefined();
    expect(commandMatchFor(COMMAND_TIMER.cidWrite)).toMatchObject({ form: 'write' });
    const start = COMMAND_TIMER.writeFields!.find((f) => f.name === 'timer_start_minutes');
    expect(start?.offset).toBe(0x0d);
  });

  it('decodes cleanly', () => {
    expect(result.stats.checksumBad).toBe(0);
    expect(result.stats.transportProblems).toBe(0);
  });
});

/**
 * Three panel tests run together on 2026-10-17: the clock display mode, an air
 * conditioning timer, and the Combi's fan-only ventilation levels.
 */
describe('real capture: clock mode, AC timer and vent levels', () => {
  const result = replay(parseCapture(fixture('real-clockmode-ac-timer-vent.lin')).events);

  const buffersOf = (cid: number) =>
    result.trumaEvents.filter(
      (e): e is Extract<typeof e, { kind: 'status-buffer' }> =>
        e.kind === 'status-buffer' && e.buffer.cid === cid,
    );

  it('confirms clock_mode, which had only ever been inherited from inetbox.py', () => {
    const modes = new Set<number>();
    for (const e of buffersOf(COMMAND_TIME.cid)) {
      modes.add(decodeFieldsToObject(COMMAND_TIME, e.buffer.payload).clock_mode as number);
    }
    expect(modes).toEqual(new Set([0x00, 0x01]));
  });

  it('keeps the hours 24-hour on the wire even in 12-hour display mode', () => {
    // The display setting is cosmetic. A consumer reading the time must ignore
    // it, which is only knowable by having seen both modes.
    for (const e of buffersOf(COMMAND_TIME.cid)) {
      const f = decodeFieldsToObject(COMMAND_TIME, e.buffer.payload);
      expect(f.wall_time_hours as number).toBeLessThan(24);
      if ((f.clock_mode as number) === 1) {
        // The capture was made in the evening; a 12-hour wire format would
        // have reported eight rather than twenty.
        expect(f.wall_time_hours as number).toBeGreaterThan(12);
      }
    }
  });

  it('shows the clock’s unknown bytes are a constant, not a hidden field', () => {
    // Two deliberate clock changes and a display-mode change left them alone,
    // and the panel exposes no date, so 01 01 is fixed on this unit.
    const seen = new Set<string>();
    for (const e of buffersOf(COMMAND_TIME.cid)) {
      seen.add(`${e.buffer.payload[3]},${e.buffer.payload[4]},${e.buffer.payload[5]}`);
    }
    expect([...seen]).toEqual(['1,1,0']);
  });

  it('decodes the air conditioning timer exactly as it was set', () => {
    const timers = buffersOf(COMMAND_AC_TIMER.cid);
    expect(timers.length).toBeGreaterThan(0);
    const f = decodeFieldsToObject(COMMAND_AC_TIMER, timers[0]!.buffer.payload);
    expect(f.ac_timer_mode).toBe(0x05); // cool
    expect(f.ac_timer_fan_speed).toBe(0x72); // mid
    expect(tempFromCode(f.ac_timer_target_temp as number)).toBe(24);
    expect(f.ac_timer_start_hours).toBe(4);
    expect(f.ac_timer_start_minutes).toBe(17);
    expect(f.ac_timer_stop_hours).toBe(20);
    expect(f.ac_timer_stop_minutes).toBe(39);
  });

  it('clears the AC timer’s flag but keeps its schedule when switched off', () => {
    const states = buffersOf(COMMAND_AC_TIMER.cid).map((e) => {
      const f = decodeFieldsToObject(COMMAND_AC_TIMER, e.buffer.payload);
      return `${f.ac_timer_active}@${f.ac_timer_start_hours}:${f.ac_timer_start_minutes}`;
    });
    expect(states).toEqual(['1@4:17', '0@4:17']);
  });

  it('pads differently from the heating timer, which is why each needs its own layout', () => {
    expect(COMMAND_AC_TIMER.readLen).toBe(22);
    expect(COMMAND_TIMER.readLen).toBe(24);
    // Both write forms are 18 bytes with the schedule at the same place.
    expect(COMMAND_AC_TIMER.writeLen).toBe(COMMAND_TIMER.writeLen);
    expect(commandMatchFor(COMMAND_AC_TIMER.cidWrite)).toMatchObject({ form: 'write' });
  });

  it('observes all ten fan-only ventilation levels', () => {
    // inetbox.py maps vent 1 to 10; none had ever been seen on this bus, where
    // only eco, high and off had appeared.
    const levels = new Set<string>();
    for (const e of result.trumaEvents) {
      if (e.kind !== 'display' || !e.fields.ventMode) continue;
      levels.add(e.fields.ventMode.label);
    }
    for (let n = 1; n <= 10; n += 1) expect(levels).toContain(`vent ${n}`);
    for (const level of levels) {
      expect(level.startsWith('unknown'), `unrecognised vent level ${level}`).toBe(false);
    }
  });

  it('decodes cleanly', () => {
    expect(result.stats.checksumBad).toBe(0);
    expect(result.stats.transportProblems).toBe(0);
  });
});

/**
 * A guard against the whole class of mistake that produced the 0x35/0x37 bug:
 * declaring a layout for a command id and never checking it against a buffer
 * that id actually carried.
 */
describe('real capture: every declared layout matches reality', () => {
  /** cid -> the buffer lengths actually observed, across every real capture. */
  const observed = new Map<number, Set<number>>();
  for (const name of readdirSync(join(__dirname, 'fixtures'))) {
    if (!name.startsWith('real-') || !name.endsWith('.lin')) continue;
    for (const e of replay(parseCapture(fixture(name)).events).trumaEvents) {
      if (e.kind !== 'status-buffer') continue;
      const set = observed.get(e.buffer.cid) ?? new Set<number>();
      set.add(e.buffer.length);
      observed.set(e.buffer.cid, set);
    }
  }

  it('declares the right readLen for every command id it claims to decode', () => {
    for (const spec of ALL_COMMANDS) {
      const seen = observed.get(spec.cid);
      if (!seen) continue; // not exercised by any capture yet
      expect([...seen], `${spec.name} (cid 0x${spec.cid.toString(16)})`).toEqual([spec.readLen]);
    }
  });

  it('declares the right writeLen for every write form it claims to encode', () => {
    for (const spec of ALL_COMMANDS) {
      const seen = observed.get(spec.cidWrite);
      if (!seen) continue;
      expect([...seen], `${spec.name} write (cid 0x${spec.cidWrite.toString(16)})`).toEqual([
        spec.writeLen,
      ]);
    }
  });

  it('never decodes an electric power level the heater cannot produce', () => {
    // The symptom that exposed the bug: a read-form buffer decoded with the
    // write form's offsets reported a temperature as a wattage.
    for (const name of readdirSync(join(__dirname, 'fixtures'))) {
      if (!name.startsWith('real-') || !name.endsWith('.lin')) continue;
      for (const e of replay(parseCapture(fixture(name)).events).trumaEvents) {
        if (e.kind !== 'status-buffer' || !e.buffer.spec) continue;
        const fields = decodeFieldsToObject(e.buffer.spec, e.buffer.payload);
        for (const key of ['el_power_level', 'timer_el_power_level']) {
          const value = fields[key];
          if (typeof value !== 'number') continue;
          expect(EL_POWER_LEVELS, `${name} cid 0x${e.buffer.cid.toString(16)} ${key}`).toContain(
            value,
          );
        }
      }
    }
  });

  it('has seen both forms of every command but the clock write', () => {
    // The read forms are the CP Plus's pushes, the write forms the box's
    // uploads; the one never captured is 0x14, which the box does not send.
    for (const spec of ALL_COMMANDS) {
      expect(observed.has(spec.cid), `${spec.name} read form 0x${spec.cid.toString(16)}`).toBe(
        true,
      );
      if (spec.cidWrite === 0x14) {
        expect(observed.has(spec.cidWrite)).toBe(false);
      } else {
        expect(observed.has(spec.cidWrite), `${spec.name} write form`).toBe(true);
      }
    }
  });
});

/**
 * The PR SET registration handshake, captured on 2026-10-17 with the genuine
 * iNet box still on the bus.
 *
 * This is the one exchange that becomes unavailable the moment the box is
 * unplugged, and it is precisely what anything impersonating it has to
 * reproduce. It had never appeared in any capture: in steady state the CP Plus
 * only sends NAD 0x03 heartbeats and upload requests.
 */
describe('real capture: the PR SET registration handshake', () => {
  const result = replay(parseCapture(fixture('real-prset-registration.lin')).events);

  const services = result.trumaEvents.filter(
    (e): e is Extract<typeof e, { kind: 'service' }> => e.kind === 'service',
  );

  it('enumerates all three slaves and assigns each a node address', () => {
    const assigns = services.filter((e) => e.sid === SID.ASSIGN_NAD);
    // Payload is the four-byte identifier followed by the address to take.
    const assigned = assigns.map(
      (e) => `${Buffer.from(e.payload.subarray(0, 4)).toString('hex')}->${e.payload[4]}`,
    );
    expect(assigned).toEqual(expect.arrayContaining(['17464003->1', '1746001f->3', '1746000c->2']));
  });

  it('addresses the assignment to the broadcast node address', () => {
    // The identifier in the payload selects the device, not the NAD field, so
    // a slave must answer a broadcast it recognises itself in.
    for (const e of services.filter((s) => s.sid === SID.ASSIGN_NAD)) {
      expect(e.nad).toBe(0x7f);
    }
  });

  it('asks the iNet box for several identifier pages, not just one', () => {
    // Answering only the selector we already knew about would leave the CP
    // Plus waiting on the others. This is the detail that would have made a
    // first attempt at impersonation fail for no obvious reason.
    const selectors = new Set(
      services.filter((e) => e.sid === SID.READ_BY_IDENTIFIER && e.forUs).map((e) => e.payload[0]),
    );
    expect(selectors.size).toBeGreaterThan(1);
    expect(selectors).toContain(0x00);
  });

  it('decodes cleanly', () => {
    expect(result.stats.checksumBad).toBe(0);
    expect(result.stats.transportProblems).toBe(0);
  });
});

/**
 * The remaining two air-conditioning modes. The panel offers vent, cool, hot
 * and auto; vent and cool were already attested by SMS, and these are the
 * other two.
 */
describe('real capture: the remaining AC modes', () => {
  const result = replay(parseCapture(fixture('real-ac-modes.lin')).events);

  it('observes modes 0x06 and 0x07, and names every mode it sees', () => {
    const modes = new Map<number, string>();
    for (const e of result.trumaEvents) {
      if (e.kind !== 'ac') continue;
      modes.set(e.fields.mode.code, e.fields.mode.label);
      expect(e.fields.mode.known, `mode 0x${e.fields.mode.code.toString(16)}`).toBe(true);
    }
    expect([...modes.keys()].sort()).toEqual(expect.arrayContaining([0x00, 0x04, 0x06, 0x07]));
    expect(modes.get(0x06)).toBe('hot');
    expect(modes.get(0x07)).toBe('auto');
  });

  it('runs the modes sequentially from vent, which is why the order is readable', () => {
    // vent 0x04, cool 0x05, hot 0x06, auto 0x07 - the panel's menu order.
    expect(
      Object.keys(AC_MODE)
        .map(Number)
        .sort((a, b) => a - b),
    ).toEqual([0x00, 0x04, 0x05, 0x06, 0x07]);
  });
});

/**
 * A genuine fault, captured 2026-10-17: the water heating was left on hot with
 * an empty boiler and the Combi shut down with an error.
 *
 * This is the one condition that could not be induced deliberately, and it
 * validates a field that until now was pure inheritance - every previous
 * capture read 00 00. The operator read `632H` off the panel while these bytes
 * were on the wire, which is what makes the decode attested rather than
 * assumed.
 */
describe('real capture: a genuine fault, error 632', () => {
  const result = replay(parseCapture(fixture('real-error-632.lin')).events);

  const statusBuffers = result.trumaEvents.filter(
    (e): e is Extract<typeof e, { kind: 'status-buffer' }> =>
      e.kind === 'status-buffer' && e.buffer.cid === COMMAND_STATUS.cid,
  );

  it('decodes the error the panel displayed', () => {
    // Panel: 632H. The two bytes are 20 06, and the code is
    // bytes[1] * 100 + bytes[0] = 6 * 100 + 32. The H is a subsystem letter
    // the panel adds for heating; it is not in the buffer - unknown_13 reads
    // 0x00 both in fault and in normal operation.
    expect(statusBuffers.length).toBeGreaterThan(0);
    for (const e of statusBuffers) {
      const f = decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload);
      expect(Array.from(f.error_code as Uint8Array)).toEqual([0x20, 0x06]);
      expect(errorCodeFromBytes(f.error_code as Uint8Array)).toBe(632);
      expect(f.unknown_13).toBe(0x00);
    }
    expect(result.state.settings.errorCode).toBe(632);
  });

  it('reports the fault on the display frames too', () => {
    const states = new Set<string>();
    for (const e of result.trumaEvents) {
      if (e.kind !== 'display' || e.id !== LIN_ID.DISPLAY_2) continue;
      states.add(`${e.fields.heatingStatus2?.label}/${e.fields.cpPlusDisplayStatus?.code}`);
    }
    // heatingStatus2 0x05 'error' was in inetbox.py's table but had never been
    // observed; 0x60 on the panel-status byte had not been recorded anywhere.
    expect([...states].some((s) => s.startsWith('error/'))).toBe(true);
    expect([...states].some((s) => s.endsWith(`/${0x60}`))).toBe(true);
  });

  it('shows the dry boiler heating up, which is what caused the fault', () => {
    // An empty vessel has no water to carry the heat away, so the sensor runs
    // far above anything seen in normal operation.
    const temps = statusBuffers.map((e) => {
      const f = decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload);
      return tempFromCode(f.current_temp_water as number);
    });
    expect(Math.max(...(temps as number[]))).toBeGreaterThan(40);
  });

  it('signals the fault through error_code, not operating_status', () => {
    // inetbox.py lists 0x01 as 'warning'; this Combi never produced it, even
    // while faulted. Anything watching for trouble must read error_code.
    const statuses = new Set(
      statusBuffers.map(
        (e) => decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload).operating_status as number,
      ),
    );
    expect(statuses.has(0x01)).toBe(false);
  });

  it('decodes cleanly despite the fault', () => {
    expect(result.stats.checksumBad).toBe(0);
    expect(result.stats.transportProblems).toBe(0);
  });
});

/**
 * Two things the error capture's aftermath settled, both of which matter more
 * for a future write path than for reading.
 *
 * The operator sent two status queries by SMS during this window - one for
 * temperatures, one for heater status - and both were answered by the iNet box
 * without a single byte crossing the bus.
 */
describe('real capture: the error clears, and status queries are silent', () => {
  const result = replay(parseCapture(fixture('real-error-clears-and-silent-query.lin')).events);

  const statusBuffers = result.trumaEvents.filter(
    (e): e is Extract<typeof e, { kind: 'status-buffer' }> =>
      e.kind === 'status-buffer' && e.buffer.cid === COMMAND_STATUS.cid,
  );

  it('clears the error on cooling, not on command, and needs no acknowledgement', () => {
    // The fault was signalled while the dry vessel was hot and persisted for
    // at least eight minutes - from 50 C down to 35 C by the wall clock in the
    // buffers - long after the heating was switched off. It then cleared on
    // its own. So error_code tracks the physical condition rather than a
    // latched event, and nothing has to acknowledge it.
    const rows = statusBuffers.map((e) => {
      const f = decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload);
      return {
        code: errorCodeFromBytes(f.error_code as Uint8Array),
        water: tempFromCode(f.current_temp_water as number),
      };
    });
    expect(rows[0]!.code).toBe(632);
    expect(rows.at(-1)!.code).toBe(0);

    // Everything still faulted is at least as hot as the point it cleared.
    const clearedAt = rows.find((r) => r.code === 0)!.water!;
    for (const row of rows.filter((r) => r.code !== 0)) {
      expect(row.water!).toBeGreaterThanOrEqual(clearedAt);
    }
    // And the water was cooling throughout, never reheating.
    expect(rows[0]!.water!).toBeGreaterThanOrEqual(rows.at(-1)!.water!);
  });

  it('shows a status query producing no bus traffic whatsoever', () => {
    // The decisive observation for anything emulating the box: a read is
    // answered from cached state. The flag never offers an update and nothing
    // is ever uploaded, across hundreds of frames.
    const uploads = result.trumaEvents.filter(
      (e) => e.kind === 'status-buffer' && e.direction === 'from-inetbox',
    );
    expect(uploads).toEqual([]);

    const flags = new Set(
      result.trumaEvents.filter((e) => e.kind === 'data-pending').map((e) => e.flag),
    );
    expect([...flags]).toEqual([0xfe]); // never 0xFF
    expect(result.stats.framesTotal).toBeGreaterThan(500);
  });

  it('keeps receiving downstream pushes, which is where the cache comes from', () => {
    // The box can answer from cache only because the CP Plus keeps telling it
    // the state unprompted. An emulated box must do the same bookkeeping.
    expect(statusBuffers.length).toBeGreaterThan(2);
    for (const e of statusBuffers) expect(e.direction).toBe('from-cp-plus');
  });

  it('decodes cleanly', () => {
    expect(result.stats.checksumBad).toBe(0);
    expect(result.stats.transportProblems).toBe(0);
  });
});

/**
 * The iNet box unplugged from a live bus and plugged back in, recorded
 * 2026-10-17. The operator pulled the harness feeding the box at t≈49 s and
 * restored it at t≈99 s.
 *
 * Recorded to settle one question for the control phase: after our own node
 * restarts, do we have to be registered again before the CP Plus will talk to
 * us? The answer is no, and this fixture is the evidence.
 */
describe('real capture: the iNet box leaves the bus and comes back', () => {
  const result = replay(parseCapture(fixture('real-reconnect-no-reregistration.lin')).events);

  const responsesFrom = (nad: number) =>
    result.trumaEvents.filter((e) => e.kind === 'service' && e.sid >= 0xf0 && e.nad === nad);

  it('decodes the whole disruption without a single error', () => {
    expect(result.stats.checksumBad).toBe(0);
    expect(result.stats.transportProblems).toBe(0);
    expect(result.stats.bytesDiscarded).toBe(0);
  });

  /**
   * The unplugged interval, read off the bus rather than from a stopwatch: it
   * is the longest hole in the box's own answers. Deriving it keeps these tests
   * independent of where the fixture was trimmed, since `trim` rebases
   * timestamps to zero.
   */
  const outage = (() => {
    const times = responsesFrom(TRUMA_NAD).map((e) => e.tMs);
    let from = 0;
    let to = 0;
    for (let i = 1; i < times.length; i++) {
      if (times[i]! - times[i - 1]! > to - from) {
        from = times[i - 1]!;
        to = times[i]!;
      }
    }
    return { from, to };
  })();

  it('shows the iNet box going away and returning', () => {
    expect(responsesFrom(TRUMA_NAD).length).toBeGreaterThan(5);
    expect(outage.to - outage.from).toBeGreaterThan(40_000);
  });

  it('never reassigns the node address, so a restart needs no registration', () => {
    // The decisive assertion. "PR SET" on the panel performs Assign NAD; if the
    // CP Plus repeated it whenever a slave reappeared, our node would have to
    // implement registration on every startup. It does not: across the whole
    // outage and recovery the master issues only Read by Identifier and the
    // Truma heartbeat, and the returning box is accepted with its old address.
    const assigns = result.trumaEvents.filter(
      (e) => e.kind === 'service' && e.sid === SID.ASSIGN_NAD,
    );
    expect(assigns).toEqual([]);
  });

  it('keeps asking for the absent box rather than giving up on it', () => {
    // Read by Identifier goes to the broadcast NAD carrying a supplier and
    // function id, and whichever device owns that function answers with its own
    // address. That query is how a slave presents itself, and the master
    // repeats it indefinitely - so a node that was offline can simply start
    // answering again whenever it is ready.
    const asks = result.linEvents.filter(
      (e) =>
        e.kind === 'frame' &&
        e.id === LIN_ID.TP_MASTER_TO_SLAVE &&
        e.data[0] === 0x7f &&
        e.data[2] === SID.READ_BY_IDENTIFIER &&
        e.data[6] === TRUMA_IDENTIFIER[2] &&
        e.data[7] === TRUMA_IDENTIFIER[3],
    );
    const inOutage = (tMs: number) => tMs > outage.from + 1 && tMs < outage.to - 1;
    expect(asks.filter((e) => inOutage(e.tMs)).length).toBeGreaterThan(5);
    // ... and none of those were answered, because nothing was there.
    expect(responsesFrom(TRUMA_NAD).filter((e) => inOutage(e.tMs))).toEqual([]);
  });

  it('finds two further Truma slaves besides the iNet box', () => {
    // The same enumeration reveals the rest of the bus: three devices from one
    // supplier, answering on NADs 0x01, 0x02 and 0x03. Only 0x03 is ours.
    expect(responsesFrom(0x01).length).toBeGreaterThan(5);
    expect(responsesFrom(0x02).length).toBeGreaterThan(5);
    expect(TRUMA_NAD).toBe(0x03);
  });
});

/**
 * A cold bus coming to life, recorded 2026-10-18 just after midnight, with the
 * Combi latched in error 632 after being asked by SMS to heat a dry boiler.
 *
 * Two things make this fixture worth keeping. It is the only recording that
 * starts before the first byte and so measures how long a restart really takes
 * to learn anything; and the error code it carries was independently reported
 * as "632H" by the device's own SMS, which makes it a cross-check on our
 * decoding rather than just a self-consistent story.
 */
describe('real capture: a cold start that finds the heater in error 632', () => {
  const events = parseCapture(fixture('real-wake-and-error-632.lin')).events;
  const result = replay(events);

  const firstBufferAt = (cid: number) =>
    result.trumaEvents.find((e) => e.kind === 'status-buffer' && e.buffer.cid === cid)?.tMs;

  it('decodes ten minutes of live traffic without a single error', () => {
    expect(result.stats.checksumBad).toBe(0);
    expect(result.stats.transportProblems).toBe(0);
    expect(result.stats.bytesDiscarded).toBe(0);
  });

  it('reads the error the device itself reported over SMS', () => {
    // The operator received "632H" by text message. We arrive at 632 from the
    // status buffer independently, which confirms both the field offset and
    // errorCodeFromBytes on real hardware.
    expect(result.state.settings.errorCode).toBe(632);
    expect(errorCodeFromBytes(Uint8Array.from([632 % 100, Math.floor(632 / 100)]))).toBe(632);
  });

  it('reports the fault on the display frames too', () => {
    expect(result.state.display.heatingStatus2).toMatchObject({ label: 'error' });
    expect(result.state.display.cpPlusDisplayStatus).toMatchObject({ code: 0x60 });
  });

  it('alternates the error code between zero and 632 across consecutive pushes', () => {
    // Reading the final value alone would say "632 throughout", which is how
    // this was first mis-summarised. The field actually flickers: the operator
    // reports 632 showing while the heating runs, clearing when everything is
    // off, and returning when heating resumes, so it reports what is currently
    // detected rather than recording that a fault occurred. Every one of these
    // buffers is byte-identical apart from the two error bytes and a drifting
    // room temperature, so nothing in the framing explains it yet.
    const codes: number[] = [];
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer' || e.buffer.cid !== COMMAND_STATUS.cid) continue;
      if (!e.buffer.spec) continue;
      const raw = decodeFieldsToObject(e.buffer.spec, e.buffer.payload).error_code;
      if (raw instanceof Uint8Array) codes.push(errorCodeFromBytes(raw));
    }
    expect(new Set(codes)).toEqual(new Set([0, 632]));
    // It changes value more than once, i.e. it is not a single transition.
    const transitions = codes.filter((c, i) => i > 0 && c !== codes[i - 1]).length;
    expect(transitions).toBeGreaterThan(1);
    expect(result.state.settings.heatingMode).toMatchObject({ label: 'off' });
  });

  it('learns the clock well before it learns the settings', () => {
    // The measurement that justifies meta.settingsKnown being driven by the
    // heating buffer alone: on this wake the clock arrived 19.5 s after the
    // first byte and the settings buffer only at 39.8 s. For those 20 seconds
    // every settings field is still null.
    const clock = firstBufferAt(COMMAND_TIME.cid)!;
    const settings = firstBufferAt(COMMAND_STATUS.cid)!;
    expect(clock).toBeLessThan(settings);
    expect(settings - clock).toBeGreaterThan(10_000);
  });

  it('does not claim to know the settings while only the clock has arrived', () => {
    const settingsAt = firstBufferAt(COMMAND_STATUS.cid)!;
    const early = replay(events.filter((e) => e.tMs < settingsAt - 1));
    expect(early.state.settings.wallTime).not.toBeNull();
    expect(early.state.meta.seenCids).toEqual([COMMAND_TIME.cid]);
    expect(early.state.meta.settingsKnown).toBe(false);
    expect(early.state.meta.lastSettingsTMs).toBeNull();
    // The buffer did arrive; that is recorded separately.
    expect(early.state.meta.lastBufferTMs).not.toBeNull();
  });
});

/**
 * The whole Truma system powered down and restarted, recorded 2026-10-18. The
 * operator cut shore power, switched the heater off, pressed the reset button
 * on the Truma itself, waited for it to come back, and switched the heater on
 * again. The CP Plus - the bus master - lost power for 11 seconds.
 *
 * This is the other half of the restart question. A returning *slave* is
 * covered by real-reconnect-no-reregistration.lin; this is the master's own
 * cold boot, which is the case that could have forced registration to be
 * handled on every startup.
 */
describe('real capture: the bus master reboots', () => {
  const result = replay(parseCapture(fixture('real-master-reboot.lin')).events);

  /** The power cut, read off the bus: the one long silence in the capture. */
  const outage = (() => {
    const times = result.linEvents.map((e) => e.tMs);
    let from = 0;
    let to = 0;
    for (let i = 1; i < times.length; i++) {
      if (times[i]! - times[i - 1]! > to - from) {
        from = times[i - 1]!;
        to = times[i]!;
      }
    }
    return { from, to };
  })();

  it('decodes the reboot without a single error', () => {
    expect(result.stats.checksumBad).toBe(0);
    expect(result.stats.transportProblems).toBe(0);
    expect(result.stats.bytesDiscarded).toBe(0);
  });

  it('shows the master going silent and coming back', () => {
    // Everything stops, not just one slave: the master is the only source of
    // frame headers, so losing it takes the whole bus down.
    expect(outage.to - outage.from).toBeGreaterThan(8_000);
  });

  it('does not re-register anything after the master cold boots', () => {
    // The assertion this fixture exists for. If the CP Plus forgot its slave
    // table across a power cut it would have to re-enumerate, and our node
    // would need to implement registration for every power interruption. It
    // does not: the table survives in non-volatile memory.
    expect(
      result.trumaEvents.filter((e) => e.kind === 'service' && e.sid === SID.ASSIGN_NAD),
    ).toEqual([]);
  });

  it('resumes the enumeration and the heartbeat within a few seconds', () => {
    const after = (sid: number) =>
      result.trumaEvents.find((e) => e.kind === 'service' && e.sid === sid && e.tMs > outage.to)
        ?.tMs;
    const enumerated = after(SID.READ_BY_IDENTIFIER)!;
    const heartbeat = after(SID.HEARTBEAT)!;
    expect(enumerated - outage.to).toBeLessThan(5_000);
    expect(heartbeat - outage.to).toBeLessThan(10_000);
  });

  it('pushes the settings buffer almost immediately, unlike a mid-stream join', () => {
    // 2.4 s after power returned, then every two seconds. Worth contrasting
    // with real-wake-and-error-632.lin, where arriving on an already-running
    // bus meant waiting 39.8 s - and with the untrimmed capture this came
    // from, where it took 98 s. A booting master volunteers everything; a bus
    // already in motion makes you wait for its own cadence.
    const settings = result.trumaEvents.filter(
      (e) => e.kind === 'status-buffer' && e.buffer.cid === COMMAND_STATUS.cid,
    );
    const firstAfter = settings.find((e) => e.tMs > outage.to)!;
    expect(firstAfter.tMs - outage.to).toBeLessThan(5_000);
    expect(settings.filter((e) => e.tMs > outage.to).length).toBeGreaterThan(3);
  });

  it('comes back with the fault gone and the heater lighting normally', () => {
    // The error had already cleared before the reset - about five hours after
    // it was raised, and 35 s before the power was cut - so the reboot is not
    // what cleared it. See the note in docs/PROTOCOL.md.
    expect(result.state.settings.errorCode).toBe(0);
    expect(result.state.display.heatingStatus2).toMatchObject({ label: 'normal' });
  });

  it('steps operating status 0 -> 4 -> 5 as the heater is switched on', () => {
    // A clean ignition with no fault in the way, which is what confirms
    // OPERATING_STATUS 4 and 5. Code 6 stays as it is: it was brief here but
    // persisted in an earlier faulted capture, and nothing yet separates them.
    const codes: number[] = [];
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer' || e.buffer.cid !== COMMAND_STATUS.cid) continue;
      if (e.tMs < outage.to || !e.buffer.spec) continue;
      const status = decodeFieldsToObject(e.buffer.spec, e.buffer.payload).operating_status;
      if (typeof status === 'number' && codes[codes.length - 1] !== status) codes.push(status);
    }
    expect(codes.slice(0, 3)).toEqual([0, 4, 5]);
    expect(enumerate(OPERATING_STATUS, 4)).toMatchObject({ label: 'starting' });
    expect(enumerate(OPERATING_STATUS, 5)).toMatchObject({ label: 'on' });
  });
});

/**
 * Byte 5 of frame 0x21, which inetbox.py reads as a flat enumeration in which
 * `0x31` is an error and `0x32` a fatal error. Across the real captures it is
 * plainly two independent nibbles, and `0x31` is an ordinary running state.
 *
 * This matters beyond tidiness: labelling a normal fan level as a fatal error
 * would tell an owner their heater had failed while it was working.
 */
describe('real captures: frame 0x21 byte 5 is two nibbles, not one code', () => {
  const codesIn = (name: string) => {
    const result = replay(parseCapture(fixture(name)).events);
    const seen = new Set<number>();
    for (const e of result.trumaEvents) {
      if (e.kind !== 'display' || !e.fields) continue;
      const level = e.fields.ventOrOperatingLevel;
      const state = e.fields.ventOrOperatingState;
      if (level && state) seen.add((level.code << 4) | state.code);
    }
    return { codes: [...seen].sort((a, b) => a - b), errorCode: result.state.settings.errorCode };
  };

  it('sweeps the high nibble through the ventilation levels, with no error', () => {
    // The operator stepped through the ventilation levels in this one.
    const { codes, errorCode } = codesIn('real-clockmode-ac-timer-vent.lin');
    expect(codes).toEqual([0x01, 0x21, 0x31, 0x41, 0x51, 0x61, 0x71]);
    expect(codes.every((c) => (c & 0x0f) === 1)).toBe(true);
    expect(errorCode).toBe(0);
  });

  it('moves the low nibble independently while the high nibble holds', () => {
    // And ran the heater on gas, electricity and mix in this one.
    const { codes, errorCode } = codesIn('real-electric-mix.lin');
    expect(codes).toEqual([0x01, 0x21, 0x22, 0x23]);
    expect(errorCode).toBe(0);
  });

  it('does not call 0x31 an error, because four captures show it is not', () => {
    for (const name of [
      'real-fan-levels.lin',
      'real-heat-high-boost.lin',
      'real-sms-upload-off.lin',
      'real-master-reboot.lin',
    ]) {
      const { codes, errorCode } = codesIn(name);
      expect(codes).toContain(0x31);
      expect(errorCode === null || errorCode === 0).toBe(true);
    }
  });

  it('reports a genuine fault through error_code, not through this byte', () => {
    // During error 632 this byte read 0x41 - level 4, state off - which is a
    // value that also occurs with no error at all. The fault is visible in
    // error_code and in heatingStatus2, which is where it should be read from.
    const result = replay(parseCapture(fixture('real-wake-and-error-632.lin')).events);
    expect(result.state.settings.errorCode).toBe(632);
    expect(result.state.display.heatingStatus2).toMatchObject({ label: 'error' });
    expect(result.state.display.ventOrOperatingLevel).toMatchObject({ code: 0x4 });
    expect(result.state.display.ventOrOperatingState).toMatchObject({ label: 'off' });
  });
});

/**
 * How often the CP Plus pushes its settings, measured rather than assumed.
 *
 * This sets the expectation a restarting node has to live with: it cannot ask
 * for the settings, so it waits for the next push, and the phase of that cycle
 * is what decides whether the wait is two seconds or a minute.
 */
describe('real captures: the settings push cadence', () => {
  const pushIntervals = (name: string) => {
    const result = replay(parseCapture(fixture(name)).events);
    const times = result.trumaEvents
      .filter((e) => e.kind === 'status-buffer' && e.buffer.cid === COMMAND_STATUS.cid)
      .map((e) => e.tMs);
    return times.slice(1).map((t, i) => t - times[i]!);
  };

  it('settles to roughly a minute when nothing is changing', () => {
    // Three captures of an unchanging system. Every gap longer than the
    // change-driven bursts lands in a narrow band around a minute, which is
    // what makes it a cycle rather than a coincidence.
    const quiet = [
      'real-error-632.lin',
      'real-error-clears-and-silent-query.lin',
      'real-timer-modes.lin',
    ].flatMap((name) => pushIntervals(name).filter((d) => d > 30_000));
    expect(quiet.length).toBeGreaterThan(5);
    for (const d of quiet) {
      expect(d).toBeGreaterThan(50_000);
      expect(d).toBeLessThan(80_000);
    }
  });

  it('bursts about every two seconds when a setting changes', () => {
    // Changing something does not wait for the cycle: the CP Plus pushes
    // immediately and then repeats while the change settles.
    const burst = pushIntervals('real-heat-eco-21-then-23.lin').filter((d) => d < 10_000);
    expect(burst.length).toBeGreaterThan(2);
    for (const d of burst) expect(d).toBeGreaterThan(1_000);
  });

  it('is the reason a cold start can wait 40 s or 98 s for the same bus', () => {
    // Neither figure is anomalous: both are a random phase against the same
    // cycle. Worth keeping as the justification for persisting last-known
    // state rather than showing nothing until the next push arrives.
    const events = parseCapture(fixture('real-wake-and-error-632.lin')).events;
    const result = replay(events);
    const firstByte = events.find((e) => e.kind === 'rx')!.tMs;
    const firstSettings = result.trumaEvents.find(
      (e) => e.kind === 'status-buffer' && e.buffer.cid === COMMAND_STATUS.cid,
    )!.tMs;
    const wait = firstSettings - firstByte;
    expect(wait).toBeGreaterThan(30_000);
    expect(wait).toBeLessThan(80_000);
  });
});

/**
 * Air conditioning, pinned to the two SMS-driven fixtures that attest it.
 *
 * These fixtures were previously swept only by the layout-length check, which
 * meant the AC mode and fan-speed offsets could be swapped, and the AC_MODE and
 * AC_FAN_SPEED labels transposed, without a single test noticing. The notes on
 * the fixtures say exactly what was sent, so the decode can be held to it.
 */
describe('real captures: air conditioning, held to what the SMS asked for', () => {
  /** Distinct (mode, fan, target, water) tuples from cid 0x34, in order of first appearance. */
  const acUploads = (name: string) => {
    const result = replay(parseCapture(fixture(name)).events);
    const seen: string[] = [];
    const out: number[][] = [];
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer' || e.buffer.cid !== COMMAND_AC.cidWrite || !e.buffer.spec)
        continue;
      const f = decodeFieldsToObject(e.buffer.spec, e.buffer.payload);
      const tuple = [f.ac_mode, f.ac_fan_speed, f.ac_target_temp, f.target_temp_water] as number[];
      const key = tuple.join(',');
      if (!seen.includes(key)) {
        seen.push(key);
        out.push(tuple);
      }
    }
    return { out, result };
  };

  it('steps cool at 22 °C through low, mid, high and night, then off', () => {
    // "AC COOL 22C at fan low, mid, high and night, then off" - so mode must
    // hold at 5 while the fan climbs 0x71..0x74, and the target must be 22 °C
    // (2950 deci-kelvin) with the water target untouched. A mode/fan or
    // target/water swap in the layout fails this at once.
    const { out } = acUploads('real-ac-cool-speeds.lin');
    expect(out).toEqual([
      [5, 0x71, 2950, 0],
      [5, 0x72, 2950, 0],
      [5, 0x73, 2950, 0],
      [5, 0x74, 2950, 0],
      [0, 0x70, 0, 0],
    ]);
  });

  it('steps vent through low, mid and high with no target at all', () => {
    const { out } = acUploads('real-ac-vent-speeds.lin');
    expect(out).toEqual([
      [4, 0x71, 0, 0],
      [4, 0x72, 0, 0],
      [4, 0x73, 0, 0],
    ]);
  });

  it('labels the modes and speeds in the order the operator sent them', () => {
    expect(enumerate(AC_MODE, 5)).toMatchObject({ label: 'cool' });
    expect(enumerate(AC_MODE, 4)).toMatchObject({ label: 'vent' });
    expect(enumerate(AC_MODE, 0)).toMatchObject({ label: 'off' });
    expect([0x70, 0x71, 0x72, 0x73, 0x74].map((c) => enumerate(AC_FAN_SPEED, c).label)).toEqual([
      'off',
      'low',
      'mid',
      'high',
      'night',
    ]);
  });

  it('reports the same change on frame 0x08 as in the upload', () => {
    // Two carriers of the same fact must agree, or one of them is misread.
    const { result } = acUploads('real-ac-cool-speeds.lin');
    const seen: string[] = [];
    for (const e of result.trumaEvents) {
      if (e.kind !== 'ac' || e.id !== LIN_ID.AC_CHANGE) continue;
      const key = `${e.fields.mode.code},${e.fields.fanSpeed.code}`;
      if (!seen.includes(key)) seen.push(key);
    }
    expect(seen.slice(0, 4)).toEqual(['5,113', '5,114', '5,115', '5,116']);
    expect(result.state.ac.targetTemp).toBe(22);
  });

  it('carries a sensor temperature on 0x17 that drifts, not a constant', () => {
    // ambientTemp has no other test. Over the vent capture it climbs from
    // 8.3 °C to 10.0 °C without ever stepping back - a reading, not a code.
    const result = replay(parseCapture(fixture('real-ac-vent-speeds.lin')).events);
    const readings = result.trumaEvents
      .filter((e) => e.kind === 'ac' && e.id === LIN_ID.AC_STATUS)
      .map((e) => (e.kind === 'ac' ? e.fields.ambientTemp : null))
      .filter((t): t is number => typeof t === 'number');
    expect(readings.length).toBeGreaterThan(50);
    expect(readings[0]).toBe(8.3);
    expect(readings[readings.length - 1]).toBe(10);
    for (let i = 1; i < readings.length; i++)
      expect(readings[i]).toBeGreaterThanOrEqual(readings[i - 1]!);
    expect(result.state.ac.ambientTemp).toBe(10);
  });
});

/**
 * Tables and offsets that only real data can pin. Each of these survived a
 * deliberate mutation - a swapped offset or a transposed label - with every
 * test still green, because nothing asserted a value that distinguished them.
 */
describe('real captures: tables that only real data can pin', () => {
  const buffers = (name: string, cid: number) =>
    replay(parseCapture(fixture(name)).events)
      .trumaEvents.filter(
        (e) => e.kind === 'status-buffer' && e.buffer.cid === cid && e.buffer.spec,
      )
      .map((e) =>
        e.kind === 'status-buffer' ? decodeFieldsToObject(e.buffer.spec!, e.buffer.payload) : {},
      );

  it('reads clock seconds from the right byte', () => {
    // The CP Plus pushes its clock once a minute on the minute, so seconds
    // are almost always zero and a wrong offset reading a constant 1 would
    // pass a "less than 60" check. The clock was set by hand in these two
    // captures, which is the only time the seconds carry a value.
    const seconds = (name: string) =>
      new Set(buffers(name, COMMAND_TIME.cid).map((f) => f.wall_time_seconds as number));
    expect(seconds('real-clockmode-ac-timer-vent.lin')).toContain(44);
    expect(seconds('real-clockmode-ac-timer-vent.lin')).toContain(48);
    expect(seconds('real-timer-and-clock.lin')).toContain(17);
    expect(seconds('real-timer-and-clock.lin')).toContain(27);
  });

  it('reads the clock mode as the operator switched it: 24h, 12h, 24h', () => {
    const modes = buffers('real-clockmode-ac-timer-vent.lin', COMMAND_TIME.cid).map(
      (f) => f.clock_mode as number,
    );
    expect(new Set(modes)).toEqual(new Set([0, 1]));
    // It was switched, not merely different between two captures.
    expect(modes.filter((m, i) => i > 0 && m !== modes[i - 1]).length).toBeGreaterThanOrEqual(1);
    expect(enumerate(CLOCK_MODE, 0)).toMatchObject({ label: '24h' });
    expect(enumerate(CLOCK_MODE, 1)).toMatchObject({ label: '12h' });
  });

  it('labels the ventilation modes as the panel names them', () => {
    // The SMS captures name the fan mode in their notes: eco for one, high
    // for the other. The vent capture stepped through all ten fan-only levels.
    const ventCodes = (name: string) => {
      const result = replay(parseCapture(fixture(name)).events);
      const codes = new Set<number>();
      for (const e of result.trumaEvents) {
        if (e.kind === 'display' && e.fields?.ventMode) codes.add(e.fields.ventMode.code);
      }
      return codes;
    };
    expect(ventCodes('real-sms-upload-eco-40.lin')).toContain(0x0b);
    expect(ventCodes('real-sms-upload-high-60.lin')).toContain(0x0d);
    expect(enumerate(VENT_MODE, 0x0b)).toMatchObject({ label: 'eco' });
    expect(enumerate(VENT_MODE, 0x0d)).toMatchObject({ label: 'high' });
    const levels = ventCodes('real-clockmode-ac-timer-vent.lin');
    for (let n = 1; n <= 10; n++) {
      expect(levels).toContain(n);
      expect(enumerate(VENT_MODE, n)).toMatchObject({ label: `vent ${n}` });
    }
  });

  it('shows "heating on" on the panel only while the heater runs', () => {
    const statuses = (name: string) => {
      const result = replay(parseCapture(fixture(name)).events);
      const codes = new Set<number>();
      for (const e of result.trumaEvents) {
        if (e.kind === 'display' && e.fields?.cpPlusDisplayStatus)
          codes.add(e.fields.cpPlusDisplayStatus.code);
      }
      return codes;
    };
    expect(statuses('real-heat-eco-21-then-23.lin')).toContain(0xf0);
    expect(statuses('real-idle-inetbox.lin')).not.toContain(0xf0);
    expect(enumerate(CP_PLUS_DISPLAY_STATUS, 0xf0)).toMatchObject({ label: 'heating on' });
    // The Combi running without heating the room - water only, or fan-only
    // ventilation - shows 0x70 and never 0xf0. inetbox.py calls 0x70 "fatal
    // error"; both captures ran with error_code 0 throughout.
    for (const name of ['real-water-levels.lin', 'real-clockmode-ac-timer-vent.lin']) {
      expect(statuses(name), name).toContain(0x70);
      expect(statuses(name), name).not.toContain(0xf0);
    }
    expect(enumerate(CP_PLUS_DISPLAY_STATUS, 0x70)).toMatchObject({
      label: 'combi on, room heating off',
    });
    // And 0x20 is the resting value with the air conditioner off, so it is
    // not "standby, ac on" either.
    expect(statuses('real-idle-inetbox.lin')).toContain(0x20);
    expect(enumerate(CP_PLUS_DISPLAY_STATUS, 0x20).label).not.toContain('ac on');
    // Bit 0x20 is a flag on top of the state: the same four states arrive
    // with it set or clear, and bit 7 is what says the room is being heated.
    // real-master-reboot carries only the flag-clear half, 0xd0 among them,
    // while its settings buffers report the heater running with error_code 0;
    // 0xd0 is therefore "heating on", not inetbox.py's "error".
    expect(statuses('real-master-reboot.lin')).toContain(0xd0);
    expect(statuses('real-master-reboot.lin')).not.toContain(0xf0);
    expect(enumerate(CP_PLUS_DISPLAY_STATUS, 0xd0)).toMatchObject({
      label: 'heating on',
      known: true,
    });
    // Nor is 0x60 "boiler error": it is 0x40 with the flag set, and it turns
    // up in healthy captures - this one holds no fault at any step.
    expect(statuses('real-heat-eco-21-then-23.lin')).toContain(0x60);
    expect(enumerate(CP_PLUS_DISPLAY_STATUS, 0x60)).toMatchObject({
      label: 'boiler off',
      known: true,
    });
    for (const code of [0x00, 0x20, 0x40, 0x50, 0x60, 0x70, 0xd0, 0xf0]) {
      const label = enumerate(CP_PLUS_DISPLAY_STATUS, code);
      expect(label, `0x${code.toString(16)}`).toMatchObject({ known: true });
      expect((code & 0x80) !== 0, `0x${code.toString(16)}`).toBe(label.label === 'heating on');
    }
  });

  it('knows the fan code the real box uploads for auto mode', () => {
    // 0x77 is not one of the four speeds; the box sends it in `auto` while
    // frame 0x17 reports the speed the unit actually chose.
    const result = replay(parseCapture(fixture('real-ac-modes.lin')).events);
    const fanCodes = result.trumaEvents
      .filter(
        (e) =>
          e.kind === 'status-buffer' &&
          e.direction === 'from-inetbox' &&
          e.buffer.cid === COMMAND_AC.cidWrite,
      )
      .map((e) => (e.kind === 'status-buffer' ? e.buffer.payload[2] : -1));
    expect(fanCodes).toContain(0x77);
    expect(enumerate(AC_FAN_SPEED, 0x77)).toMatchObject({ label: 'auto', known: true });
  });

  it('treats 0xAAAA as "not set", which every idle display frame carries', () => {
    // Frame 0x20 reads `aa aa` for the room target whenever nothing is set.
    // Drop 0xAAAA from the off-codes and that decodes to 4096.4 °C.
    expect(TEMP_OFF_CODES).toContain(0xaaaa);
    expect(tempFromCode(0xaaaa)).toBeNull();
    const result = replay(parseCapture(fixture('real-idle-inetbox.lin')).events);
    const raw = result.linEvents.find((e) => e.kind === 'frame' && e.id === LIN_ID.DISPLAY_0);
    expect(raw && raw.kind === 'frame' ? [raw.data[0], raw.data[1]] : null).toEqual([0xaa, 0xaa]);
    expect(result.state.display.targetTempRoom).toBeNull();
  });

  it('reads the energy buffer’s mix and power from the right bytes', () => {
    // Gas, electric and mix at 900 W and 1800 W, from the shore-power capture.
    const energy = buffers('real-electric-mix.lin', COMMAND_ENERGY.cidWrite);
    expect(energy.length).toBeGreaterThan(3);
    expect(new Set(energy.map((f) => f.energy_mix))).toEqual(new Set([1, 2, 3]));
    expect(new Set(energy.map((f) => f.el_power_level))).toEqual(new Set([0, 900, 1800]));
    expect(new Set(energy.map((f) => f.energy_unknown_01))).toEqual(new Set([0]));
  });
});

/**
 * The chunk-independence property, on every real fixture rather than one.
 *
 * Chunk boundaries are where framing bugs live, and each real capture has its
 * own. Four re-chunkings of each - byte-at-a-time, a fixed odd size, and two
 * random seeds - must produce the same framed events and the same accounting.
 */
describe('real captures: framing is chunk-independent on every fixture', () => {
  const names = readdirSync(join(__dirname, 'fixtures'))
    .filter((f) => f.startsWith('real-') && f.endsWith('.lin'))
    .sort();
  /**
   * Adjacent runs of discarded bytes are merged first. The framer emits what
   * it has when a chunk ends rather than holding unsynced bytes back, so a run
   * of noise arriving in one chunk is reported as one discarded event and the
   * same bytes arriving singly as several. That is a property of when it
   * reports, not of what it framed: the bytes, their order and the total are
   * identical either way, and the accounting below asserts the total. Three of
   * the 2026-11 captures begin mid-frame, which is what brought it to light.
   */
  const merged = (events: readonly { kind: string; bytes?: Uint8Array }[]) => {
    const out: { kind: string; bytes?: Uint8Array }[] = [];
    for (const e of events) {
      const prev = out[out.length - 1];
      if (e.kind === 'discarded' && prev?.kind === 'discarded') {
        out[out.length - 1] = { ...prev, bytes: Uint8Array.from([...prev.bytes!, ...e.bytes!]) };
        continue;
      }
      out.push(e);
    }
    return out;
  };
  const shape = (events: readonly { kind: string; bytes?: Uint8Array }[]) =>
    JSON.stringify(merged(events), (key, value) =>
      key === 'tMs' || key === 'headerTMs' || key === 'dataStartTMs'
        ? undefined
        : value instanceof Uint8Array
          ? Array.from(value)
          : value,
    );
  const accounting = (r: ReturnType<typeof replay>) => ({
    frames: r.stats.framesTotal,
    checksumBad: r.stats.checksumBad,
    unanswered: r.stats.unansweredTotal,
    discarded: r.stats.bytesDiscarded,
    parityRejects: r.stats.parityRejects,
    buffers: r.stats.statusBuffers,
    problems: r.stats.transportProblems,
    pending: r.pendingBytes,
  });

  it('covers every real fixture', () => {
    expect(names.length).toBeGreaterThan(20);
  });

  /**
   * The guard against a lossy recording reaching the corpus.
   *
   * A segmented transfer is one message sent over consecutive slots: a first
   * frame `0x1n` and then `0x21`, `0x22`, … in order. Neither the master nor a
   * slave can skip a frame of its own message, so a gap in that run is not
   * protocol behaviour - it is bytes the recorder never saw.
   *
   * Three captures from 2026-11-02/03 had exactly that, 29 to 47 gaps each,
   * because `pkill` on a running `tools/capture-remote.sh` leaves the remote
   * recorder alive for the rest of its own timeout and the two readers split
   * the byte stream. They were read, for a while, as evidence that the master
   * runs a second schedule in which slaves answer a slot later - a protocol
   * finding that never happened. This is what would have caught it on the
   * first run, and the master's own direction is the one that proves it: the
   * CP Plus cannot be late answering itself.
   */
  it('has no gaps inside a segmented transfer, in either direction', () => {
    for (const name of names) {
      const result = replay(parseCapture(fixture(name)).events);
      for (const id of [LIN_ID.TP_MASTER_TO_SLAVE, LIN_ID.TP_SLAVE_TO_MASTER]) {
        let expected: number | null = null;
        const gaps: string[] = [];
        for (const e of result.linEvents) {
          if (e.kind !== 'frame' || e.id !== id) continue;
          const pci = e.data[1]!;
          if ((pci & 0xf0) === 0x10) {
            expected = 0x21;
            continue;
          }
          if ((pci & 0xf0) !== 0x20 || expected === null) continue;
          if (pci !== expected)
            gaps.push(
              `${e.tMs.toFixed(0)}ms expected 0x${expected.toString(16)} got 0x${pci.toString(16)}`,
            );
          expected = pci + 1;
        }
        expect(gaps, `${name} id 0x${id.toString(16)}: frames missing from the recording`).toEqual(
          [],
        );
      }
    }
  });

  for (const name of names) {
    it(`holds for ${name}`, () => {
      const events = parseCapture(fixture(name)).events;
      const reference = replay(events);
      const expected = shape(reference.linEvents);
      for (const rechunk of [
        { mode: 'fixed' as const, size: 1 },
        { mode: 'fixed' as const, size: 7 },
        { mode: 'random' as const, seed: 3 },
        { mode: 'random' as const, seed: 99 },
      ]) {
        const again = replay(events, { rechunk });
        expect(again.bytesIn, name).toBe(reference.bytesIn);
        // Prove the re-chunking happened: byte-at-a-time means one chunk per byte.
        if (rechunk.mode === 'fixed' && rechunk.size === 1) {
          expect(again.chunksIn, name).toBe(reference.bytesIn);
        }
        expect(shape(again.linEvents), `${name} ${JSON.stringify(rechunk)}`).toBe(expected);
        expect(accounting(again), `${name} ${JSON.stringify(rechunk)}`).toEqual(
          accounting(reference),
        );
      }
    });
  }
});
