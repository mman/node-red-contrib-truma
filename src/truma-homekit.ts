/** Node-RED entry point: Node-RED `require()`s this file and calls the export. */
import { registerTrumaHomekit } from './homekit-node.js';

module.exports = registerTrumaHomekit;
