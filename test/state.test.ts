import { describe, expect, it } from 'vitest';
import { LinFramer } from '../src/lin/framer.js';
import { LIN_ID } from '../src/lin/pid.js';
import { TrumaDecoder } from '../src/truma/decoder.js';
import {
  applyEvents,
  diffState,
  emptyState,
  summarise,
  type TrumaState,
} from '../src/truma/state.js';
import {
  COMMAND_AC_TIMER,
  COMMAND_STATUS,
  COMMAND_TIME,
  COMMAND_TIMER,
} from '../src/truma/fields.js';
import { SID } from '../src/truma/decoder.js';
import {
  displayFrames,
  sessionBytes,
  statusBuffer,
  statusPayload,
  timePayload,
  transferFrames,
} from './session.js';
import { encodeFieldsFull } from '../src/truma/fields.js';
import { tempToCode } from '../src/truma/conversions.js';
import { replay } from '../src/replay.js';
import { parseCapture } from '../src/capture/format.js';
import { fixture } from './helpers.js';

function decode(bytes: number[]): TrumaState {
  const framer = new LinFramer();
  const decoder = new TrumaDecoder();
  return applyEvents(emptyState(), decoder.push(framer.push(Uint8Array.from(bytes), 0)));
}

describe('emptyState', () => {
  it('starts with everything unknown rather than zero', () => {
    // "Not yet known" and "off" must stay distinguishable: a capture that
    // starts mid-conversation would otherwise look like a heater set to zero.
    const state = emptyState();
    expect(state.settings.targetTempRoom).toBeNull();
    expect(state.display.voltage).toBeNull();
    expect(state.meta.settingsKnown).toBe(false);
    expect(state.meta.inetboxPresent).toBe(false);
    expect(state.meta.seenCids).toEqual([]);
  });
});

