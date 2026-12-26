/**
 * The `truma-homekit` node: one HomeKit service's worth of the heater.
 *
 * It sits between the truma node and one node-red-contrib-homekit-bridged
 * service node, and does the translating both ways. Wire the truma node's
 * state and command outputs and the service node's output into its input;
 * its first output goes to the service node, its second back to the truma
 * node. Eight roles, one node each: the two thermostats and the heating's
 * fan, the heater-cooler and its fan, and the three temperature sensors.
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
  CHARACTERISTIC_PROPERTIES,
  HOMEKIT_ROLES,
  PARENT_FOR_ROLE,
  SERVICE_FOR_ROLE,
  homekitMapping,
  initialMemory,
  isFromHomekit,
  isHomekitRole,
  type Characteristics,
  type HomekitMemory,
  type HomekitRole,
} from './adapters/homekit.js';
import type { TrumaControl } from './truma/control.js';

export interface TrumaHomekitDef extends NodeDef {
  role?: string;
  acceptUnsessioned?: boolean | string;
  defaultTarget?: string | number;
  revertAfterMs?: string | number;
  /** How often the timeout is checked; a test knob. */
  tickMs?: string | number;
  /** How long values are held before they go to the service node; a test knob. */
  coalesceMs?: string | number;
}

export interface TrumaHomekitSettings {
  role: HomekitRole | undefined;
  acceptUnsessioned: boolean;
  defaultTarget: number;
  revertAfterMs: number;
  tickMs: number;
  coalesceMs: number;
}

/**
 * A command the CP Plus never asks for fails after 120 s, and one it asks
 * for is judged within 90 s of the last upload; this covers both with room.
 */
export const REVERT_AFTER_MS = 240_000;
const TICK_MS = 5_000;
/**
 * Values are held this long and only the last per characteristic goes out.
 * HAP-NodeJS batches its notifications over about a quarter of a second and
 * does not collapse two values for one characteristic; the Home app takes the
 * first of them. A change refused on the spot - passive mode, the policy -
 * would otherwise put the optimistic value and its reversal in one batch,
 * and the Home app would keep the one that was taken back.
 */
export const COALESCE_MS = 100;
/** The property that rides on an intent and comes back on its verdict. */
const TAG = '_trumaHomekit';

function num(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

export function readHomekitSettings(def: TrumaHomekitDef): TrumaHomekitSettings {
  return {
    role: isHomekitRole(def.role) ? def.role : undefined,
    acceptUnsessioned: bool(def.acceptUnsessioned, false),
    defaultTarget: Math.min(30, Math.max(5, num(def.defaultTarget, 18))),
    revertAfterMs: Math.max(1000, num(def.revertAfterMs, REVERT_AFTER_MS)),
    tickMs: Math.max(10, num(def.tickMs, TICK_MS)),
    coalesceMs: Math.max(0, num(def.coalesceMs, COALESCE_MS)),
  };
}

/** A few words for the status line, from what was last sent to HomeKit. */
export function describeOut(role: HomekitRole, out: OutValues | null): string {
  if (!out) return 'waiting for the heater';
  const temp = out.CurrentTemperature !== undefined ? `${out.CurrentTemperature}°C` : '';
  switch (role) {
    case 'room-thermostat':
    case 'water-thermostat':
    case 'ac-thermostat':
      return [
        out.TargetHeatingCoolingState
          ? `${role === 'ac-thermostat' ? 'cool' : 'heat'} ${out.TargetTemperature}°C`
          : 'off',
        ['', 'heating', 'cooling'][out.CurrentHeatingCoolingState as number] ?? '',
        temp,
      ]
        .filter(Boolean)
        .join(' · ');
    case 'room-fan':
    case 'ac-fan':
      return out.Active ? `on ${out.RotationSpeed}%` : 'off';
    default:
      return [
        temp || 'no reading',
        out.StatusActive ? '' : 'inactive',
        out.StatusFault ? 'fault' : '',
      ]
        .filter(Boolean)
        .join(' · ');
  }
}

export function registerTrumaHomekit(RED: NodeAPI): void {
  function TrumaHomekitNode(this: Node, def: TrumaHomekitDef): void {
    RED.nodes.createNode(this, def);
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const node = this;
    const settings = readHomekitSettings(def);
    const role = settings.role;
    if (!role) {
      node.status({ fill: 'red', shape: 'ring', text: 'choose a role' });
      node.error(`truma-homekit: no role chosen; expected one of ${HOMEKIT_ROLES.join(', ')}`);
      return;
    }
    const mapping = homekitMapping(role, { defaultTarget: settings.defaultTarget });
    let state: AdapterState<HomekitMemory> = initialState(initialMemory());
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

    // What is on its way to the service node, merged key by key, so that a
    // value and its reversal within the window cancel out (see COALESCE_MS).
    let pendingOut: OutValues | null = null;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const queueOut = (values: OutValues) => {
      pendingOut = { ...(pendingOut ?? {}), ...values };
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        const out = pendingOut;
        pendingOut = null;
        if (out) node.send([{ topic: 'homekit', payload: out }, null]);
      }, settings.coalesceMs);
    };

    type Send = (msg: (NodeMessage | null)[]) => void;
    const apply = (input: AdapterInput<Characteristics>, send: Send) => {
      const r = step(state, input, mapping, { revertAfterMs: settings.revertAfterMs });
      state = r.state;
      if (r.emit) queueOut(r.emit);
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
      } else if (isFromHomekit(msg, settings.acceptUnsessioned)) {
        apply({ kind: 'integration', message: msg.payload as Characteristics, tMs }, send);
      } else {
        done(
          new Error(
            `not a truma state, a command verdict, or a change from HomeKit (topic ${msg.topic ?? 'none'})`,
          ),
        );
        return;
      }
      done();
    });

    node.on('close', (done: () => void) => {
      clearInterval(timer);
      if (flushTimer) clearTimeout(flushTimer);
      node.status({});
      done();
    });

    showStatus();
  }

  RED.nodes.registerType(
    'truma-homekit',
    TrumaHomekitNode as unknown as Parameters<NodeAPI['nodes']['registerType']>[1],
  );

  // The editor fetches the properties JSON and the layout from here, so that
  // the table in the help, docs/INTEGRATIONS.md and the code cannot drift apart.
  RED.httpAdmin.get('/truma-homekit/roles', (_req, res) => {
    res.json(
      HOMEKIT_ROLES.map((role) => ({
        role,
        service: SERVICE_FOR_ROLE[role],
        parent: PARENT_FOR_ROLE[role] ?? null,
        properties: CHARACTERISTIC_PROPERTIES[role],
      })),
    );
  });
  RED.httpAdmin.get('/truma-homekit/properties/:role', (req, res) => {
    const role = req.params.role;
    if (!isHomekitRole(role)) {
      res.status(404).json({ error: `unknown role ${role}` });
      return;
    }
    res.json(CHARACTERISTIC_PROPERTIES[role]);
  });
}
