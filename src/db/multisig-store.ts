import { Pool } from 'pg';
import { getPool } from './pool.js';
import type { MultisigPolicy, MultisigProposal } from '../custody/two-of-three.js';

/**
 * A4.1f — custody state shared by every daemon.
 *
 * Policies, proposals and approval nonces were process memory, so a proposal
 * raised on one daemon could not be signed or executed on another, and two
 * daemons could hand out the same Approval.nonce. The tables mirror the integer
 * micro-unit store pattern used by the rest of `src/db`: PostgreSQL when
 * `DATABASE_URL` is set, a process-local Map otherwise.
 */

const DDL = `
CREATE TABLE IF NOT EXISTS multisig_policies (
  id                TEXT PRIMARY KEY,
  entity_id         TEXT NOT NULL,
  signers           JSONB NOT NULL,
  threshold         INTEGER NOT NULL,
  total             INTEGER NOT NULL,
  protected_actions JSONB NOT NULL,
  created_at        BIGINT NOT NULL,
  active            BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE INDEX IF NOT EXISTS multisig_policies_entity_idx
  ON multisig_policies (entity_id, created_at DESC);

CREATE TABLE IF NOT EXISTS multisig_proposals (
  id                TEXT PRIMARY KEY,
  policy_id         TEXT NOT NULL REFERENCES multisig_policies (id),
  entity_id         TEXT NOT NULL,
  action            TEXT NOT NULL,
  payload           JSONB NOT NULL,
  proposed_by       TEXT NOT NULL,
  proposed_at       BIGINT NOT NULL,
  expires_at        BIGINT NOT NULL,
  approval_domain   JSONB NOT NULL,
  approval          JSONB NOT NULL,
  nonce             BIGINT NOT NULL,
  mpc_operation_id  TEXT NOT NULL,
  signatures        JSONB NOT NULL DEFAULT '{}'::jsonb,
  status            TEXT NOT NULL,
  execution_result  JSONB,
  UNIQUE (entity_id, nonce)
);
CREATE INDEX IF NOT EXISTS multisig_proposals_pending_idx
  ON multisig_proposals (entity_id, status);

CREATE TABLE IF NOT EXISTS multisig_approval_nonces (
  entity_id TEXT PRIMARY KEY,
  next      BIGINT NOT NULL
);
`;

export interface StoredSignature {
  signerId: string;
  signature: string;
  signedAt: number;
}

interface PolicyRow {
  id: string;
  entity_id: string;
  signers: MultisigPolicy['signers'];
  threshold: string;
  total: string;
  protected_actions: string[];
  created_at: string;
  active: boolean;
}

interface ProposalRow {
  id: string;
  policy_id: string;
  entity_id: string;
  action: MultisigProposal['action'];
  payload: Record<string, unknown>;
  proposed_by: string;
  proposed_at: string;
  expires_at: string;
  approval_domain: MultisigProposal['approvalDomain'];
  approval: MultisigProposal['approval'];
  nonce: string;
  mpc_operation_id: string;
  signatures: Record<string, StoredSignature>;
  status: MultisigProposal['status'];
  execution_result: MultisigProposal['executionResult'] | null;
}

function toPolicy(row: PolicyRow): MultisigPolicy {
  return {
    id: row.id,
    entityId: row.entity_id,
    signers: row.signers,
    threshold: Number(row.threshold),
    total: Number(row.total),
    protectedActions: row.protected_actions,
    createdAt: Number(row.created_at),
    active: row.active,
  };
}

function toProposal(row: ProposalRow): MultisigProposal {
  const signatures = new Map<string, StoredSignature>();
  for (const [signerId, record] of Object.entries(row.signatures ?? {})) {
    signatures.set(signerId, record);
  }
  const proposal: MultisigProposal = {
    id: row.id,
    policyId: row.policy_id,
    entityId: row.entity_id,
    action: row.action,
    payload: row.payload,
    proposedBy: row.proposed_by,
    proposedAt: Number(row.proposed_at),
    expiresAt: Number(row.expires_at),
    approvalDomain: row.approval_domain,
    approval: row.approval,
    mpcOperationId: row.mpc_operation_id,
    signatures,
    status: row.status,
  };
  if (row.execution_result) proposal.executionResult = row.execution_result;
  return proposal;
}

