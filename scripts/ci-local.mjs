#!/usr/bin/env node
/**
 * ci-local.mjs — the release gates, runnable on any machine with Node and npm.
 *
 * Runs, in order: typecheck, tests, contracts (forge test), build, audit.
 * Prints a per-gate summary and exits non-zero if any executed blocking gate failed.
 * The audit gate reports but never fails the run.
 *
 *   node scripts/ci-local.mjs            all gates
 *   node scripts/ci-local.mjs --fast     skip build
 *   node scripts/ci-local.mjs --no-audit skip the npm audit gate
 *   node scripts/ci-local.mjs --only=contracts
 *
 * Artifacts land in artifacts/ci-local.json.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT_PATH = join(ROOT, 'artifacts', 'ci-local.json');
const IS_WINDOWS = process.platform === 'win32';
const FOUNDRY_INSTALL_HINT =
  'install Foundry: curl -L https://foundry.paradigm.xyz | bash && foundryup (Windows: winget install Foundry.Foundry)';

const FORGE_CANDIDATES = [
  process.env.FORGE_BIN,
  'D:\\programs\\foundry\\forge.exe',
  process.env.USERPROFILE ? join(process.env.USERPROFILE, '.foundry', 'bin', 'forge.exe') : null,
  '/usr/local/bin/forge',
  process.env.HOME ? join(process.env.HOME, '.foundry', 'bin', 'forge') : null,
].filter(Boolean);

const USAGE = `Usage: node scripts/ci-local.mjs [--fast] [--no-audit] [--only=<gate>]

Gates: typecheck, tests, contracts, build, audit

  --fast        skip the build gate
  --no-audit    skip the npm audit gate
  --only=<gate> run exactly one gate
  --help        show this message`;

function parseArgs(argv) {
  const options = { fast: false, noAudit: false, only: null, help: false };

  for (const arg of argv) {
    if (arg === '--fast') options.fast = true;
    else if (arg === '--no-audit') options.noAudit = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('--only=')) options.only = arg.slice('--only='.length);
    else throw new Error(`unknown argument: ${arg}`);
  }

  return options;
}

function commandWorks(command, args) {
  const [executable, spawnArgs] = IS_WINDOWS ? [[command, ...args].join(' '), []] : [command, args];
  const result = spawnSync(executable, spawnArgs, { stdio: 'ignore', shell: IS_WINDOWS });
  return result.status === 0;
}

function resolveForge() {
  if (commandWorks('forge', ['--version'])) return 'forge';
  for (const candidate of FORGE_CANDIDATES) {
    if (existsSync(candidate) && commandWorks(candidate, ['--version'])) return candidate;
  }
  return null;
}

function quote(part) {
  return /[\s"]/.test(part) ? `"${part.replace(/"/g, '\\"')}"` : part;
}

function runGate(command, args) {
  return new Promise((resolveGate) => {
    const started = Date.now();
    // Windows needs a shell to resolve npm/npx .cmd shims; joining the whole
    // command line first keeps Node from concatenating unescaped arguments.
    const [executable, spawnArgs] = IS_WINDOWS
      ? [[command, ...args].map(quote).join(' '), []]
      : [command, args];
    const child = spawn(executable, spawnArgs, {
      cwd: ROOT,
      stdio: 'inherit',
      shell: IS_WINDOWS,
      env: process.env,
    });

    child.on('error', (error) => {
      console.error(`\n  spawn failed: ${error.message}`);
      resolveGate({ exitCode: 127, durationMs: Date.now() - started });
    });
    child.on('close', (code, signal) => {
      resolveGate({ exitCode: code ?? (signal ? 1 : 0), durationMs: Date.now() - started });
    });
  });
}

function skipped(reason) {
  return { skip: reason };
}

function buildGates(options) {
  return [
    {
      name: 'typecheck',
      blocking: true,
      run: () => ({ command: 'npm', args: ['run', 'lint'] }),
    },
    {
      name: 'tests',
      blocking: true,
      // Two workers, not one per core: every file that builds an engine opens a
      // PostgreSQL pool, workers are reused, and the pools accumulate until the
      // server answers "sorry, too many clients already". PostgreSQL's connection
      // budget is the binding constraint here, not CPU.
      run: () => ({ command: 'npx', args: ['vitest', 'run', '--maxWorkers=2'] }),
    },
    {
      name: 'contracts',
      blocking: true,
      run: () => {
        const forge = resolveForge();
        if (!forge) return skipped(FOUNDRY_INSTALL_HINT);
        // lib/ is gitignored, so a fresh checkout has no forge-std and every
        // test file fails on its import. Bootstrap it here, once.
        const stdDir = join(ROOT, 'lib', 'forge-std');
        if (!existsSync(join(stdDir, 'src', 'Test.sol'))) {
          rmSync(stdDir, { recursive: true, force: true });
          // A plain clone, not `forge install`: that path goes through git
          // submodule machinery and fails on a checkout without .gitmodules.
          const cloned = spawnSync(
            'git',
            ['clone', '--depth', '1', 'https://github.com/foundry-rs/forge-std.git', stdDir],
            { cwd: ROOT, stdio: 'ignore' },
          );
          if (cloned.status !== 0 || !existsSync(join(stdDir, 'src', 'Test.sol'))) {
            return skipped('forge-std missing and cloning it failed (network?)');
          }
        }
        return { command: forge, args: ['test'] };
      },
    },
    {
      name: 'build',
      blocking: true,
      skipReason: options.fast ? '--fast' : null,
      run: () => ({ command: 'npm', args: ['run', 'build'] }),
    },
    {
      name: 'audit',
      blocking: false,
      skipReason: options.noAudit ? '--no-audit' : null,
      run: () => ({ command: 'npm', args: ['audit', '--audit-level=high'] }),
    },
  ];
}

function formatDuration(ms) {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function statusLabel(status) {
  if (status === 'PASS') return 'PASS';
  if (status === 'FAIL') return 'FAIL';
  if (status === 'WARN') return 'WARN';
  return 'SKIP';
}

function preflight() {
  if (!existsSync(join(ROOT, 'package.json'))) {
    console.error(`ci-local: no package.json in ${ROOT} — run this script from the repository.`);
    return false;
  }
  if (!existsSync(join(ROOT, 'node_modules'))) {
    console.error(`ci-local: node_modules is missing in ${ROOT}.`);
    console.error('ci-local: run `npm ci` first (it installs exactly what package-lock.json pins).');
    return false;
  }
  return true;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`ci-local: ${error.message}\n\n${USAGE}`);
    return 2;
  }

  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  const gateNames = ['typecheck', 'tests', 'contracts', 'build', 'audit'];
  if (options.only && !gateNames.includes(options.only)) {
    console.error(`ci-local: unknown gate "${options.only}" in --only. Known gates: ${gateNames.join(', ')}`);
    return 2;
  }

  if (!preflight()) return 1;

  const gates = buildGates(options).filter((gate) => !options.only || gate.name === options.only);
  const startedAt = Date.now();

  console.log(`ci-local: ${gates.length} gate(s) on node ${process.version} (${process.platform})`);
  console.log(`ci-local: repository ${ROOT}\n`);

  const results = [];

  for (const [index, gate] of gates.entries()) {
    const label = `[${index + 1}/${gates.length}] ${gate.name}`;
    const plan = gate.skipReason ? skipped(gate.skipReason) : gate.run();

    if (plan.skip) {
      console.log(`${label} — SKIP (${plan.skip})\n`);
      results.push({ gate: gate.name, status: 'SKIP', durationMs: 0, exitCode: null });
      continue;
    }

    console.log(`${label} — ${plan.command} ${plan.args.join(' ')}`);
    const { exitCode, durationMs } = await runGate(plan.command, plan.args);
    const passed = exitCode === 0;
    const status = passed ? 'PASS' : gate.blocking ? 'FAIL' : 'WARN';

    console.log(
      `${label} — ${statusLabel(status)} in ${formatDuration(durationMs)}` +
        (passed ? '' : gate.blocking ? '' : ' (non-blocking)') +
        '\n',
    );
    results.push({ gate: gate.name, status, durationMs, exitCode });
  }

  const totalMs = Date.now() - startedAt;
  const failed = results.filter((result) => result.status === 'FAIL');

  console.log('ci-local summary');
  for (const result of results) {
    const detail = result.status === 'SKIP' ? '' : `  ${formatDuration(result.durationMs)}`;
    const note = result.status === 'WARN' ? '  (non-blocking)' : '';
    console.log(`  ${result.gate.padEnd(10)} ${statusLabel(result.status).padEnd(5)}${detail}${note}`);
  }
  console.log(`  ${'total'.padEnd(10)} ${formatDuration(totalMs)}`);

  mkdirSync(dirname(ARTIFACT_PATH), { recursive: true });
  writeFileSync(ARTIFACT_PATH, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`  artifacts  ${ARTIFACT_PATH}`);

  if (failed.length > 0) {
    console.log(`\nci-local: FAILED — ${failed.map((result) => result.gate).join(', ')}`);
    return 1;
  }

  const warnCount = results.filter((result) => result.status === 'WARN').length;
  const skipCount = results.filter((result) => result.status === 'SKIP').length;
  const notes = [warnCount ? `${warnCount} non-blocking warning(s)` : '', skipCount ? `${skipCount} skipped` : '']
    .filter(Boolean)
    .join(', ');
  console.log(`\nci-local: OK${notes ? ` (${notes})` : ''}`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`ci-local: ${error.stack ?? error.message}`);
    process.exitCode = 1;
  },
);
