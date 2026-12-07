/**
 * Abundance Protocol 2.0 — HTTP Route Integration Tests
 *
 * Tests the full middleware → engine → contract path:
 *   - Auth middleware (401 without token, 200 with valid bearer)
 *   - Entity scoping (entity-scoped credential cannot access other entities)
 *   - RBAC (insufficient permissions → 403)
 *   - Custody policy / sign / execute (2-of-3 multisig)
 *   - Session key create / list / revoke
 *   - API key auth + scope validation
 *   - x402 settlement auth + entity binding
 *
 * Run with: npx vitest run tests/routes/
 */

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { AbundanceBankEngine } from '../../src/bank/engine.js';
import { BankAuthService } from '../../src/bank/auth.js';
import { ComplianceService } from '../../src/compliance/service.js';
import { createBankRouter } from '../../src/routes/bank.js';
import { parseMppChallenge } from '../../src/payments/mpp.js';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { privateKeyToAccount, signTypedData, type Hex, type TypedData } from 'viem/accounts';

const sponsorPrivateKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const thirdPartyPrivateKey = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;

const CUSTODY_APPROVAL_TYPES = {
  Approval: [
    { name: 'chainId', type: 'uint256' },
    { name: 'escrow', type: 'address' },
    { name: 'entityId', type: 'string' },
    { name: 'action', type: 'string' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

type CustodyTypedData = {
  domain: { name: string; version: string; chainId: number; verifyingContract: Hex };
  message: {
    chainId: number;
    escrow: Hex;
    entityId: string;
    action: string;
    nonce: number;
    deadline: number;
  };
};

function signCustodyApproval(privateKey: Hex, typedData: CustodyTypedData): Promise<string> {
  return signTypedData({
    privateKey,
    domain: typedData.domain,
    types: CUSTODY_APPROVAL_TYPES as unknown as TypedData,
    primaryType: 'Approval',
    message: typedData.message,
  } as any) as Promise<string>;
}

describe('Bank Routes — Integration (middleware → engine → contract)', () => {
  let bank: AbundanceBankEngine;
  let auth: BankAuthService;
  let comp: ComplianceService;
  let app: ReturnType<typeof createBankRouter>;
  let adminToken: string;
  let csrfToken: string;

  // /api/auth/setup allows 5 requests a minute per client IP and then blocks that
  // IP for 30 minutes; with DATABASE_URL set those counters are durable. A fixed
  // IP would block this file's sixth test and every run after it, so each test
  // uses its own address and the rows are removed when the file finishes.
  const runId = randomUUID();

  afterAll(async () => {
    const url = process.env.DATABASE_URL ?? process.env.NEON_DATABASE_URL;
    if (!url) return;
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: url });
    try {
      await pool.query('DELETE FROM rate_limit_windows WHERE identifier LIKE $1', [
        `auth_setup:test-${runId}%`,
      ]);
    } finally {
      await pool.end();
    }
  });

  beforeEach(async () => {
    bank = AbundanceBankEngine.withDemoState();
    auth = new BankAuthService('test-integration-secret');
    comp = new ComplianceService((null as unknown) as import('../../src/db/ledger.js').LedgerService);
    app = createBankRouter(bank, auth, undefined, comp);

    // Claim first-run admin and get a bearer token + CSRF token
    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': `test-${runId}-${randomUUID()}`,
      },
      body: JSON.stringify({
        email: 'admin@helios.aic',
        password: 'strong-integration-password',
        displayName: 'Integration Admin',
      }),
    });
    expect(setupRes.status).toBe(201);
    const setupBody = (await setupRes.json()) as { token: string };
    adminToken = setupBody.token;
    csrfToken = setupRes.headers.get('X-CSRF-Token') ?? '';
  });

  function bearerHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${adminToken}`,
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      ...extra,
    };
  }

  describe('Authentication middleware', () => {
    it('rejects unauthenticated access to /api/bank/state with 401', async () => {
      const res = await app.request('/api/bank/state');
      expect(res.status).toBe(401);
    });

    it('allows authenticated access to /api/bank/state with 200', async () => {
      const res = await app.request('/api/bank/state', {
        headers: bearerHeaders(),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.entities).toBeDefined();
    });

    it('rejects revoked token after logout', async () => {
      await app.request('/api/auth/logout', {
        method: 'POST',
        headers: bearerHeaders(),
      });
      const res = await app.request('/api/bank/state', {
        headers: bearerHeaders(),
      });
      expect(res.status).toBe(401);
    });
  });

  describe('Entity scoping', () => {
    it('rejects API key scoped to one entity accessing another entity', async () => {
      const apiKeyRes = await comp.createAPIKey({
        name: 'ent-1-key',
        entityId: 'ent-helios-aic',
        scopes: ['treasury:read'],
      });

      const res = await app.request('/api/bank/state?entityId=ent-other', {
        headers: { 'x-api-key': apiKeyRes.plaintextKey },
      });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain('not authorized for this entity');
    });

    it('allows API key scoped to one entity to access its own entity state', async () => {
      const apiKeyRes = await comp.createAPIKey({
        name: 'ent-1-key',
        entityId: 'ent-helios-aic',
        scopes: ['treasury:read'],
      });

      const res = await app.request('/api/bank/state?entityId=ent-helios-aic', {
        headers: { 'x-api-key': apiKeyRes.plaintextKey },
      });
      expect(res.status).toBe(200);
    });
  });

  describe('RBAC — role permissions', () => {
    it('denies viewer-scoped API key access to escrow creation (requires escrow:create)', async () => {
      const apiKeyRes = await comp.createAPIKey({
        name: 'viewer-key',
        entityId: 'ent-helios-aic',
        scopes: ['treasury:read'],
      });

      const res = await app.request('/api/bank/escrows', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKeyRes.plaintextKey,
        },
        body: JSON.stringify({
          entityId: 'ent-helios-aic',
          payerAgentId: 'agt-helios-cfo',
          workerName: 'Test Worker',
          workerAddress: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
          description: 'Test escrow',
          amountTusd8: 100,
        }),
      });
      expect(res.status).toBe(403);
    });

    it('allows API key with escrow:create scope to create an escrow', async () => {
      const apiKeyRes = await comp.createAPIKey({
        name: 'escrow-key',
        entityId: 'ent-helios-aic',
        scopes: ['escrow:create', 'treasury:read'],
      });

      const res = await app.request('/api/bank/escrows', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKeyRes.plaintextKey,
        },
        body: JSON.stringify({
          entityId: 'ent-helios-aic',
          payerAgentId: 'agt-helios-cfo',
          workerName: 'Test Worker',
          workerAddress: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
          description: 'Integration test escrow',
          amountTusd8: 100,
        }),
      });
      expect(res.status).toBe(201);
    });
  });

  describe('Custody — 2-of-3 multisig', () => {
    const sponsorAccount = privateKeyToAccount(sponsorPrivateKey);
    const thirdPartyAccount = privateKeyToAccount(thirdPartyPrivateKey);
    const sponsorWallet = sponsorAccount.address;
    const thirdPartyWallet = thirdPartyAccount.address;
    const backupWallet = '0x3333333333333333333333333333333333333333';

    async function createPolicy() {
      return app.request('/api/bank/custody/policy', {
        method: 'POST',
        headers: bearerHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          entityId: 'ent-helios-aic',
          signers: [
            { id: 's1', name: 'Sponsor', role: 'sponsoring_member', walletAddress: sponsorWallet as unknown as `0x${string}`, publicKey: '' },
            { id: 's2', name: 'Third Party', role: 'trusted_third_party', walletAddress: thirdPartyWallet as unknown as `0x${string}`, publicKey: '' },
            { id: 's3', name: 'Backup', role: 'backup_guardian', walletAddress: backupWallet as unknown as `0x${string}`, publicKey: '' },
          ],
        }),
      });
    }

    it('creates a 2-of-3 custody policy', async () => {
      const res = await createPolicy();
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.policy.threshold).toBe(2);
      expect(body.policy.total).toBe(3);
    });

    it('signs a kill-switch custody proposal and refuses execution with no Safe adapter configured', async () => {
      await createPolicy();

      const proposeRes = await app.request('/api/bank/custody/propose/kill-switch', {
        method: 'POST',
        headers: bearerHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          entityId: 'ent-helios-aic',
          killSwitchActive: true,
          proposedBy: sponsorWallet,
        }),
      });
      expect(proposeRes.status).toBe(201);
      const proposeBody = (await proposeRes.json()) as { proposalId: string; typedData: CustodyTypedData };

      // Sign as sponsor
      const sponsorSig = await signCustodyApproval(sponsorPrivateKey, proposeBody.typedData);
      const sign1Res = await app.request('/api/bank/custody/sign', {
        method: 'POST',
        headers: bearerHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          proposalId: proposeBody.proposalId,
          signerId: 's1',
          signerWalletAddress: sponsorWallet,
          signature: sponsorSig,
        }),
      });
      expect(sign1Res.status).toBe(200);

      // Sign as third party
      const thirdPartySig = await signCustodyApproval(thirdPartyPrivateKey, proposeBody.typedData);
      const sign2Res = await app.request('/api/bank/custody/sign', {
        method: 'POST',
        headers: bearerHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          proposalId: proposeBody.proposalId,
          signerId: 's2',
          signerWalletAddress: thirdPartyWallet,
          signature: thirdPartySig,
        }),
      });
      expect(sign2Res.status).toBe(200);
      const sign2Body = await sign2Res.json();
      expect(sign2Body.thresholdReached).toBe(true);

      // Execute: this engine has no Safe executor configured, so execution
      // must refuse with a typed error — never a fabricated hash or a
      // silently applied kill switch. (Configured execution is covered in
      // tests/custody/two-of-three-execution.test.ts.)
      const execRes = await app.request('/api/bank/custody/execute', {
        method: 'POST',
        headers: bearerHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ proposalId: proposeBody.proposalId }),
      });
      expect(execRes.status).toBe(400);
      const execBody = await execRes.json();
      expect(execBody.error).toMatch(/CUSTODY_SAFE_UNCONFIGURED|refusing to fabricate/);
    });

    it('rejects invalid custody signature', async () => {
      await createPolicy();

      const proposeRes = await app.request('/api/bank/custody/propose/kill-switch', {
        method: 'POST',
        headers: bearerHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          entityId: 'ent-helios-aic',
          killSwitchActive: true,
          proposedBy: sponsorWallet,
        }),
      });
      const proposeBody = (await proposeRes.json()) as { proposalId: string; typedData: CustodyTypedData };

      const signRes = await app.request('/api/bank/custody/sign', {
        method: 'POST',
        headers: bearerHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          proposalId: proposeBody.proposalId,
          signerId: 's1',
          signerWalletAddress: sponsorWallet,
          signature: '0xdeadbeef',
        }),
      });
      expect(signRes.status).toBe(400);
    });
  });

  describe('Session keys', () => {
    it('creates, lists, and revokes a session key', async () => {
      const createRes = await app.request('/api/bank/session-keys', {
        method: 'POST',
        headers: bearerHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          entityId: 'ent-helios-aic',
          agentId: 'agt-helios-cfo',
          sessionSigner: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
          smartAccountAddress: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
          role: 'robot_amr',
          maxPerTxMicro: 500000,
          dailyLimitMicro: 2000000,
          approvedTargets: ['0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65'],
        }),
      });
      expect(createRes.status).toBe(201);
      const createBody = await createRes.json();
      expect(createBody.key.id).toBeDefined();

      const listRes = await app.request('/api/bank/session-keys?entityId=ent-helios-aic', {
        headers: bearerHeaders(),
      });
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json();
      expect(listBody.keys.length).toBeGreaterThan(0);

      const revokeRes = await app.request(`/api/bank/session-keys/${createBody.key.id}`, {
        method: 'DELETE',
        headers: bearerHeaders(),
      });
      expect(revokeRes.status).toBe(200);
      const revokeBody = await revokeRes.json();
      expect(revokeBody.revoked).toBe(true);
    });
  });

  describe('x402 settlement', () => {
    it('requires authentication for x402 settlement', async () => {
      // Create a listing first so the resource exists
      const listingRes = await app.request('/api/bank/market/listings', {
        method: 'POST',
        headers: bearerHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          entityId: 'ent-helios-aic',
          agentId: 'agt-helios-cfo',
          title: 'Test Resource',
          description: 'A test x402 resource',
          priceTusd8: 10,
        }),
      });
      expect(listingRes.status).toBe(201);
      const listingBody = await listingRes.json();
      const resourceId = listingBody.listing.id;

      // Get a challenge
      const challengeRes = await app.request(`/api/x402/resource/${resourceId}`);
      expect(challengeRes.status).toBe(402);
      const challenge = JSON.parse(challengeRes.headers.get('X-PAYMENT-REQUIRED')!);

      // S6 — when the V2 `exact` offer exists, MPP carries the same offer inline
      // as method "exact"; when this deployment cannot honour it, no MPP
      // challenge is advertised and the reason is in the body.
      const v2Offer = challengeRes.headers.get('PAYMENT-REQUIRED');
      const wwwAuthenticate = challengeRes.headers.get('www-authenticate');
      if (v2Offer) {
        expect(wwwAuthenticate?.startsWith('Payment ')).toBe(true);
        const mpp = parseMppChallenge(wwwAuthenticate);
        expect(mpp?.method).toBe('exact');
        expect(mpp?.intent).toBe('charge');
        // PAYMENT-REQUIRED is a base64 x402 V2 header, not raw JSON.
        expect(mpp?.request).toEqual(decodePaymentRequiredHeader(v2Offer));
      } else {
        expect(wwwAuthenticate).toBeNull();
        expect((await challengeRes.clone().json()).v2Unavailable).toBeTruthy();
      }

      // Attempt settlement without auth (same GET endpoint, X-PAYMENT header triggers settlement phase)
      const settleRes = await app.request(`/api/x402/resource/${resourceId}`, {
        method: 'GET',
        headers: {
          'X-PAYMENT': JSON.stringify({
            paymentId: challenge.paymentId,
            entityId: 'ent-helios-aic',
            agentId: 'agt-helios-cfo',
            settlementMode: 'sandbox',
          }),
        },
      });
      expect(settleRes.status).toBe(401);
    });
  });
});
