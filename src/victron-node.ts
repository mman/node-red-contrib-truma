/**
 * The `truma-victron` node: one switch or sensor on the GX display.
 *
 * It sits between the truma node and one node-red-contrib-victron virtual
 * switch (or virtual temperature sensor) and translates both ways. Wire the
 * truma node's state and command outputs and the virtual switch's second
 * output into its input; its first output goes to the virtual switch, its
 * second back to the truma node. The virtual switch itself is created and
 * typed on the Victron side; this node tells the editor how.
 *
 * The mapping and the optimism live in src/adapters; this file owns what a
 * Node-RED node has to: the clock, a timer, the status line, and sending.
 */

import type { Node, NodeAPI, NodeDef, NodeMessage } from 'node-red';
import {
  initialState,
  step,
  type AdapterInput,
  type AdapterState,
  type OutValues,
} from './adapters/core.js';
import {
  VICTRON_ROLES,
  VICTRON_SPECS,
  initialMemory,
  isFromVictron,
  isVictronRole,
  victronMapping,
  type VictronMemory,
  type VictronMessage,
  type VictronRole,
} from './adapters/victron.js';
import type { TrumaControl } from './truma/control.js';
import { REVERT_AFTER_MS } from './homekit-node.js';

export interface TrumaVictronDef extends NodeDef {
  role?: string;
  output?: string;
  temperaturePath?: string;
  defaultTarget?: string | number;
  defaultAcTarget?: string | number;
  revertAfterMs?: string | number;
  tickMs?: string | number;
}

export interface TrumaVictronSettings {
  role: VictronRole | undefined;
  output: string;
  temperaturePath: string;
  defaultTarget: number;
  defaultAcTarget: number;
  revertAfterMs: number;
  tickMs: number;
}

const TICK_MS = 5_000;
const TAG = '_trumaVictron';

function num(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function readVictronSettings(def: TrumaVictronDef): TrumaVictronSettings {
  return {
    role: isVictronRole(def.role) ? def.role : undefined,
    output: (def.output ?? '').trim() || 'output_1',
    temperaturePath: (def.temperaturePath ?? '').trim().replace(/^\//, '') || 'Temperature',
    defaultTarget: Math.min(30, Math.max(5, num(def.defaultTarget, 18))),
    defaultAcTarget: Math.min(30, Math.max(16, num(def.defaultAcTarget, 25))),
    revertAfterMs: Math.max(1000, num(def.revertAfterMs, REVERT_AFTER_MS)),
    tickMs: Math.max(10, num(def.tickMs, TICK_MS)),
  };
}

/** A few words for the status line, from what was last sent to the GX. */
export function describeOut(role: VictronRole, out: OutValues | null): string {
  if (!out) return 'waiting for the heater';
  const spec = VICTRON_SPECS[role];
  const value = (suffix: string) => Object.entries(out).find(([k]) => k.endsWith(suffix))?.[1];
  const measurement = value('/Measurement');
  const shown = measurement !== undefined ? ` · ${measurement}°C` : '';
  if (spec.node === 'virtual-temperature') {
    const t = Object.values(out)[0];
    return t === undefined ? 'no reading' : `${t}°C`;
  }
  if (spec.type === 1) return value('/State') ? 'on' : 'off';
  if (spec.type === 4) {
    const segment = spec.steps?.[(value('/Dimming') as number) - 1] ?? '?';
    return value('/State') ? segment : `off (${segment})`;
  }
  const setpoint = value('/Dimming');
  return `${setpoint}°C${shown}`;
}

export function registerTrumaVictron(RED: NodeAPI): void {
  function TrumaVictronNode(this: Node, def: TrumaVictronDef): void {
    RED.nodes.createNode(this, def);
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const node = this;
    const settings = readVictronSettings(def);
    const role = settings.role;
    if (!role) {
      node.status({ fill: 'red', shape: 'ring', text: 'choose a role' });
      node.error(`truma-victron: no role chosen; expected one of ${VICTRON_ROLES.join(', ')}`);
      return;
    }
    const mapping = victronMapping(role, {
      output: settings.output,
      temperaturePath: settings.temperaturePath,
      defaultTarget: settings.defaultTarget,
      defaultAcTarget: settings.defaultAcTarget,
    });
    let state: AdapterState<VictronMemory> = initialState(initialMemory());
    let note: string | undefined;

    const showStatus = () => {
      if (note) {
        node.status({ fill: 'red', shape: 'ring', text: `${role} · ${note}` });
        return;
      }
      if (!state.control) {
        node.status({ fill: 'yellow', shape: 'ring', text: `${role} · waiting for the heater` });
        return;
      }
      const pending = state.local !== null || state.control.pending !== null;
      node.status({
        fill: pending ? 'blue' : 'green',
        shape: 'dot',
        text: `${role} · ${describeOut(role, state.lastOut)}${pending ? ' · pending' : ''}`,
      });
    };

    type Send = (msg: (NodeMessage | null)[]) => void;
    const apply = (input: AdapterInput<VictronMessage>, send: Send) => {
      const r = step(state, input, mapping, { revertAfterMs: settings.revertAfterMs });
      state = r.state;
      if (r.emit) send([{ topic: 'victron', payload: r.emit }, null]);
      if (r.intent) {
        send([
          null,
          { topic: 'truma/intent', payload: r.intent, [TAG]: { node: node.id, seq: r.seq } },
        ]);
      }
      if (r.remember) send([null, { topic: 'truma/remember', payload: { remember: r.remember } }]);
      if (r.note) {
        if (r.note.startsWith('reverted')) {
          note = r.note;
          node.warn(`${role}: ${r.note}`);
        } else node.log(`${role}: ${r.note}`);
      }
      if (input.kind === 'state' || input.kind === 'integration') note = undefined;
      showStatus();
    };

    const timer = setInterval(
      () => apply({ kind: 'tick', tMs: Date.now() }, (m) => node.send(m)),
      settings.tickMs,
    );
    timer.unref?.();

    node.on('input', (msg, send, done) => {
      const tMs = Date.now();
      const tagged = msg as NodeMessage & { [TAG]?: { node?: string; seq?: number } };
      if (msg.topic === 'truma/state') {
        const control = (msg.payload as { control?: TrumaControl } | undefined)?.control;
        if (!control) {
          done(new Error('a truma/state message without a control view; update the truma node'));
          return;
        }
        apply({ kind: 'state', control, tMs }, send);
      } else if (msg.topic === 'truma/command') {
        const p = msg.payload as { terminal?: boolean; ok?: boolean | null; detail?: string };
        if (p.terminal) {
          apply(
            {
              kind: 'verdict',
              ok: p.ok === true,
              detail: p.detail ?? '',
              mine: tagged[TAG]?.node === node.id,
              seq: tagged[TAG]?.seq,
              tMs,
            },
            send,
          );
        }
      } else if (isFromVictron(msg)) {
        apply({ kind: 'integration', message: msg as VictronMessage, tMs }, send);
      } else {
        done(
          new Error(
            `not a truma state, a command verdict, or a change from the GX (topic ${msg.topic ?? 'none'})`,
          ),
        );
        return;
      }
      done();
    });

    node.on('close', (done: () => void) => {
      clearInterval(timer);
      node.status({});
      done();
    });

    showStatus();
  }

  RED.nodes.registerType(
    'truma-victron',
    TrumaVictronNode as unknown as Parameters<NodeAPI['nodes']['registerType']>[1],
  );

  RED.httpAdmin.get('/truma-victron/roles', (_req, res) => {
    res.json(VICTRON_ROLES.map((role) => ({ role, ...VICTRON_SPECS[role] })));
  });
}