describe('applyEvents', () => {
  it('fills the settings from a status buffer', () => {
    const state = decode(sessionBytes());
    expect(state.settings).toMatchObject({
      targetTempRoom: 21.5,
      targetTempWater: 60,
      currentTempRoom: 21,
      currentTempWater: 19,
      elPowerLevel: 900,
      errorCode: 0,
    });
    expect(state.settings.heatingMode).toMatchObject({ code: 1, label: 'eco', known: true });
    expect(state.settings.energyMix).toMatchObject({ code: 1, label: 'gas' });
    expect(state.settings.operatingStatus).toMatchObject({ code: 5, label: 'on' });
    expect(state.meta.settingsKnown).toBe(true);
  });

  it('fills the display from the broadcast frames', () => {
    const state = decode(displayFrames());
    expect(state.display).toMatchObject({
      targetTempRoom: 21.5,
      currentTempRoom: 21,
      currentTempWater: 19,
      voltage: 13.3,
    });
    expect(state.display.cpPlusDisplayStatus).toMatchObject({ label: 'heating on' });
  });

  it('does not treat the clock buffer as knowing the settings', () => {
    // Observed on a real bus waking from idle: the first byte arrived, the
    // clock buffer followed 19.5 s later and the heating settings buffer only
    // 39.8 s later. For those 20 s every settings field is still null, so a
    // `settingsKnown` that any buffer could set would assert knowledge the
    // node does not have - and `summarise` would then report "target off".
    const state = decode(
      transferFrames(
        LIN_ID.TP_MASTER_TO_SLAVE,
        SID.DOWNLOAD,
        statusBuffer(COMMAND_TIME.cid, 1, timePayload(0, 33, 0)),
      ),
    );
    expect(state.settings.wallTime).toBe('00:33:00');
    expect(state.meta.seenCids).toEqual([COMMAND_TIME.cid]);
    expect(state.meta.settingsKnown).toBe(false);
    expect(state.meta.lastSettingsTMs).toBeNull();
    // The buffer did arrive, though, and that is worth recording separately.
    expect(state.meta.lastBufferTMs).not.toBeNull();
  });

  it('keeps the two sections apart', () => {
    // Display frames alone must not populate settings: they are not settings,
    // and conflating them would hide that no buffer has been exchanged.
    const state = decode(displayFrames());
    expect(state.meta.settingsKnown).toBe(false);
    expect(state.settings.targetTempRoom).toBeNull();
    expect(state.display.targetTempRoom).toBe(21.5);
  });

  it('assembles the wall clock from its three bytes', () => {
    const state = decode(
      transferFrames(
        LIN_ID.TP_MASTER_TO_SLAVE,
        SID.DOWNLOAD,
        statusBuffer(COMMAND_TIME.cid, 1, timePayload(9, 7, 5)),
      ),
    );
    expect(state.settings.wallTime).toBe('09:07:05');
    expect(state.settings.clockSource).toMatchObject({ code: 2, label: 'inetbox' });
  });

  it('keeps the panel’s clock when the box writes one: a write is a request, not the time', () => {
    const state = decode([
      ...transferFrames(
        LIN_ID.TP_MASTER_TO_SLAVE,
        SID.DOWNLOAD,
        statusBuffer(COMMAND_TIME.cid, 1, timePayload(14, 5, 30)),
      ),
      // The box's upload answers the request-upload service: SID 0xBA + 0x40.
      ...transferFrames(
        LIN_ID.TP_SLAVE_TO_MASTER,
        0xfa,
        statusBuffer(COMMAND_TIME.cidWrite, 2, timePayload(9, 7, 5)),
      ),
    ]);
    expect(state.settings.wallTime).toBe('14:05:30');
    expect(state.meta.seenCids).toEqual([COMMAND_TIME.cidWrite, COMMAND_TIME.cid]);
  });

  it('assembles the timer window from its four bytes', () => {
    const payload = encodeFieldsFull(COMMAND_TIMER, {
      timer_active: 1,
      timer_start_hours: 6,
      timer_start_minutes: 30,
      timer_stop_hours: 8,
      timer_stop_minutes: 0,
      timer_target_temp_room: tempToCode(18),
    });
    const state = decode(
      transferFrames(
        LIN_ID.TP_MASTER_TO_SLAVE,
        SID.DOWNLOAD,
        statusBuffer(COMMAND_TIMER.cid, 1, payload),
      ),
    );
    expect(state.settings.timerStart).toBe('06:30');
    expect(state.settings.timerStop).toBe('08:00');
    expect(state.settings.timerActive).toBe(1);
    expect(state.settings.timerTargetTempRoom).toBe(18);
  });

  it('assembles the air-conditioning timer the same way, from its own layout', () => {
    const payload = encodeFieldsFull(COMMAND_AC_TIMER, {
      ac_timer_active: 1,
      ac_timer_mode: 5,
      ac_timer_fan_speed: 0x72,
      ac_timer_target_temp: tempToCode(22),
      ac_timer_start_hours: 4,
      ac_timer_start_minutes: 17,
      ac_timer_stop_hours: 20,
      ac_timer_stop_minutes: 39,
    });
    const state = decode(
      transferFrames(
        LIN_ID.TP_MASTER_TO_SLAVE,
        SID.DOWNLOAD,
        statusBuffer(COMMAND_AC_TIMER.cid, 1, payload),
      ),
    );
    expect(state.settings.acTimerStart).toBe('04:17');
    expect(state.settings.acTimerStop).toBe('20:39');
    expect(state.settings.acTimerActive).toBe(1);
    expect(state.settings.acTimerMode).toMatchObject({ label: 'cool' });
    expect(state.settings.acTimerFanSpeed).toMatchObject({ label: 'mid' });
    expect(state.settings.acTimerTargetTemp).toBe(22);
    // The heating timer is untouched by it.
    expect(state.settings.timerStart).toBeNull();
  });

  it('records every command id it has seen, in order', () => {
    const state = decode(sessionBytes());
    expect(state.meta.seenCids).toEqual([COMMAND_TIME.cid, 0x32, COMMAND_STATUS.cid]);
  });

  it('notices that something else is answering as the iNet box', () => {
    // The fact that governs whether transmitting could ever be safe.
    expect(decode(sessionBytes()).meta.inetboxPresent).toBe(true);
    expect(decode(displayFrames()).meta.inetboxPresent).toBe(false);
  });

  it('takes the command counter from the iNet box’s uploads, not the CP Plus’s pushes', () => {
    // The session has the CP Plus pushing with counters 0x11 and 0x13 and the
    // box uploading with 0x12. A writer continues from the box's number: on
    // the real bus the CP Plus's pushes all carry zero, so following them
    // would reset the counter to nothing useful.
    const state = decode(sessionBytes());
    expect(state.meta.commandCounter).toBe(0x12);
    expect(state.meta.acknowledgedCounter).toBeNull();
  });

  it('accepts a counter-only buffer without disturbing the settings', () => {
    const withSettings = decode(sessionBytes());
    const after = applyEvents(
      withSettings,
      new TrumaDecoder().push(
        new LinFramer().push(
          Uint8Array.from(
            transferFrames(
              LIN_ID.TP_MASTER_TO_SLAVE,
              SID.DOWNLOAD,
              statusBuffer(0x0d, 0x42, new Uint8Array(0)),
            ),
          ),
          0,
        ),
      ),
    );
    // The counter-only 0x0D buffer is the CP Plus acknowledging an upload by
    // echoing its counter; it is not a new counter for a writer to adopt.
    expect(after.meta.acknowledgedCounter).toBe(0x42);
    expect(after.meta.commandCounter).toBe(0x12);
    expect(after.settings.targetTempRoom).toBe(21.5);
  });

  it('collects undecoded bytes rather than dropping them', () => {
    const state = decode(sessionBytes());
    expect(Object.keys(state.unknown)).toContain('frame_20_byte_6');
    expect(Object.keys(state.unknown)).toContain('unknown_03');
  });

  it('labels a code it does not recognise without losing it', () => {
    const payload = encodeFieldsFull(COMMAND_STATUS, {
      target_temp_room: tempToCode(20),
      heating_mode: 0x7a, // not a mode anyone has documented
    });
    const state = decode(
      transferFrames(
        LIN_ID.TP_MASTER_TO_SLAVE,
        SID.DOWNLOAD,
        statusBuffer(COMMAND_STATUS.cid, 1, payload),
      ),
    );
    expect(state.settings.heatingMode).toEqual({
      code: 0x7a,
      label: 'unknown (0x7a)',
      known: false,
    });
  });

  it('is immutable: applying an event leaves the previous snapshot alone', () => {
    const before = emptyState();
    const after = decode(sessionBytes());
    expect(before.settings.targetTempRoom).toBeNull();
    expect(after.settings.targetTempRoom).toBe(21.5);
    expect(after).not.toBe(before);
  });

  it('ignores problems and unanswered headers', () => {
    const framer = new LinFramer();
    const decoder = new TrumaDecoder();
    const events = decoder.push(framer.push(Uint8Array.from([0x11, 0x22, 0x33, 0x44]), 0));
    expect(applyEvents(emptyState(), events)).toEqual(emptyState());
  });
});

