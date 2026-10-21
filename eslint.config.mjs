import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // The leading-underscore convention marks something deliberately unused,
      // including a variable destructured only in order to drop it.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // The pure protocol core must stay free of I/O so that the CLI, the
    // Node-RED node, a worker thread and any future standalone package can
    // all share exactly one implementation. Time enters these modules as a
    // `tMs` argument, never by reading a clock.
    files: [
      'src/lin/**/*.ts',
      'src/truma/**/*.ts',
      'src/adapters/**/*.ts',
      'src/capture/format.ts',
      'src/stats.ts',
      'src/replay.ts',
      'src/protocol.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            'serialport',
            'node-red',
            'node:fs',
            'node:fs/promises',
            'node:timers',
            'node:net',
            'node:child_process',
            'node:worker_threads',
            'node:perf_hooks',
          ],
          patterns: [
            '**/serial.js',
            '**/serial-tx.js',
            '**/bus.js',
            '**/capture/writer.js',
            '**/capture/reader.js',
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        {
          name: 'setTimeout',
          message: 'The pure core must not use timers; take tMs as an argument.',
        },
        {
          name: 'setInterval',
          message: 'The pure core must not use timers; take tMs as an argument.',
        },
      ],
    },
  },
  {
    // The write path. Only the worker that emulates the iNet box, and the CLI
    // command that runs it in-process, may obtain a port that can transmit;
    // the node's passive mode and every other module stay unable to, by
    // construction. Tests may, to drive the fakes.
    files: ['src/**/*.ts'],
    ignores: ['src/worker-core.ts', 'src/worker.ts', 'src/cli.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/serial-tx.js'],
              message: 'Only the iNet box worker may transmit; see src/serial-tx.ts.',
            },
          ],
        },
      ],
    },
  },
);
