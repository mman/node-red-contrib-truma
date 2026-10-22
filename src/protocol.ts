/**
 * The pure protocol core, re-exported as one module.
 *
 * Nothing re-exported here touches a serial port, the filesystem, a timer or
 * Node-RED; time enters these modules as a `tMs` argument. That is enforced by
 * an eslint rule rather than left to discipline, so the core can be used from
 * the CLI, from the Node-RED node, from a worker process, or lifted into a
 * package of its own without anything having to be untangled first.
 */

export * from './lin/pid.js';
export * from './lin/checksum.js';
export * from './lin/framer.js';
export * from './lin/transport.js';

export * from './truma/conversions.js';
export * from './truma/fields.js';
export * from './truma/statusbuffer.js';
export * from './truma/display.js';
export * from './truma/decoder.js';
export * from './truma/state.js';

export * from './capture/format.js';
export * from './stats.js';
export * from './replay.js';
