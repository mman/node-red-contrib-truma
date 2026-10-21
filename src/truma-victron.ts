/** Node-RED entry point: Node-RED `require()`s this file and calls the export. */
import { registerTrumaVictron } from './victron-node.js';

module.exports = registerTrumaVictron;
