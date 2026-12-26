import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHARACTERISTIC_PROPERTIES,
  HOMEKIT_ROLES,
  PARENT_FOR_ROLE,
  SERVICE_FOR_ROLE,
} from '../src/adapters/homekit.js';
import {
  VICTRON_ROLES,
  VICTRON_SPECS,
  stepLegend,
  type VictronRole,
} from '../src/adapters/victron.js';
import { parseInput } from '../src/index.js';

const EXAMPLES = join(__dirname, '..', 'examples');
const INTEGRATIONS = readFileSync(join(__dirname, '..', 'docs', 'INTEGRATIONS.md'), 'utf8');

interface FlowNode {
  id: string;
  type: string;
  z?: string;
  wires?: string[][];
  [key: string]: unknown;
}

function example(name: string): FlowNode[] {
  return JSON.parse(readFileSync(join(EXAMPLES, name), 'utf8')) as FlowNode[];
}

/** Node types a shipped example may use: ours, Node-RED's core, and the two integrations. */
const KNOWN_TYPES = new Set([
  'tab',
  'comment',
  'debug',
  'inject',
  'change',
  'truma-inetbox',
  'truma-homekit',
  'truma-victron',
  'homekit-service',
  'victron-virtual-switch',
  'victron-virtual',
]);

describe('the example flows', () => {
  for (const name of readdirSync(EXAMPLES).filter((f) => f.endsWith('.json'))) {
    describe(name, () => {
      const nodes = example(name);
      const ids = new Set(nodes.map((n) => n.id));

      it('uses only node types that exist, and wires only to nodes that exist', () => {
        for (const n of nodes) {
          expect(KNOWN_TYPES.has(n.type), `${n.id} is a ${n.type}`).toBe(true);
          for (const port of n.wires ?? [])
            for (const target of port) expect(ids.has(target), `${n.id} → ${target}`).toBe(true);
        }
      });

      it('puts every node on a tab', () => {
        const tabs = new Set(nodes.filter((n) => n.type === 'tab').map((n) => n.id));
        for (const n of nodes.filter((n) => n.type !== 'tab'))
          expect(tabs.has(String(n.z)), n.id).toBe(true);
      });

      it('injects only payloads the truma node accepts', () => {
        // A timestamp, the inject node's default, is refused as a number.
        const truma = new Set(nodes.filter((n) => n.type === 'truma-inetbox').map((n) => n.id));
        for (const n of nodes.filter((n) => n.type === 'inject')) {
          if (!(n.wires ?? []).some((port) => port.some((t) => truma.has(t)))) continue;
          const payload =
            n.payloadType === 'json'
              ? (JSON.parse(String(n.payload)) as unknown)
              : n.payloadType === 'str'
                ? String(n.payload)
                : undefined;
          expect(payload, `${n.id} sends a ${String(n.payloadType)}`).toBeDefined();
          expect(parseInput(payload).kind, n.id).not.toBe('invalid');
        }
      });
    });
  }
});

describe('examples/homekit.json', () => {
  const nodes = example('homekit.json');
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const adapters = nodes.filter((n) => n.type === 'truma-homekit');
  const services = nodes.filter((n) => n.type === 'homekit-service');
  const truma = nodes.find((n) => n.type === 'truma-inetbox')!;

  it('has one adapter and one service node per role', () => {
    expect(adapters.map((a) => a.role).sort()).toEqual([...HOMEKIT_ROLES].sort());
    expect(services).toHaveLength(HOMEKIT_ROLES.length);
  });

  it('wires the truma state and commands into every adapter, and every adapter back', () => {
    for (const a of adapters) {
      expect(truma.wires![0], `state → ${a.id}`).toContain(a.id);
      expect(truma.wires![2], `commands → ${a.id}`).toContain(a.id);
      expect(a.wires![1], `${a.id} → truma`).toContain(truma.id);
    }
  });

  it('pairs each adapter with a service node of the right service, both ways', () => {
    for (const a of adapters) {
      const role = a.role as (typeof HOMEKIT_ROLES)[number];
      const svcId = a.wires![0]![0]!;
      const svc = byId.get(svcId)!;
      expect(svc.type).toBe('homekit-service');
      expect(svc.serviceName, role).toBe(SERVICE_FOR_ROLE[role]);
      expect(svc.wires![0], `${svcId} → ${a.id}`).toContain(a.id);
      expect(JSON.parse(String(svc.characteristicProperties))).toEqual(
        CHARACTERISTIC_PROPERTIES[role],
      );
    }
  });

  it('links the heating fan to its thermostat, and the rest to the bridge', () => {
    for (const a of adapters) {
      const role = a.role as (typeof HOMEKIT_ROLES)[number];
      const svc = byId.get(a.wires![0]![0]!)!;
      const parentRole = PARENT_FOR_ROLE[role];
      if (parentRole) {
        const parentAdapter = adapters.find((p) => p.role === parentRole)!;
        expect(svc.isParent, role).toBe(false);
        expect(svc.bridge, role).toBe('');
        expect(svc.parentService, role).toBe(parentAdapter.wires![0]![0]);
      } else {
        expect(svc.isParent, role).toBe(true);
        expect(svc.bridge, role).toBe('REPLACE-WITH-YOUR-BRIDGE');
        expect(svc.parentService, role).toBe('');
      }
    }
  });

  it('ships the truma node passive: going active is a decision for the owner', () => {
    expect(truma.mode).toBe('passive');
    expect(truma.confirmActive).toBe(false);
  });
});

