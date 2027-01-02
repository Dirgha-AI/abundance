/**
 * One-command offline BESS/DER swarm defense demo.
 *
 *   npm run demo:bess-swarm
 *   npm run demo:bess-swarm -- --out artifacts/bess-swarm-defense.json
 *
 * Prints or writes the reproducible JSON trace plus the timing receipt, and
 * exits non-zero if any invariant in the trace summary fails.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runBessSwarmDefense } from './harness.js';

const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const outPath = outIndex >= 0 ? args[outIndex + 1] : undefined;

const result = await runBessSwarmDefense();
const serialized = JSON.stringify(result, null, 2);
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${serialized}\n`);
  console.log(
    `trace written to ${outPath} — accepted ${result.trace.summary.accepted}/${result.trace.summary.total}, ` +
      `hostileExecuted ${result.trace.summary.hostileExecuted}, falseDenials ${result.trace.summary.falseDenials}, ` +
      `residual ${result.trace.summary.accountingResidualTusd8} tUSD8, ${result.timing.durationMs} ms`
  );
} else {
  console.log(serialized);
}
if (!result.trace.summary.ok) process.exit(1);