export class MultisigStore {
  private readonly pool: Pool | null;
  private readonly policies = new Map<string, MultisigPolicy>();
  private readonly proposals = new Map<string, MultisigProposal>();
  private readonly nonces = new Map<string, number>();
  private ready?: Promise<void>;

  constructor(url?: string) {
    const resolved = url ?? process.env.DATABASE_URL ?? process.env.NEON_DATABASE_URL;
    this.pool = resolved ? getPool(resolved) : null;
  }

  get durable(): boolean {
    return this.pool !== null;
  }

  private ensure(): Promise<void> {
    if (!this.pool) return Promise.resolve();
    this.ready ??= this.pool.query(DDL).then(() => undefined).catch((err) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  /** Persist a policy. The newest policy for an entity becomes the active one. */
  async savePolicy(policy: MultisigPolicy): Promise<void> {
    if (!this.pool) {
      for (const existing of this.policies.values()) {
        if (existing.entityId === policy.entityId && existing.id !== policy.id) {
          existing.active = false;
        }
      }
      this.policies.set(policy.id, { ...policy });
      return;
    }
    await this.ensure();
    await this.pool.query(
      'UPDATE multisig_policies SET active = FALSE WHERE entity_id = $1 AND id <> $2',
      [policy.entityId, policy.id]
    );
    await this.pool.query(
      `INSERT INTO multisig_policies
         (id, entity_id, signers, threshold, total, protected_actions, created_at, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (id) DO UPDATE SET active = EXCLUDED.active`,
      [
        policy.id,
        policy.entityId,
        JSON.stringify(policy.signers),
        policy.threshold,
        policy.total,
        JSON.stringify(policy.protectedActions),
        policy.createdAt,
        policy.active,
      ]
    );
  }

  async getPolicy(policyId: string): Promise<MultisigPolicy | null> {
    if (!this.pool) {
      const policy = this.policies.get(policyId);
      return policy ? { ...policy } : null;
    }
    await this.ensure();
    const result = await this.pool.query<PolicyRow>(
      'SELECT * FROM multisig_policies WHERE id = $1',
      [policyId]
    );
    return result.rows[0] ? toPolicy(result.rows[0]) : null;
  }

  async getPolicyByEntity(entityId: string): Promise<MultisigPolicy | null> {
    if (!this.pool) {
      let newest: MultisigPolicy | null = null;
      for (const policy of this.policies.values()) {
        if (policy.entityId !== entityId || !policy.active) continue;
        if (!newest || policy.createdAt >= newest.createdAt) newest = policy;
      }
      return newest ? { ...newest } : null;
    }
    await this.ensure();
    const result = await this.pool.query<PolicyRow>(
      `SELECT * FROM multisig_policies
        WHERE entity_id = $1 AND active = TRUE
        ORDER BY created_at DESC LIMIT 1`,
      [entityId]
    );
    return result.rows[0] ? toPolicy(result.rows[0]) : null;
  }

  /**
   * Allocate the next Approval.nonce for an entity. One atomic statement, so
   * two daemons concurrently proposing receive different nonces.
   */
  async allocateNonce(entityId: string): Promise<number> {
    if (!this.pool) {
      const next = this.nonces.get(entityId) ?? 0;
      this.nonces.set(entityId, next + 1);
      return next;
    }
    await this.ensure();
    const result = await this.pool.query<{ allocated: string }>(
      `INSERT INTO multisig_approval_nonces (entity_id, next) VALUES ($1, 1)
       ON CONFLICT (entity_id) DO UPDATE SET next = multisig_approval_nonces.next + 1
       RETURNING next - 1 AS allocated`,
      [entityId]
    );
    return Number(result.rows[0].allocated);
  }

  async saveProposal(proposal: MultisigProposal): Promise<void> {
    if (!this.pool) {
      this.proposals.set(proposal.id, proposal);
      return;
    }
    await this.ensure();
    await this.pool.query(
      `INSERT INTO multisig_proposals
         (id, policy_id, entity_id, action, payload, proposed_by, proposed_at, expires_at,
          approval_domain, approval, nonce, mpc_operation_id, signatures, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (id) DO NOTHING`,
      [
        proposal.id,
        proposal.policyId,
        proposal.entityId,
        proposal.action,
        JSON.stringify(proposal.payload),
        proposal.proposedBy,
        proposal.proposedAt,
        proposal.expiresAt,
        JSON.stringify(proposal.approvalDomain),
        JSON.stringify(proposal.approval),
        proposal.approval.nonce,
        proposal.mpcOperationId,
        JSON.stringify(Object.fromEntries(proposal.signatures)),
        proposal.status,
      ]
    );
  }

  async getProposal(proposalId: string): Promise<MultisigProposal | null> {
    if (!this.pool) return this.proposals.get(proposalId) ?? null;
    await this.ensure();
    const result = await this.pool.query<ProposalRow>(
      'SELECT * FROM multisig_proposals WHERE id = $1',
      [proposalId]
    );
    return result.rows[0] ? toProposal(result.rows[0]) : null;
  }

  /**
   * Record one signer's approval. The UPDATE only matches while that signer has
   * no signature yet, so a replay from a second daemon is refused rather than
   * counted twice.
   */
  async addSignature(
    proposalId: string,
    record: StoredSignature,
    threshold: number
  ): Promise<{ accepted: boolean; signatureCount: number; thresholdReached: boolean }> {
    if (!this.pool) {
      const proposal = this.proposals.get(proposalId);
      if (!proposal) return { accepted: false, signatureCount: 0, thresholdReached: false };
      if (proposal.signatures.has(record.signerId)) {
        return {
          accepted: false,
          signatureCount: proposal.signatures.size,
          thresholdReached: proposal.signatures.size >= threshold,
        };
      }
      proposal.signatures.set(record.signerId, record);
      const signatureCount = proposal.signatures.size;
      const thresholdReached = signatureCount >= threshold;
      if (thresholdReached) proposal.status = 'approved';
      return { accepted: true, signatureCount, thresholdReached };
    }
    await this.ensure();
    const updated = await this.pool.query<{ signatures: Record<string, StoredSignature> }>(
      `UPDATE multisig_proposals
          SET signatures = signatures || jsonb_build_object($2::text, $3::jsonb)
        WHERE id = $1 AND NOT (signatures ? $2)
        RETURNING signatures`,
      [proposalId, record.signerId, JSON.stringify(record)]
    );
    const row = updated.rows[0];
    if (!row) {
      const existing = await this.getProposal(proposalId);
      return {
        accepted: false,
        signatureCount: existing?.signatures.size ?? 0,
        thresholdReached: (existing?.signatures.size ?? 0) >= threshold,
      };
    }
    const signatureCount = Object.keys(row.signatures ?? {}).length;
    const thresholdReached = signatureCount >= threshold;
    if (thresholdReached) {
      await this.pool.query(
        `UPDATE multisig_proposals SET status = 'approved' WHERE id = $1 AND status = 'pending'`,
        [proposalId]
      );
    }
    return { accepted: true, signatureCount, thresholdReached };
  }

  async setStatus(
    proposalId: string,
    status: MultisigProposal['status'],
    executionResult?: MultisigProposal['executionResult']
  ): Promise<void> {
    if (!this.pool) {
      const proposal = this.proposals.get(proposalId);
      if (!proposal) return;
      proposal.status = status;
      if (executionResult) proposal.executionResult = executionResult;
      return;
    }
    await this.ensure();
    await this.pool.query(
      `UPDATE multisig_proposals
          SET status = $2, execution_result = COALESCE($3::jsonb, execution_result)
        WHERE id = $1`,
      [proposalId, status, executionResult ? JSON.stringify(executionResult) : null]
    );
  }

  async listPending(entityId: string): Promise<MultisigProposal[]> {
    if (!this.pool) {
      return [...this.proposals.values()].filter(
        (p) => p.entityId === entityId && p.status === 'pending'
      );
    }
    await this.ensure();
    const result = await this.pool.query<ProposalRow>(
      `SELECT * FROM multisig_proposals WHERE entity_id = $1 AND status = 'pending'`,
      [entityId]
    );
    return result.rows.map(toProposal);
  }

  /** Mark expired proposals. Returns how many changed status. */
  async expireOld(now: number): Promise<number> {
    if (!this.pool) {
      let count = 0;
      for (const proposal of this.proposals.values()) {
        if (proposal.status === 'pending' && now > proposal.expiresAt) {
          proposal.status = 'expired';
          count += 1;
        }
      }
      return count;
    }
    await this.ensure();
    const result = await this.pool.query(
      `UPDATE multisig_proposals SET status = 'expired'
        WHERE status = 'pending' AND expires_at < $1`,
      [now]
    );
    return result.rowCount ?? 0;
  }
}