describe('examples/victron.json', () => {
  const nodes = example('victron.json');
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const adapters = nodes.filter((n) => n.type === 'truma-victron');
  const truma = nodes.find((n) => n.type === 'truma-inetbox')!;

  it('has one adapter per role, each paired with a Victron node of the kind its spec names', () => {
    // Every role but the two separate toggles: a stepped switch has its own
    // off, so the level controls are the on/off and the toggles would only
    // repeat them.
    const inExample = VICTRON_ROLES.filter((r) => r !== 'heater-switch' && r !== 'ac-switch');
    expect(adapters.map((a) => a.role).sort()).toEqual([...inExample].sort());
    for (const a of adapters) {
      const role = a.role as VictronRole;
      const spec = VICTRON_SPECS[role];
      const target = byId.get(a.wires![0]![0]!)!;
      if (spec.node === 'virtual-temperature') {
        expect(target.type, role).toBe('victron-virtual');
        expect(target.device, role).toBe('temperature');
        expect(target.temperature_type, role).toBe(spec.temperatureType);
      } else {
        expect(target.type, role).toBe('victron-virtual-switch');
        expect(target.switch_1_type, role).toBe(spec.type);
        if (spec.steps) {
          // A stepped switch: as many segments as levels, the labels the spec
          // names (off first), and the legend in the name for GUIs without labels.
          expect(target.switch_1_max, role).toBe(spec.steps.length);
          expect(JSON.parse(String(target.switch_1_label)), role).toEqual(spec.labels);
          expect(String(target.switch_1_customname), role).toContain(stepLegend(spec.steps));
          expect(target.outputs, role).toBe(3);
          // The on/off comes out of the second output, the segment of the third.
          expect(target.wires![2], `${target.id} value → ${a.id}`).toContain(a.id);
        } else if (spec.min !== undefined) {
          expect(target.switch_1_min, role).toBe(spec.min);
          expect(target.switch_1_max, role).toBe(spec.max);
          expect(target.switch_1_step, role).toBe(spec.step);
        }
        expect(target.switch_1_include_measurement, role).toBe(spec.measurement === true);
        expect(target.wires![1], `${target.id} → ${a.id}`).toContain(a.id);
      }
    }
  });

  it('wires the truma state and commands into every adapter, and every adapter back', () => {
    for (const a of adapters) {
      expect(truma.wires![0], `state → ${a.id}`).toContain(a.id);
      expect(truma.wires![2], `commands → ${a.id}`).toContain(a.id);
      expect(a.wires![1], `${a.id} → truma`).toContain(truma.id);
    }
  });

  it('ships the truma node passive', () => {
    expect(truma.mode).toBe('passive');
  });
});

describe('the integrations document', () => {
  it('quotes the characteristic properties exactly as the code has them', () => {
    for (const role of HOMEKIT_ROLES) {
      const json = JSON.stringify(CHARACTERISTIC_PROPERTIES[role]);
      if (json === '{}') continue;
      expect(INTEGRATIONS, role).toContain(json);
    }
  });
});
