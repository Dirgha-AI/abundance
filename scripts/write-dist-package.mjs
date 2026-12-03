#!/usr/bin/env node
/**
 * Mark the compiled output as CommonJS.
 *
 * The root package.json declares "type": "module" because the Vite frontend is
 * ESM. tsc, however, emits CommonJS into dist/ (`"module": "CommonJS"`). Without
 * a marker, Node loads dist/daemon/index.js as ESM and the process dies on its
 * first line with "exports is not defined in ES module scope".
 *
 * Writing `dist/package.json` with `{"type":"commonjs"}` makes the nearest
 * package.json describe what the files actually are, so `node dist/daemon/index.js`
 * works from a plain build as well as inside the container.
 *
 * This lived only in the Dockerfile at first, which meant a local build could
 * never be started - the bug was invisible until the image ran.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, 'dist');

mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, 'package.json'), `${JSON.stringify({ type: 'commonjs' }, null, 2)}\n`);

console.log('marked dist/ as CommonJS');
