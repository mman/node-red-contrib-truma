/**
 * Renders decoded traffic as text, for the CLI's annotated listing.
 *
 * Kept separate from the decoding so the layout can change without touching
 * anything that interprets bytes, and so the renderers can be tested on
 * constructed events rather than on captures.
 */

import { formatBytes } from './capture/format.js';
import type { LinEvent } from './lin/framer.js';
import { LIN_ID } from './lin/pid.js';
import { serviceName } from './lin/transport.js';
import type { Enumerated } from './truma/conversions.js';
import type { TrumaEvent } from './truma/decoder.js';
import { commandMatchFor } from './truma/fields.js';
import type { TrumaState } from './truma/state.js';

const ID_LABELS: Readonly<Record<number, string>> = {
  [LIN_ID.AC_CHANGE]: 'ac-set',
  [LIN_ID.AC_STATUS]: 'ac',
  [LIN_ID.DATA_PENDING]: 'pending',
  [LIN_ID.DISPLAY_0]: 'display0',
  [LIN_ID.DISPLAY_1]: 'display1',
  [LIN_ID.DISPLAY_2]: 'display2',
  [LIN_ID.TP_MASTER_TO_SLAVE]: 'tp-m→s',
  [LIN_ID.TP_SLAVE_TO_MASTER]: 'tp-s→m',
};

function hex2(n: number): string {
  return n.toString(16).padStart(2, '0');
}

function time(tMs: number): string {
  return (tMs / 1000).toFixed(3).padStart(10);
}

function idLabel(id: number): string {
  return `0x${hex2(id)} ${(ID_LABELS[id] ?? '?').padEnd(8)}`;
}

/** One line for a framed event. */
export function renderLinEvent(event: LinEvent): string {
  switch (event.kind) {
    case 'frame': {
      const flag = event.checksumOk ? '  ' : ' !';
      const latency = event.dataStartTMs - event.headerTMs;
      const timing = latency >= 0.5 ? ` +${latency.toFixed(1)}ms` : '';
      return (
        `${time(event.tMs)}  ${idLabel(event.id)} ${formatBytes(event.data)}` +
        `  cs=${hex2(event.checksum)}${flag}${event.checksumOk ? '' : ' CHECKSUM ERROR'}` +
        `  ${event.checksumKind.padEnd(8)}${timing}`
      );
    }
    case 'unanswered-header':
      return `${time(event.tMs)}  ${idLabel(event.id)} (no answer)`;
    case 'discarded':
      return `${time(event.tMs)}  ----           ${formatBytes(event.bytes)}  discarded (${event.reason})`;
  }
}

function enumText(value: Enumerated | null | undefined): string {
  if (!value) return '-';
  return value.known ? value.label : `${value.label}`;
}

function tempText(value: number | null | undefined): string {
  if (value === undefined) return '-';
  return value === null ? 'off' : `${value.toFixed(1)}°C`;
}

/** Indented lines describing what the decoder made of a frame. */
export function renderTrumaEvent(event: TrumaEvent): string[] {
  switch (event.kind) {
    case 'display': {
      const f = event.fields;
      const parts: string[] = [];
      if (f.targetTempRoom !== undefined) parts.push(`target room ${tempText(f.targetTempRoom)}`);
      if (f.targetTempWater !== undefined)
        parts.push(`target water ${tempText(f.targetTempWater)}`);
      if (f.currentTempRoom !== undefined) parts.push(`room ${tempText(f.currentTempRoom)}`);
      if (f.currentTempWater !== undefined) parts.push(`water ${tempText(f.currentTempWater)}`);
      if (f.voltage !== undefined) parts.push(`${f.voltage.toFixed(1)} V`);
      if (f.energyMix) parts.push(`mix ${enumText(f.energyMix)}`);
      if (f.energyMode) parts.push(`mode ${enumText(f.energyMode)}`);
      if (f.ventMode) parts.push(`vent ${enumText(f.ventMode)}`);
      if (f.ventOrOperatingLevel) parts.push(enumText(f.ventOrOperatingLevel));
      if (f.ventOrOperatingState) parts.push(enumText(f.ventOrOperatingState));
      if (f.cpPlusDisplayStatus) parts.push(enumText(f.cpPlusDisplayStatus));
      if (f.heatingStatus) parts.push(enumText(f.heatingStatus));
      if (f.heatingStatus2) parts.push(enumText(f.heatingStatus2));
      return [`              display: ${parts.join(', ')}`];
    }

    case 'ac': {
      const f = event.fields;
      const parts = [`mode ${enumText(f.mode)}`, `fan ${enumText(f.fanSpeed)}`];
      if (f.targetTemp !== null) parts.push(`target ${f.targetTemp.toFixed(1)}°C`);
      if (f.ambientTemp !== undefined && f.ambientTemp !== null) {
        parts.push(`sensor ${f.ambientTemp.toFixed(1)}°C`);
      }
      return [`              air conditioning: ${parts.join(', ')}`];
    }

    case 'data-pending':
      return [
        `              data pending: 0x${hex2(event.flag)} ` +
          `(${event.updateReady ? 'the iNet box has an update ready' : 'waiting for updates'})`,
      ];

    case 'service': {
      const arrow = event.direction === 'from-cp-plus' ? 'CP Plus →' : '→ CP Plus';
      const nad = event.nad === 0x7f ? 'broadcast' : `nad 0x${hex2(event.nad)}`;
      return [
        `              ${arrow} ${serviceName(event.sid)} [${nad}${event.forUs ? '' : ', not for us'}]` +
          (event.payload.length ? ` ${formatBytes(event.payload)}` : ''),
      ];
    }

    case 'status-buffer': {
      const b = event.buffer;
      const match = commandMatchFor(b.cid);
      const from = event.direction === 'from-cp-plus' ? 'CP Plus' : 'iNet box';
      const lines = [
        `              status buffer from ${from}: cid 0x${hex2(b.cid)}` +
          `${match ? ` (${match.spec.name}, ${match.form} form)` : ' (unknown layout)'}` +
          ` len ${b.length} counter ${b.commandCounter}` +
          ` cs=${hex2(b.checksum)}${b.checksumOk ? '' : ` BAD, expected ${hex2(b.checksumExpected)}`}` +
          `${b.truncated ? ' TRUNCATED' : ''}`,
      ];
      if (b.counterOnly) lines.push('                command counter only, no settings');
      else lines.push(`                ${formatBytes(b.payload)}`);
      return lines;
    }

    case 'idle-slot':
      return ['              bus idle: the master had nothing to send in this slot'];

    case 'unanswered':
      return [];

    case 'problem':
      return [`              problem (${event.reason}): ${event.detail}`];
  }
}

