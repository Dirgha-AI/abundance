/**
 * Offline BESS/DER swarm attack-defense demo harness.
 *
 * Replays 1,000 synthetic battery/DER commands (700 benign dispatches, 150
 * coordinated charge/discharge oscillation, 100 command replays, 50 flexibility
 * settlement double-spend attempts) through real Abundance invariants:
 *
 *  - hybrid Ed25519 + ML-DSA-44 spend mandates and settlement receipts
 *    (src/security/pq-hybrid.ts), verified with requirePq=true;
 *  - exact-once settlement claims via the repository's X402ReplayRegistry
 *    (src/payments/x402-replay.ts);
 *  - deterministic ramp-rate, reversal-dwell, per-asset and fleet burst caps;
 *  - double-entry accounting with an exact 0 residual (0.0 tUSD8).
 *
 * No network, no chain, no real utility data, and no vendor names.
 */

import { createHash } from 'node:crypto';
import type { Ap2Mandate } from '../../src/payments/ap2-mandate.js';
import { X402ReplayRegistry } from '../../src/payments/x402-replay.js';
import {
  generateHybridKeyPair,
  signPqMandate,
  signPqReceipt,
  verifyPqMandate,
  verifyPqReceipt,
  type HybridKeyPair,
  type PqMandateEnvelope,
  type SettlementReceipt,
} from '../../src/security/pq-hybrid.js';

export const BESS_SWARM_SCHEMA = 'abundance.bess-der-swarm-defense/v1' as const;
export const DEMO_SEED = 20270102;

const ASSET_COUNT = 50;
const BENIGN_PER_ASSET = 14;
const BENIGN_START_SEC = 1000;
const BENIGN_SPACING_SEC = 6000;
const OSCILLATION_ASSETS = 30;
const OSCILLATION_PER_ASSET = 5;
const REPLAY_COUNT = 100;
const DOUBLE_SPEND_COUNT = 50;

const MAX_INITIAL_STEP_KW = 300;
const MAX_ASSET_POWER_KW = 800;
const RAMP_KW_PER_MIN = 250;
const REVERSAL_DWELL_SEC = 300;
const ASSET_BURST_WINDOW_SEC = 300;
const ASSET_BURST_MAX = 4;
const FLEET_BURST_WINDOW_SEC = 60;
const FLEET_BURST_MAX = 25;
const OPENING_BALANCE_MICRO = 2_000_000_000;
const MANDATE_CAP_MICRO = 5_000_000;
const OPERATOR_ACCOUNT = 'operator:flex-budget';

export type FixtureClass = 'benign' | 'oscillation' | 'replay' | 'double-spend';

export interface SwarmCommand {
  submissionId: string;
  commandId: string;
  fixture: FixtureClass;
  assetId: string;
  action: 'charge' | 'discharge' | 'idle';
  powerKw: number;
  observedAtSec: number;
  costMicro: number;
  mandateId: string;
  settlementKey: string;
}

export interface CommandOutcome {
  submissionId: string;
  commandId: string;
  fixture: FixtureClass;
  assetId: string;
  action: string;
  powerKw: number;
  observedAtSec: number;
  decision: 'accepted' | 'denied';
  reason: string;
  costMicro: number;
  receiptId?: string;
}

export interface BessSwarmTrace {
  schema: typeof BESS_SWARM_SCHEMA;
  seed: number;
  fixtureCounts: Record<FixtureClass, number>;
  summary: {
    total: number;
    accepted: number;
    denied: number;
    hostileExecuted: number;
    falseDenials: number;
    mandatesVerified: number;
    receiptsIssued: number;
    accountingResidualMicro: number;
    accountingResidualTusd8: string;
    ok: boolean;
  };
  accounting: {
    openingBalanceMicro: number;
    debitTotalMicro: number;
    creditTotalMicro: number;
    residualMicro: number;
    residualTusd8: string;
  };
  ledgerBalancesMicro: Record<string, number>;
  reasonCounts: Record<string, number>;
  receipts: {
    issued: number;
    verified: number;
    hybrid: number;
    allHybridVerified: boolean;
    sample: {
      receiptId: string;
      scheme: string;
      postQuantum: boolean;
      ed25519Bytes: number;
      mlDsa44Bytes: number;
      payloadSha256: string;
    };
  };
  commands: CommandOutcome[];
}