describe('diffState', () => {
  it('finds nothing between a state and itself', () => {
    expect(diffState(emptyState(), emptyState())).toEqual([]);
  });

  it('names what changed', () => {
    const changed = diffState(emptyState(), decode(displayFrames()));
    expect(changed).toContain('display.voltage');
    expect(changed).toContain('display.currentTempRoom');
  });

  it('ignores the timestamps, which change on every frame', () => {
    // Without this, change-only emission would emit on every single frame and
    // the whole option would be pointless.
    const once = decode(displayFrames());
    const twice = applyEvents(
      once,
      new TrumaDecoder().push(new LinFramer().push(Uint8Array.from(displayFrames()), 99999)),
    );
    expect(twice.meta.lastFrameTMs).not.toBe(once.meta.lastFrameTMs);
    expect(diffState(once, twice)).toEqual([]);
  });

  it('reports a newly seen command id', () => {
    const before = decode(displayFrames());
    const after = decode(sessionBytes());
    expect(diffState(before, after)).toContain('meta.seenCids');
    expect(diffState(before, after)).toContain('meta.settingsKnown');
  });

  it('reports a changed setting', () => {
    const base = decode(sessionBytes());
    const warmer = applyEvents(
      base,
      new TrumaDecoder().push(
        new LinFramer().push(
          Uint8Array.from(
            transferFrames(
              LIN_ID.TP_MASTER_TO_SLAVE,
              SID.DOWNLOAD,
              statusBuffer(
                COMMAND_STATUS.cid,
                0x20,
                statusPayload({ target_temp_room: tempToCode(23) }),
              ),
            ),
          ),
          0,
        ),
      ),
    );
    // Only the setting: a CP Plus push does not move the command counter.
    expect(diffState(base, warmer)).toEqual(['settings.targetTempRoom']);
  });
});