/** A multi-line summary of the accumulated state. */
export function renderState(state: TrumaState): string {
  const { settings, display, meta } = state;
  const lines: string[] = ['Settings (from status buffers)'];
  if (!meta.settingsKnown) {
    lines.push('  none seen - no status buffer was exchanged in this capture');
  } else {
    lines.push(`  target room        ${tempText(settings.targetTempRoom)}`);
    lines.push(`  target water       ${tempText(settings.targetTempWater)}`);
    lines.push(`  current room       ${tempText(settings.currentTempRoom)}`);
    lines.push(`  current water      ${tempText(settings.currentTempWater)}`);
    lines.push(`  heating mode       ${enumText(settings.heatingMode)}`);
    lines.push(`  energy mix         ${enumText(settings.energyMix)}`);
    lines.push(`  electric power     ${settings.elPowerLevel ?? '-'} W`);
    lines.push(`  operating status   ${enumText(settings.operatingStatus)}`);
    lines.push(`  error code         ${settings.errorCode ?? '-'}`);
    if (settings.wallTime)
      lines.push(`  clock              ${settings.wallTime} (${enumText(settings.clockSource)})`);
    if (settings.timerStart)
      lines.push(
        `  timer              ${settings.timerStart} - ${settings.timerStop}${settings.timerActive ? '' : ' (off)'}`,
      );
    if (settings.acTimerStart)
      lines.push(
        `  ac timer           ${settings.acTimerStart} - ${settings.acTimerStop}${settings.acTimerActive ? '' : ' (off)'}`,
      );
  }

  lines.push('');
  lines.push('Display (from frames 0x20-0x22)');
  lines.push(
    `  room / water       ${tempText(display.currentTempRoom)} / ${tempText(display.currentTempWater)}`,
  );
  lines.push(
    `  target room/water  ${tempText(display.targetTempRoom)} / ${tempText(display.targetTempWater)}`,
  );
  lines.push(
    `  voltage            ${display.voltage === null ? '-' : `${display.voltage.toFixed(1)} V`}`,
  );
  lines.push(`  panel status       ${enumText(display.cpPlusDisplayStatus)}`);
  lines.push(
    `  heating status     ${enumText(display.heatingStatus)} / ${enumText(display.heatingStatus2)}`,
  );
  lines.push(`  vent mode          ${enumText(display.ventMode)}`);

  lines.push('');
  lines.push('Air conditioning');
  lines.push(`  mode               ${enumText(state.ac.mode)}`);
  lines.push(`  fan speed          ${enumText(state.ac.fanSpeed)}`);
  lines.push(`  target             ${tempText(state.ac.targetTemp)}`);
  lines.push(`  sensor             ${tempText(state.ac.ambientTemp)}`);

  lines.push('');
  lines.push('Bus');
  lines.push(`  iNet box present   ${meta.inetboxPresent ? 'yes' : 'not seen'}`);
  lines.push(
    `  command ids seen   ${meta.seenCids.length ? meta.seenCids.map((c) => `0x${hex2(c)}`).join(', ') : 'none'}`,
  );
  lines.push(`  command counter    ${meta.commandCounter ?? '-'}`);

  const unknown = Object.entries(state.unknown);
  if (unknown.length > 0) {
    lines.push('');
    lines.push('Undecoded bytes (the raw material for further reverse engineering)');
    for (const [key, value] of unknown.sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`  ${key.padEnd(22)} 0x${hex2(value)}`);
    }
  }

  return lines.join('\n');
}