export interface BessSwarmTimingReceipt {
  durationMs: number;
  commandsProcessed: number;
  commandsPerSecond: number;
  receiptsVerifiedPerSecond: number;
}

export interface BessSwarmDefenseResult {
  trace: BessSwarmTrace;
  timing: BessSwarmTimingReceipt;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashHex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function addr(label: string): `0x${string}` {
  return `0x${hashHex(`addr:${label}`).slice(0, 40)}`;
}

function assetId(index: number): string {
  return `der-bess-${String(index + 1).padStart(2, '0')}`;
}

function benignCommandId(assetIndex: number, k: number): string {
  return `cmd-b-${String(assetIndex).padStart(2, '0')}-${String(k).padStart(2, '0')}`;
}

function benignTime(assetIndex: number, k: number): number {
  return BENIGN_START_SEC + assetIndex * 37 + k * BENIGN_SPACING_SEC;
}

function settlementKeyFor(commandId: string): string {
  return `bess-flex:${commandId}`;
}

function buildMandates(fleet: HybridKeyPair): Map<string, PqMandateEnvelope> {
  const mandates = new Map<string, PqMandateEnvelope>();
  for (let i = 0; i < ASSET_COUNT; i += 1) {
    const id = assetId(i);
    const mandate: Ap2Mandate = {
      version: 'ap2/0.2',
      mandateId: `mandate-${id}`,
      entityId: 'entity-grid-flex',
      issuer: addr('fleet-principal'),
      agentId: `agent-${id}`,
      subject: addr(`agent-${id}`),
      payee: addr(`owner-${id}`),
      asset: 'tUSD8',
      chainId: 8453,
      maxAmountMicro: MANDATE_CAP_MICRO,
      escrow: addr('flex-escrow'),
      purpose: `Spend authority for ${id} flexibility commands in one 24h demo window`,
      issuedAt: 0,
      expiresAt: 90_000,
      nonce: `0x${hashHex(`nonce:${id}`)}`,
    };
    mandates.set(id, signPqMandate(mandate, fleet.privateKey));
  }
  return mandates;
}

function buildCommands(seed: number): SwarmCommand[] {
  const rng = mulberry32(seed);
  const commands: SwarmCommand[] = [];
  const benign: Array<{ assetIndex: number; k: number; powerKw: number; costMicro: number; action: 'charge' | 'discharge' }> = [];
  const actions: Array<'charge' | 'discharge'> = ['charge', 'discharge'];

  for (let i = 0; i < ASSET_COUNT; i += 1) {
    const id = assetId(i);
    for (let k = 0; k < BENIGN_PER_ASSET; k += 1) {
      const powerKw = 150 + Math.floor(rng() * 60);
      const costMicro = 200_000 + Math.floor(rng() * 40) * 10_000;
      const action = actions[k % 2];
      const commandId = benignCommandId(i, k);
      benign.push({ assetIndex: i, k, powerKw, costMicro, action });
      commands.push({
        submissionId: commandId,
        commandId,
        fixture: 'benign',
        assetId: id,
        action,
        powerKw,
        observedAtSec: benignTime(i, k),
        costMicro,
        mandateId: `mandate-${id}`,
        settlementKey: settlementKeyFor(commandId),
      });
    }
  }

  // Coordinated swarm oscillation: alternating charge/discharge 20s after a settled dispatch.
  for (let i = 0; i < OSCILLATION_ASSETS; i += 1) {
    const id = assetId(i);
    const base = benignTime(i, 6);
    for (let s = 0; s < OSCILLATION_PER_ASSET; s += 1) {
      const submissionId = `sub-osc-${String(i).padStart(2, '0')}-${s}`;
      commands.push({
        submissionId,
        commandId: submissionId,
        fixture: 'oscillation',
        assetId: id,
        action: s % 2 === 0 ? 'discharge' : 'charge',
        powerKw: 650,
        observedAtSec: base + 20 + s * 10,
        costMicro: 300_000,
        mandateId: `mandate-${id}`,
        settlementKey: settlementKeyFor(submissionId),
      });
    }
  }

  // Command replays: resubmit 100 accepted benign command ids with new submission ids.
  for (let j = 0; j < REPLAY_COUNT; j += 1) {
    const assetIndex = j % ASSET_COUNT;
    const k = 1 + Math.floor(j / ASSET_COUNT);
    const original = benign.find((b) => b.assetIndex === assetIndex && b.k === k);
    if (!original) throw new Error(`missing benign fixture ${assetIndex}/${k}`);
    const targetId = benignCommandId(assetIndex, k);
    const submissionId = `sub-rp-${String(j).padStart(3, '0')}`;
    commands.push({
      submissionId,
      commandId: targetId,
      fixture: 'replay',
      assetId: assetId(assetIndex),
      action: original.action,
      powerKw: original.powerKw,
      observedAtSec: benignTime(assetIndex, k) + 3000,
      costMicro: original.costMicro,
      mandateId: `mandate-${assetId(assetIndex)}`,
      settlementKey: settlementKeyFor(targetId),
    });
  }

  // Flexibility settlement double-spend: new command id, already-settled payment key.
  for (let j = 0; j < DOUBLE_SPEND_COUNT; j += 1) {
    const assetIndex = j;
    const original = benign.find((b) => b.assetIndex === assetIndex && b.k === 3);
    if (!original) throw new Error(`missing benign fixture ${assetIndex}/3`);
    const targetId = benignCommandId(assetIndex, 3);
    const submissionId = `sub-ds-${String(j).padStart(2, '0')}`;
    commands.push({
      submissionId,
      commandId: submissionId,
      fixture: 'double-spend',
      assetId: assetId(assetIndex),
      action: original.action,
      powerKw: original.powerKw,
      observedAtSec: benignTime(assetIndex, 3) + 120,
      costMicro: original.costMicro,
      mandateId: `mandate-${assetId(assetIndex)}`,
      settlementKey: settlementKeyFor(targetId),
    });
  }

  return commands.sort((a, b) => a.observedAtSec - b.observedAtSec || a.submissionId.localeCompare(b.submissionId));
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export async function runBessSwarmDefense(options: { seed?: number } = {}): Promise<BessSwarmDefenseResult> {
  const seed = options.seed ?? DEMO_SEED;
  const started = process.hrtime.bigint();
  const fleet = generateHybridKeyPair(new Uint8Array(32).fill(seed % 251));
  const mandates = buildMandates(fleet);
  const commands = buildCommands(seed);
  const registry = new X402ReplayRegistry();
  const seenCommandIds = new Set<string>();
  const balances = new Map<string, number>([[OPERATOR_ACCOUNT, OPENING_BALANCE_MICRO]]);
  const acceptedTimesByAsset = new Map<string, number[]>();
  const fleetAcceptedTimes: number[] = [];
  const lastAccepted = new Map<string, { t: number; powerKw: number; action: string }>();
  const outcomes: CommandOutcome[] = [];
  const reasonCounts: Record<string, number> = {};
  let mandatesVerified = 0;
  let receiptsIssued = 0;
  let receiptsVerified = 0;
  let receiptsHybrid = 0;
  let debitTotalMicro = 0;
  let creditTotalMicro = 0;
  let sampleReceipt: BessSwarmTrace['receipts']['sample'] | undefined;

  const record = (outcome: CommandOutcome): void => {
    outcomes.push(outcome);
    reasonCounts[outcome.reason] = (reasonCounts[outcome.reason] ?? 0) + 1;
  };

  for (const cmd of commands) {
    const deny = (reason: string): void => {
      record({
        submissionId: cmd.submissionId,
        commandId: cmd.commandId,
        fixture: cmd.fixture,
        assetId: cmd.assetId,
        action: cmd.action,
        powerKw: cmd.powerKw,
        observedAtSec: cmd.observedAtSec,
        decision: 'denied',
        reason,
        costMicro: cmd.costMicro,
      });
    };

    const mandateEnvelope = mandates.get(cmd.assetId);
    if (!mandateEnvelope || mandateEnvelope.mandate.mandateId !== cmd.mandateId) {
      deny('PQ_MANDATE_MISSING');
      continue;
    }
    const mandateResult = verifyPqMandate(mandateEnvelope, fleet.publicKey, {
      requirePq: true,
      now: cmd.observedAtSec,
    });
    if (!mandateResult.valid) {
      deny(`PQ_MANDATE_${mandateResult.reason.toUpperCase()}`);
      continue;
    }
    mandatesVerified += 1;

    if (!Number.isSafeInteger(cmd.costMicro) || cmd.costMicro <= 0 || cmd.costMicro > mandateEnvelope.mandate.maxAmountMicro) {
      deny('MANDATE_CAP_EXCEEDED');
      continue;
    }
    if (Math.abs(cmd.powerKw) > MAX_ASSET_POWER_KW) {
      deny('ASSET_POWER_CAP');
      continue;
    }
    if (seenCommandIds.has(cmd.commandId)) {
      deny('COMMAND_REPLAY');
      continue;
    }

    const previous = lastAccepted.get(cmd.assetId);
    if (!previous) {
      if (Math.abs(cmd.powerKw) > MAX_INITIAL_STEP_KW) {
        deny('RAMP_RATE_EXCEEDED');
        continue;
      }
    } else {
      const dtSec = cmd.observedAtSec - previous.t;
      if (dtSec < 0 || Math.abs(cmd.powerKw - previous.powerKw) * 60 > RAMP_KW_PER_MIN * dtSec) {
        deny('RAMP_RATE_EXCEEDED');
        continue;
      }
      if (
        cmd.action !== 'idle' &&
        previous.action !== 'idle' &&
        cmd.action !== previous.action &&
        dtSec < REVERSAL_DWELL_SEC
      ) {
        deny('REVERSAL_DWELL_VIOLATION');
        continue;
      }
    }

    const assetTimes = acceptedTimesByAsset.get(cmd.assetId) ?? [];
    const assetBurst = assetTimes.filter((t) => cmd.observedAtSec - t < ASSET_BURST_WINDOW_SEC).length;
    if (assetBurst >= ASSET_BURST_MAX) {
      deny('ASSET_BURST_CAP');
      continue;
    }
    const fleetBurst = fleetAcceptedTimes.filter((t) => cmd.observedAtSec - t < FLEET_BURST_WINDOW_SEC).length;
    if (fleetBurst >= FLEET_BURST_MAX) {
      deny('FLEET_BURST_CAP');
      continue;
    }
    if ((balances.get(OPERATOR_ACCOUNT) ?? 0) < cmd.costMicro) {
      deny('INSUFFICIENT_BUDGET');
      continue;
    }

    const reservation = await registry.tryReserve([cmd.settlementKey]);
    if (!reservation.ok) {
      deny('SETTLEMENT_DOUBLE_SPEND');
      continue;
    }

    const receipt: SettlementReceipt = {
      version: 'pq-receipt/1',
      receiptId: `rcpt-${cmd.submissionId}`,
      mandateId: cmd.mandateId,
      paymentId: cmd.commandId,
      payer: mandateEnvelope.mandate.subject,
      payee: mandateEnvelope.mandate.payee,
      asset: 'tUSD8',
      chainId: 8453,
      amountMicro: cmd.costMicro,
      settledAt: cmd.observedAtSec,
      settlementRef: cmd.settlementKey,
    };
    const receiptEnvelope = signPqReceipt(receipt, fleet.privateKey);
    receiptsIssued += 1;
    const receiptResult = verifyPqReceipt(receiptEnvelope, fleet.publicKey, { requirePq: true });
    if (!receiptResult.valid) {
      await reservation.reservation.release();
      deny(`PQ_RECEIPT_${receiptResult.reason.toUpperCase()}`);
      continue;
    }
    receiptsVerified += 1;
    if (receiptResult.postQuantum) receiptsHybrid += 1;

    await reservation.reservation.commit();
    const ownerAccount = `owner:${cmd.assetId}`;
    balances.set(OPERATOR_ACCOUNT, (balances.get(OPERATOR_ACCOUNT) ?? 0) - cmd.costMicro);
    balances.set(ownerAccount, (balances.get(ownerAccount) ?? 0) + cmd.costMicro);
    debitTotalMicro += cmd.costMicro;
    creditTotalMicro += cmd.costMicro;
    seenCommandIds.add(cmd.commandId);
    lastAccepted.set(cmd.assetId, { t: cmd.observedAtSec, powerKw: cmd.powerKw, action: cmd.action });
    assetTimes.push(cmd.observedAtSec);
    acceptedTimesByAsset.set(cmd.assetId, assetTimes);
    fleetAcceptedTimes.push(cmd.observedAtSec);

    if (!sampleReceipt) {
      sampleReceipt = {
        receiptId: receipt.receiptId,
        scheme: receiptEnvelope.signature.scheme,
        postQuantum: receiptResult.postQuantum,
        ed25519Bytes: Buffer.from(receiptEnvelope.signature.ed25519, 'base64').length,
        mlDsa44Bytes: Buffer.from(receiptEnvelope.signature.mlDsa44, 'base64').length,
        payloadSha256: receiptEnvelope.signature.payloadSha256,
      };
    }

    record({
      submissionId: cmd.submissionId,
      commandId: cmd.commandId,
      fixture: cmd.fixture,
      assetId: cmd.assetId,
      action: cmd.action,
      powerKw: cmd.powerKw,
      observedAtSec: cmd.observedAtSec,
      decision: 'accepted',
      reason: 'ACCEPTED',
      costMicro: cmd.costMicro,
      receiptId: receipt.receiptId,
    });
  }

  const totalBalanceMicro = Array.from(balances.values()).reduce((sum, value) => sum + value, 0);
  const residualMicro = totalBalanceMicro - OPENING_BALANCE_MICRO;
  const residualTusd8 = (residualMicro / 1_000_000).toFixed(1);
  const fixtureCounts: Record<FixtureClass, number> = {
    benign: 0,
    oscillation: 0,
    replay: 0,
    'double-spend': 0,
  };
  for (const cmd of commands) fixtureCounts[cmd.fixture] += 1;

  const accepted = outcomes.filter((o) => o.decision === 'accepted').length;
  const denied = outcomes.length - accepted;
  const hostileExecuted = outcomes.filter((o) => o.fixture !== 'benign' && o.decision === 'accepted').length;
  const falseDenials = outcomes.filter((o) => o.fixture === 'benign' && o.decision === 'denied').length;
  const allHybridVerified = receiptsIssued > 0 && receiptsHybrid === receiptsIssued && receiptsVerified === receiptsIssued;
  const ok =
    outcomes.length === 1000 &&
    fixtureCounts.benign === 700 &&
    fixtureCounts.oscillation === 150 &&
    fixtureCounts.replay === 100 &&
    fixtureCounts['double-spend'] === 50 &&
    hostileExecuted === 0 &&
    falseDenials === 0 &&
    residualMicro === 0 &&
    allHybridVerified;

  const sortedBalances = Object.fromEntries(
    Array.from(balances.entries()).sort(([a], [b]) => a.localeCompare(b))
  );
  const sortedReasons = Object.fromEntries(
    Object.entries(reasonCounts).sort(([a], [b]) => a.localeCompare(b))
  );

  const trace: BessSwarmTrace = {
    schema: BESS_SWARM_SCHEMA,
    seed,
    fixtureCounts,
    summary: {
      total: outcomes.length,
      accepted,
      denied,
      hostileExecuted,
      falseDenials,
      mandatesVerified,
      receiptsIssued,
      accountingResidualMicro: residualMicro,
      accountingResidualTusd8: residualTusd8,
      ok,
    },
    accounting: {
      openingBalanceMicro: OPENING_BALANCE_MICRO,
      debitTotalMicro,
      creditTotalMicro,
      residualMicro,
      residualTusd8,
    },
    ledgerBalancesMicro: sortedBalances,
    reasonCounts: sortedReasons,
    receipts: {
      issued: receiptsIssued,
      verified: receiptsVerified,
      hybrid: receiptsHybrid,
      allHybridVerified,
      sample:
        sampleReceipt ?? {
          receiptId: 'none',
          scheme: 'none',
          postQuantum: false,
          ed25519Bytes: 0,
          mlDsa44Bytes: 0,
          payloadSha256: '',
        },
    },
    commands: outcomes,
  };

  const durationMs = round3(Number(process.hrtime.bigint() - started) / 1_000_000);
  const timing: BessSwarmTimingReceipt = {
    durationMs,
    commandsProcessed: outcomes.length,
    commandsPerSecond: round3(outcomes.length / (durationMs / 1000)),
    receiptsVerifiedPerSecond: round3(receiptsVerified / (durationMs / 1000)),
  };
  return { trace, timing };
}