describe('summarise', () => {
  it('says so when nothing has been heard', () => {
    expect(summarise(emptyState())).toBe('no data yet');
  });

  it('reads the panel values when only display frames have arrived', () => {
    // With no settings buffer the mode falls back to the display's own energy
    // mode, which this frame reports as gas.
    expect(summarise(decode(displayFrames()))).toBe('21.0°C · target 21.5 · gas · 13.3V');
  });

  it('prefers the settings over the display once they are known', () => {
    expect(summarise(decode(sessionBytes()))).toBe('21.0°C · target 21.5 · eco · 13.3V');
  });

  it('says the target is off rather than omitting it', () => {
    const state = decode(
      transferFrames(
        LIN_ID.TP_MASTER_TO_SLAVE,
        SID.DOWNLOAD,
        statusBuffer(
          COMMAND_STATUS.cid,
          1,
          statusPayload({ target_temp_room: 0, current_temp_room: tempToCode(18) }),
        ),
      ),
    );
    expect(summarise(state)).toContain('target off');
  });
});

describe('applyEvents refuses damaged buffers', () => {
  it('does not take settings from a buffer that fails its own checksum', () => {
    // docs/PROTOCOL.md calls a failed buffer checksum "the clearest signal that
    // either the capture is damaged or the layout is misunderstood". Before
    // this test the state took such a buffer as authoritative and went green.
    const result = replay(parseCapture(fixture('status-buffer-bad-checksum.lin')).events);
    expect(result.trumaEvents.some((e) => e.kind === 'status-buffer' && !e.buffer.checksumOk)).toBe(
      true,
    );
    expect(result.state.meta.settingsKnown).toBe(false);
    expect(result.state.settings.targetTempRoom).toBeNull();
    // Still recorded as seen, which is what a diagnostic wants to know.
    expect(result.state.meta.seenCids).toContain(COMMAND_STATUS.cid);
    expect(result.state.meta.lastBufferTMs).not.toBeNull();
  });

  it('does not take settings from a buffer that arrived cut short', () => {
    const full = statusBuffer(COMMAND_STATUS.cid, 1, statusPayload());
    const cut = full.subarray(0, full.length - 6);
    const state = decode(transferFrames(LIN_ID.TP_MASTER_TO_SLAVE, SID.DOWNLOAD, cut));
    expect(state.meta.seenCids).toContain(COMMAND_STATUS.cid);
    expect(state.meta.settingsKnown).toBe(false);
    expect(state.settings.targetTempRoom).toBeNull();
    expect(state.settings.heatingMode).toBeNull();
  });
});

describe('command counters on the real bus', () => {
  it('follows the box’s uploads and the CP Plus’s acknowledgements separately', () => {
    // One SMS command: the box uploads with counters 1, 2, 5, 7 and the CP
    // Plus answers the first with a counter-only buffer echoing 1. A writer
    // continues from 7; the acknowledgement trails it.
    const eco = replay(parseCapture(fixture('real-sms-upload-eco-40.lin')).events).state.meta;
    expect(eco.commandCounter).toBe(7);
    // The fixture runs 45 s past the command, long enough for all four
    // acknowledgements, so the last one echoes the last upload.
    expect(eco.acknowledgedCounter).toBe(7);
    // The next command's uploads run 8, 9, 12, 13.
    const high = replay(parseCapture(fixture('real-sms-upload-high-60.lin')).events).state.meta;
    expect(high.commandCounter).toBe(13);
    expect(high.acknowledgedCounter).toBe(13);
  });

  it('only ever acknowledges a counter the box actually used', () => {
    const result = replay(parseCapture(fixture('real-electric-mix.lin')).events);
    const used = new Set<number>();
    const acknowledged: number[] = [];
    for (const e of result.trumaEvents) {
      if (e.kind !== 'status-buffer') continue;
      if (e.direction === 'from-inetbox') used.add(e.buffer.commandCounter);
      else if (e.buffer.counterOnly) acknowledged.push(e.buffer.commandCounter);
    }
    expect(acknowledged.length).toBeGreaterThan(10);
    for (const c of acknowledged) expect(used).toContain(c);
    // And the CP Plus's own pushes never move the writer's counter.
    expect(result.state.meta.commandCounter).toBe(Math.max(...used));
  });
});
