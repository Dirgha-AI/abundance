#!/usr/bin/env node
/**
 * Fail the build if dist-web/index.html references an asset that is not on
 * disk. A tracked-but-stale index.html once shipped pointing at hashed
 * assets from a previous build, rendering a blank page (audit F2): vite's
 * emptyOutDir only protects a single clean build, not a committed file.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const webDir = join(root, 'dist-web');
const indexPath = join(webDir, 'index.html');

if (!existsSync(indexPath)) {
  console.error('check-dist-web: dist-web/index.html missing — run `vite build` first');
  process.exit(1);
}

const html = readFileSync(indexPath, 'utf8');
const refs = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
const missing = refs.filter((ref) => !existsSync(join(webDir, ref)));

if (missing.length > 0) {
  console.error('check-dist-web: index.html references missing files:');
  for (const ref of missing) console.error(`  ${ref}`);
  process.exit(1);
}
console.log(`check-dist-web: all ${refs.length} referenced assets present`);
