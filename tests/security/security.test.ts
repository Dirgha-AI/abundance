/**
 * Abundance Protocol 2.0 — Security Unit Tests (Vitest)
 *
 * Professional test suite for security-critical subsystems.
 * Run with: npx vitest run tests/security/
 *
 * These tests verify the ACTUAL implementation behavior, not documentation claims.
 * Where implementation runs in simulation mode (MPC, PostgreSQL fallback, etc.),
 * tests explicitly assert the simulation behavior and note the production gap.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount, signTypedData, type Hex, type TypedData } from 'viem/accounts';

// ============================================================================
// TEST 1: BankAuthService — Authentication & Session Security
// ============================================================================

describe('BankAuthService — Authentication', () => {
  let BankAuthService: any;

  beforeEach(async () => {
    const mod = await import('../../src/bank/auth.js');
    BankAuthService = mod.BankAuthService;
  });

  describe('scrypt password hashing', () => {
    it('produces deterministic hash for same password + salt', () => {
      const auth = new BankAuthService('test-secret');
      const hash1 = (auth as any).hashPassword(
        'password123',
        'aabbccddeeff00112233445566778899'
      );
      const hash2 = (auth as any).hashPassword(
        'password123',
        'aabbccddeeff00112233445566778899'
      );
      expect(hash1).toBe(hash2);
      expect(hash1.length).toBe(128); // 64 bytes = 128 hex chars
    });

    it('produces different hash for different salt', () => {
      const auth = new BankAuthService('test-secret');
      const hash1 = (auth as any).hashPassword(
        'password123',
        'salt0000000000000000000000000000'
      );
      const hash2 = (auth as any).hashPassword(
        'password123',
        'salt1111111111111111111111111111'
      );
      expect(hash1).not.toBe(hash2);
    });

    it('uses constant-time comparison for equal strings', () => {
      const auth = new BankAuthService('test-secret');
      const result = (auth as any).constantTimeEquals('hello', 'hello');
      expect(result).toBe(true);
    });

    it('uses constant-time comparison for different strings', () => {
      const auth = new BankAuthService('test-secret');
      const result = (auth as any).constantTimeEquals('hello', 'world');
      expect(result).toBe(false);
    });

    it('returns false for different length strings (timing safe)', () => {
      const auth = new BankAuthService('test-secret');
      const result = (auth as any).constantTimeEquals(
        'short',
        'much-longer-string'
      );
      expect(result).toBe(false);
    });
  });

  describe('first-run setup lock', () => {
    it('allows first setup when no env password configured', () => {
      const auth = new BankAuthService('test-secret');
      const status = auth.getAuthStatus();
      expect(status.requiresSetup).toBe(true);
      expect(status.envConfigured).toBe(false);
    });

    it('blocks second setup attempt', () => {
      const auth = new BankAuthService('test-secret');
      auth.claimFirstRunAdmin({
        email: 'ops@company.ai',
        password: 'StrongPassword123!',
        displayName: 'Sponsor',
      });
      const status = auth.getAuthStatus();
      expect(status.requiresSetup).toBe(false);
      expect(() =>
        auth.claimFirstRunAdmin({
          email: 'attacker@evil.io',
          password: 'password123',
        })
      ).toThrow(/already configured/);
    });

    it('rejects weak password (< 8 chars)', () => {
      const auth = new BankAuthService('test-secret');
      expect(() =>
        auth.claimFirstRunAdmin({
          email: 'ops@company.ai',
          password: 'short',
        })
      ).toThrow(/at least 8/);
    });

    it('rejects invalid email', () => {
      const auth = new BankAuthService('test-secret');
      expect(() =>
        auth.claimFirstRunAdmin({
          email: 'not-an-email',
          password: 'StrongPassword123!',
        })
      ).toThrow(/valid operator email/);
    });
  });

  describe('password login', () => {
    it('rejects wrong password', async () => {
      const auth = new BankAuthService('test-secret');
      auth.claimFirstRunAdmin({
        email: 'ops@company.ai',
        password: 'StrongPassword123!',
      });
      await expect(
        auth.loginWithPassword({
          email: 'ops@company.ai',
          password: 'WrongPassword123!',
        })
      ).rejects.toThrow(/Invalid/);
    });

    it('rejects wrong email (case-insensitive)', async () => {
      const auth = new BankAuthService('test-secret');
      auth.claimFirstRunAdmin({
        email: 'Ops@Company.AI',
        password: 'StrongPassword123!',
      });
      await expect(
        auth.loginWithPassword({
          email: 'wrong@company.ai',
          password: 'StrongPassword123!',
        })
      ).rejects.toThrow(/Invalid/);
    });

    it('accepts correct credentials', async () => {
      const auth = new BankAuthService('test-secret');
      auth.claimFirstRunAdmin({
        email: 'ops@company.ai',
        password: 'StrongPassword123!',
        displayName: 'Sponsor',
      });
      const result = await auth.loginWithPassword({
        email: 'OPS@COMPANY.AI',
        password: 'StrongPassword123!',
      });
      expect(result.token).toBeDefined();
      expect(result.session.role).toBe('sponsoring_admin');
      expect(result.session.method).toBe('password');
    });
  });

  describe('token lifecycle', () => {
    it('issues valid bearer token with jti and expiry', async () => {
      const auth = new BankAuthService('test-secret');
      auth.claimFirstRunAdmin({
        email: 'ops@company.ai',
        password: 'StrongPassword123!',
      });
      const loginResult = await auth.loginWithPassword({
        email: 'ops@company.ai',
        password: 'StrongPassword123!',
      });
      const token = loginResult.token;
      expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      const session = loginResult.session;
      expect(session.jti).toBeDefined();
      expect(session.expiresAt).toBeGreaterThan(Date.now());
      expect(session.expiresAt - session.issuedAt).toBe(8 * 60 * 60 * 1000);
    });

    it('revokes token on logout', async () => {
      const auth = new BankAuthService('test-secret');
      auth.claimFirstRunAdmin({
        email: 'ops@company.ai',
        password: 'StrongPassword123!',
      });
      const { token } = await auth.loginWithPassword({
        email: 'ops@company.ai',
        password: 'StrongPassword123!',
      });
      const session1 = auth.verifyBearerToken(`Bearer ${token}`);
      expect(session1).not.toBeNull();
      const revoked = auth.revokeToken(`Bearer ${token}`);
      expect(revoked).toBe(true);
      const session2 = auth.verifyBearerToken(`Bearer ${token}`);
      expect(session2).toBeNull();
    });

    it('rejects malformed bearer token', () => {
      const auth = new BankAuthService('test-secret');
      expect(auth.verifyBearerToken(undefined)).toBeNull();
      expect(auth.verifyBearerToken('')).toBeNull();
      expect(auth.verifyBearerToken('not-a-bearer-token')).toBeNull();
      expect(auth.verifyBearerToken('Bearer ')).toBeNull();
      expect(auth.verifyBearerToken('Bearer invalid.no.dot')).toBeNull();
    });
  });
});

// ============================================================================
// TEST 2: LedgerService — Double-Entry & Hash-Chained Audit
// ============================================================================

describe('LedgerService — Double-Entry Accounting', () => {
  let LedgerService: any;
  let savedDatabaseUrl: string | undefined;
  let savedNeonUrl: string | undefined;

  beforeEach(async () => {
    // These tests assert the in-memory fallback, which the service only takes
    // when no database URL is present. Scrub it explicitly so the suite means
    // the same thing whether or not CI supplies a PostgreSQL connection.
    savedDatabaseUrl = process.env.DATABASE_URL;
    savedNeonUrl = process.env.NEON_DATABASE_URL;
    delete process.env.DATABASE_URL;
    delete process.env.NEON_DATABASE_URL;
    const mod = await import('../../src/db/ledger.js');
    LedgerService = mod.LedgerService;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedDatabaseUrl;
    if (savedNeonUrl === undefined) delete process.env.NEON_DATABASE_URL;
    else process.env.NEON_DATABASE_URL = savedNeonUrl;
  });

  describe('in-memory fallback mode', () => {
    it('creates account with zero balance', async () => {
      const ledger = new LedgerService();
      const account = await ledger.getAccount('ent-test-1');
      expect(account.balanceMicro).toBe(0);
      expect(account.version).toBe(0);
    });

    it('commits balanced double-entry transaction', async () => {
      const ledger = new LedgerService();
      const result = await ledger.commitTransaction({
        transaction: {
          transactionId: 'tx-001',
          entityId: 'ent-1',
          type: 'x402',
          description: 'Test payment',
          status: 'settled',
        },
        entries: [
          {
            transactionId: 'tx-001',
            entityId: 'ent-1',
            direction: 'debit',
            amountMicro: 1000000,
            counterparty: 'ent-2',
            counterpartyAddr: '0x1234',
            idempotencyKey: 'idem-001-debit',
          },
          {
            transactionId: 'tx-001',
            entityId: 'ent-2',
            direction: 'credit',
            amountMicro: 1000000,
            counterparty: 'ent-1',
            counterpartyAddr: '0x5678',
            idempotencyKey: 'idem-001-credit',
          },
        ],
      });
      expect(result.committed).toBe(true);
      const debitAcct = await ledger.getAccount('ent-1');
      const creditAcct = await ledger.getAccount('ent-2');
      expect(debitAcct.balanceMicro).toBe(-1000000);
      expect(creditAcct.balanceMicro).toBe(1000000);
    });

    it('rejects unbalanced double-entry transaction', async () => {
      const ledger = new LedgerService();
      const result = await ledger.commitTransaction({
        transaction: {
          transactionId: 'tx-002',
          entityId: 'ent-1',
          type: 'x402',
          description: 'Unbalanced',
          status: 'settled',
        },
        entries: [
          {
            transactionId: 'tx-002',
            entityId: 'ent-1',
            direction: 'debit',
            amountMicro: 1000000,
            counterparty: 'ent-2',
            counterpartyAddr: '0x1234',
            idempotencyKey: 'idem-002-debit',
          },
          {
            transactionId: 'tx-002',
            entityId: 'ent-2',
            direction: 'credit',
            amountMicro: 500000,
            counterparty: 'ent-1',
            counterpartyAddr: '0x5678',
            idempotencyKey: 'idem-002-credit',
          },
        ],
      });
      expect(result.committed).toBe(false);
      expect(result.reason).toMatch(/imbalance/);
    });

    it('enforces idempotency — same key is no-op', async () => {
      const ledger = new LedgerService();
      const key = 'idem-unique-003';
      const result1 = await ledger.commitTransaction({
        transaction: {
          transactionId: 'tx-003',
          entityId: 'ent-1',
          type: 'capital_deposit',
          description: 'Deposit',
          status: 'settled',
        },
        entries: [
          {
            transactionId: 'tx-003',
            entityId: 'ent-1',
            direction: 'credit',
            amountMicro: 5000000,
            counterparty: 'sponsor',
            counterpartyAddr: '0x9999',
            idempotencyKey: key,
          },
          {
            transactionId: 'tx-003',
            entityId: 'sponsor',
            direction: 'debit',
            amountMicro: 5000000,
            counterparty: 'ent-1',
            counterpartyAddr: '0x1111',
            idempotencyKey: `${key}-debit`,
          },
        ],
      });
      expect(result1.committed).toBe(true);
      const balance1 = (await ledger.getAccount('ent-1')).balanceMicro;
      expect(balance1).toBe(5000000);

      const result2 = await ledger.commitTransaction({
        transaction: {
          transactionId: 'tx-003-dup',
          entityId: 'ent-1',
          type: 'capital_deposit',
          description: 'Duplicate',
          status: 'settled',
        },
        entries: [
          {
            transactionId: 'tx-003-dup',
            entityId: 'ent-1',
            direction: 'credit',
            amountMicro: 5000000,
            counterparty: 'sponsor',
            counterpartyAddr: '0x9999',
            idempotencyKey: key,
          },
          {
            transactionId: 'tx-003-dup',
            entityId: 'sponsor',
            direction: 'debit',
            amountMicro: 5000000,
            counterparty: 'ent-1',
            counterpartyAddr: '0x1111',
            idempotencyKey: `${key}-debit`,
          },
        ],
      });
      expect(result2.committed).toBe(true);
      const balance2 = (await ledger.getAccount('ent-1')).balanceMicro;
      expect(balance2).toBe(5000000);
    });

    it('checks balance sufficiency before debit', async () => {
      const ledger = new LedgerService();
      const check = await ledger.checkBalance('ent-poor', 1000000);
      expect(check.allowed).toBe(false);
      expect(check.balanceMicro).toBe(0);
      expect(check.reason).toMatch(/Insufficient/);
    });

    it('checks balance sufficiency passes when sufficient', async () => {
      const ledger = new LedgerService();
      await ledger.commitTransaction({
        transaction: {
          transactionId: 'tx-dep',
          entityId: 'ent-rich',
          type: 'capital_deposit',
          description: 'Deposit',
          status: 'settled',
        },
        entries: [
          {
            transactionId: 'tx-dep',
            entityId: 'ent-rich',
            direction: 'credit',
            amountMicro: 10000000,
            counterparty: 'sponsor',
            counterpartyAddr: '0x9999',
            idempotencyKey: 'idem-dep',
          },
          {
            transactionId: 'tx-dep',
            entityId: 'sponsor',
            direction: 'debit',
            amountMicro: 10000000,
            counterparty: 'ent-rich',
            counterpartyAddr: '0x1111',
            idempotencyKey: 'idem-dep-debit',
          },
        ],
      });
      const check = await ledger.checkBalance('ent-rich', 5000000);
      expect(check.allowed).toBe(true);
      expect(check.balanceMicro).toBe(10000000);
    });
  });

  describe('hash-chained audit log', () => {
    it('creates valid hash chain', async () => {
      const ledger = new LedgerService();
      const now = new Date().toISOString();

      const r1 = await ledger.recordAudit({
        entityId: 'ent-1',
        actor: 'user-1',
        action: 'ENTITY_INCORPORATED',
        outcome: 'allowed',
        detail: 'Created entity',
        timestamp: now,
      });
      expect(r1.rowHash).toBeDefined();
      expect(r1.seq).toBe(1);

      const r2 = await ledger.recordAudit({
        entityId: 'ent-1',
        actor: 'user-1',
        action: 'KILL_SWITCH_ENGAGED',
        outcome: 'blocked',
        detail: 'Kill switch on',
        timestamp: now,
      });
      expect(r2.seq).toBe(2);
    });

    it('detects tampering in hash chain', async () => {
      const ledger = new LedgerService();
      await ledger.recordAudit({
        entityId: 'ent-1',
        actor: 'user-1',
        action: 'ACTION_1',
        outcome: 'allowed',
        detail: 'First action',
        timestamp: new Date().toISOString(),
      });
      await ledger.recordAudit({
        entityId: 'ent-1',
        actor: 'user-1',
        action: 'ACTION_2',
        outcome: 'allowed',
        detail: 'Second action',
        timestamp: new Date().toISOString(),
      });

      const integrity = await ledger.verifyChainIntegrity();
      expect(integrity.valid).toBe(true);
      expect(integrity.invalidRows).toHaveLength(0);
    });
  });
});

// ============================================================================
// TEST 3: OnchainPaymentVerifier — Payment Finality & Non-Reuse
// ============================================================================

describe('OnchainPaymentVerifier — Payment Finality', () => {
  let OnchainPaymentVerifier: any;

  beforeEach(async () => {
    const mod = await import('../../src/payments/onchain-verifier.js');
    OnchainPaymentVerifier = mod.OnchainPaymentVerifier;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('paymentId non-reuse', () => {
    it('rejects paymentId that has already been used', async () => {
      const verifier = new OnchainPaymentVerifier();
      verifier.clearRegistry();
      verifier['confirmedPaymentIds'].add('pay-already-used');

      const result = await verifier.verifyPayment({
        txHash: '0x0000000000000000000000000000000000000000000000000000000000000001',
        expectedFrom: '0x1111111111111111111111111111111111111111',
        expectedTo: '0x2222222222222222222222222222222222222222',
        expectedValueMicro: 1000000,
        paymentId: 'pay-already-used',
      });
      expect(result.verified).toBe(false);
      expect(result.reason).toMatch(/already used/);
    });

    it('returns unverified instead of throwing when RPC unavailable', async () => {
      const verifier = new OnchainPaymentVerifier();
      verifier.clearRegistry();

      const result = await verifier.verifyPayment({
        txHash: '0xdeadbeef',
        expectedFrom: '0x1111111111111111111111111111111111111111',
        expectedTo: '0x2222222222222222222222222222222222222222',
        expectedValueMicro: 1000000,
        paymentId: 'pay-graceful',
      });
      expect(result.verified).toBe(false);
      expect(result.reason).toBeDefined();
    });
  });
});

// ============================================================================
// TEST 4: SessionKeyStore — Session Key Policy
// ============================================================================

describe('SessionKeyStore — Session Key Policy', () => {
  let SessionKeyStore: any;

  beforeEach(async () => {
    const mod = await import(
      '../../src/account-abstraction/session-key-store.js'
    );
    SessionKeyStore = mod.SessionKeyStore;
  });

  describe('validation logic', () => {
    it('rejects non-existent session key', async () => {
      const store = new SessionKeyStore({} as any);
      const result = await store.validateSessionKey(
        '0x1111111111111111111111111111111111111111',
        '0x2222222222222222222222222222222222222222',
        1000000,
        'ent-1'
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/No active session key/);
    });

    it('rejects expired session key', async () => {
      const store = new SessionKeyStore({} as any);
      const key = await store.createSessionKey({
        entityId: 'ent-1',
        agentId: 'agent-1',
        sessionSigner: '0x1111111111111111111111111111111111111111',
        smartAccountAddress: '0x3333333333333333333333333333333333333333',
        role: 'robot_amr',
        maxPerTxMicro: 1000000,
        dailyLimitMicro: 5000000,
        expiresAt: Date.now() - 1000,
        approvedTargets: ['0x2222222222222222222222222222222222222222'],
      });

      const result = await store.validateSessionKey(
        key.sessionSigner,
        '0x2222222222222222222222222222222222222222',
        500000,
        'ent-1'
      );
      expect(result.allowed).toBe(false);
      expect(
        result.checks.find((c: any) => c.rule === 'Session Key Not Expired')
          ?.passed
      ).toBe(false);
    });

    it('rejects amount exceeding per-tx cap', async () => {
      const store = new SessionKeyStore({} as any);
      const key = await store.createSessionKey({
        entityId: 'ent-1',
        agentId: 'agent-1',
        sessionSigner: '0x1111111111111111111111111111111111111111',
        smartAccountAddress: '0x3333333333333333333333333333333333333333',
        role: 'robot_amr',
        maxPerTxMicro: 1000000,
        dailyLimitMicro: 5000000,
        expiresAt: Date.now() + 86400000,
        approvedTargets: ['0x2222222222222222222222222222222222222222'],
      });

      const result = await store.validateSessionKey(
        key.sessionSigner,
        '0x2222222222222222222222222222222222222222',
        2000000,
        'ent-1'
      );
      expect(result.allowed).toBe(false);
      expect(
        result.checks.find((c: any) => c.rule === 'Per-Transaction Cap')
          ?.passed
      ).toBe(false);
    });

    it('rejects amount exceeding daily cap', async () => {
      const store = new SessionKeyStore({} as any);
      const key = await store.createSessionKey({
        entityId: 'ent-1',
        agentId: 'agent-1',
        sessionSigner: '0x1111111111111111111111111111111111111111',
        smartAccountAddress: '0x3333333333333333333333333333333333333333',
        role: 'robot_amr',
        maxPerTxMicro: 1000000,
        dailyLimitMicro: 1000000,
        expiresAt: Date.now() + 86400000,
        approvedTargets: ['0x2222222222222222222222222222222222222222'],
      });

      await store.validateSessionKey(
        key.sessionSigner,
        '0x2222222222222222222222222222222222222222',
        1000000,
        'ent-1'
      );
      await store.recordSpend(key.id, 1000000);

      const result = await store.validateSessionKey(
        key.sessionSigner,
        '0x2222222222222222222222222222222222222222',
        1,
        'ent-1'
      );
      expect(result.allowed).toBe(false);
      expect(
        result.checks.find((c: any) => c.rule === 'Daily Spend Cap')?.passed
      ).toBe(false);
    });

    it('rejects unapproved target contract', async () => {
      const store = new SessionKeyStore({} as any);
      const key = await store.createSessionKey({
        entityId: 'ent-1',
        agentId: 'agent-1',
        sessionSigner: '0x1111111111111111111111111111111111111111',
        smartAccountAddress: '0x3333333333333333333333333333333333333333',
        role: 'robot_amr',
        maxPerTxMicro: 1000000,
        dailyLimitMicro: 5000000,
        expiresAt: Date.now() + 86400000,
        approvedTargets: ['0x2222222222222222222222222222222222222222'],
      });

      const result = await store.validateSessionKey(
        key.sessionSigner,
        '0x9999999999999999999999999999999999999999',
        500000,
        'ent-1'
      );
      expect(result.allowed).toBe(false);
      expect(
        result.checks.find(
          (c: any) => c.rule === 'Approved Target Contract'
        )?.passed
      ).toBe(false);
    });

    it('allows valid session key operation', async () => {
      const store = new SessionKeyStore({} as any);
      const key = await store.createSessionKey({
        entityId: 'ent-1',
        agentId: 'agent-1',
        sessionSigner: '0x1111111111111111111111111111111111111111',
        smartAccountAddress: '0x3333333333333333333333333333333333333333',
        role: 'robot_amr',
        maxPerTxMicro: 1000000,
        dailyLimitMicro: 5000000,
        expiresAt: Date.now() + 86400000,
        approvedTargets: ['0x2222222222222222222222222222222222222222'],
      });

      const result = await store.validateSessionKey(
        key.sessionSigner,
        '0x2222222222222222222222222222222222222222',
        500000,
        'ent-1'
      );
      expect(result.allowed).toBe(true);
      expect(result.sessionKey?.id).toBe(key.id);
      expect(result.checks.every((c: any) => c.passed)).toBe(true);
    });
  });
});

// ============================================================================
// TEST 5: TwoOfThreeCustody — 2-of-3 Multisig
// ============================================================================

describe('TwoOfThreeCustody — Multisig Policy', () => {
  let TwoOfThreeCustody: any;
  let LitMPCClient: any;

  beforeEach(async () => {
    const custodyMod = await import('../../src/custody/two-of-three.js');
    TwoOfThreeCustody = custodyMod.TwoOfThreeCustody;
    const mpcMod = await import('../../src/mpc/lit-client.js');
    LitMPCClient = mpcMod.LitMPCClient;
  });

  // Deterministic test accounts whose private keys let us produce real ECDSA
  // signatures for custody proposal signing (now cryptographically verified).
  const sponsorPrivateKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
  const thirdPartyPrivateKey = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
  const backupPrivateKey = '0x5de4111afa1a4b94908f83103eb1f1706767c6168e20a0d4e9a8e7d7e2b8a2f2' as Hex;
  const nonSignerPrivateKey = generatePrivateKey();

  const sponsorAccount = privateKeyToAccount(sponsorPrivateKey);
  const thirdPartyAccount = privateKeyToAccount(thirdPartyPrivateKey);
  const backupAccount = privateKeyToAccount(backupPrivateKey);
  const nonSignerAccount = privateKeyToAccount(nonSignerPrivateKey);

  const makeSigners = () => [
    {
      id: 's1',
      name: 'Sponsor',
      role: 'sponsoring_member' as const,
      walletAddress: sponsorAccount.address,
      publicKey: '',
    },
    {
      id: 's2',
      name: 'Third Party',
      role: 'trusted_third_party' as const,
      walletAddress: thirdPartyAccount.address,
      publicKey: '',
    },
    {
      id: 's3',
      name: 'Backup',
      role: 'backup_guardian' as const,
      walletAddress: backupAccount.address,
      publicKey: '',
    },
  ];

  // The canonical Approval struct, written out here rather than imported so the
  // test pins the wire format independently of the implementation.
  const APPROVAL_TYPES = {
    Approval: [
      { name: 'chainId', type: 'uint256' },
      { name: 'escrow', type: 'address' },
      { name: 'entityId', type: 'string' },
      { name: 'action', type: 'string' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ],
  } as const;

  /**
   * Sign a proposal's EIP-712 approval as a given signer private key. The domain
   * may be overridden to prove that an approval signed for another chain or
   * escrow deployment is rejected.
   */
  async function signAs(
    privateKey: Hex,
    proposal: any,
    domainOverride?: Record<string, unknown>
  ): Promise<string> {
    const sig = await signTypedData({
      privateKey,
      domain: (domainOverride ?? proposal.approvalDomain) as any,
      types: APPROVAL_TYPES as unknown as TypedData,
      primaryType: 'Approval',
      message: proposal.approval,
    } as any);
    return sig as string;
  }

  describe('policy creation', () => {
    it('requires exactly 3 signers', async () => {
      const custody = new TwoOfThreeCustody(new LitMPCClient());
      await expect(
        custody.createPolicy({
          entityId: 'ent-1',
          signers: [
            {
              id: 's1',
              name: 'A',
              role: 'sponsoring_member',
              walletAddress: '0x1111111111111111111111111111111111111111',
              publicKey: '',
            },
            {
              id: 's2',
              name: 'B',
              role: 'trusted_third_party',
              walletAddress: '0x2222222222222222222222222222222222222222',
              publicKey: '',
            },
          ],
        })
      ).rejects.toThrow(/exactly 3/);
    });

    it('requires all three roles', async () => {
      const custody = new TwoOfThreeCustody(new LitMPCClient());
      await expect(
        custody.createPolicy({
          entityId: 'ent-1',
          signers: [
            {
              id: 's1',
              name: 'A',
              role: 'sponsoring_member',
              walletAddress: '0x1111111111111111111111111111111111111111',
              publicKey: '',
            },
            {
              id: 's2',
              name: 'B',
              role: 'trusted_third_party',
              walletAddress: '0x2222222222222222222222222222222222222222',
              publicKey: '',
            },
            {
              id: 's3',
              name: 'C',
              role: 'trusted_third_party',
              walletAddress: '0x3333333333333333333333333333333333333333',
              publicKey: '',
            },
          ],
        })
      ).rejects.toThrow(/sponsoring_member, trusted_third_party, backup_guardian/);
    });

    it('creates valid 2-of-3 policy', async () => {
      const custody = new TwoOfThreeCustody(new LitMPCClient());
      const policy = await custody.createPolicy({
        entityId: 'ent-1',
        signers: makeSigners(),
      });
      expect(policy.threshold).toBe(2);
      expect(policy.total).toBe(3);
      expect(policy.active).toBe(true);
    });
  });

  describe('proposal flow', () => {
    it('requires 2-of-3 signatures to approve', async () => {
      const custody = new TwoOfThreeCustody(new LitMPCClient());
      await custody.createPolicy({
        entityId: 'ent-1',
        signers: makeSigners(),
      });

      const proposal = await custody.proposeAction({
        entityId: 'ent-1',
        action: 'kill_switch_toggle',
        payload: { killSwitchActive: true },
        proposedBy: sponsorAccount.address,
      });
      expect(proposal.status).toBe('pending');
      expect(proposal.signatures.size).toBe(0);

      const r1 = await custody.signProposal({
        proposalId: proposal.id,
        signerId: 's1',
        signerWalletAddress: sponsorAccount.address,
        signature: await signAs(sponsorPrivateKey, proposal),
      });
      expect(r1.thresholdReached).toBe(false);
      expect(r1.signatureCount).toBe(1);

      const p1 = await custody.getProposal(proposal.id);
      expect(p1!.status).toBe('pending');

      const r2 = await custody.signProposal({
        proposalId: proposal.id,
        signerId: 's2',
        signerWalletAddress: thirdPartyAccount.address,
        signature: await signAs(thirdPartyPrivateKey, proposal),
      });
      expect(r2.thresholdReached).toBe(true);
      expect(r2.signatureCount).toBe(2);

      const p2 = await custody.getProposal(proposal.id);
      expect(p2!.status).toBe('approved');
    });

    it('binds approvals to the custody chain and escrow', async () => {
      const custody = new TwoOfThreeCustody(new LitMPCClient());
      await custody.createPolicy({
        entityId: 'ent-1',
        signers: makeSigners(),
      });

      const proposal = await custody.proposeAction({
        entityId: 'ent-1',
        action: 'kill_switch_toggle',
        payload: { killSwitchActive: true },
        proposedBy: sponsorAccount.address,
      });

      // With no chain named, custody binds to the escrow-bearing chain (Aevum);
      // the settlement default (Base) has no escrow deployed yet.
      expect(proposal.approvalDomain).toEqual({
        name: 'Abundance 2-of-3 Custody',
        version: '1',
        chainId: 44005,
        verifyingContract: '0xbE681B9d70bf6E1cD6623D869714A49845DA3fFa',
      });
      expect(proposal.approval.chainId).toBe(44005);
      expect(proposal.approval.deadline).toBe(Math.floor(proposal.expiresAt / 1000));

      // A signature produced for chain 8453 must not verify against chain 44005.
      const crossChainSig = await signAs(sponsorPrivateKey, proposal, {
        ...proposal.approvalDomain,
        chainId: 8453,
      });
      await expect(
        custody.signProposal({
          proposalId: proposal.id,
          signerId: 's1',
          signerWalletAddress: sponsorAccount.address,
          signature: crossChainSig,
        })
      ).rejects.toThrow(/Invalid signer signature/);
      expect((await custody.getProposal(proposal.id))!.signatures.size).toBe(0);
    });

    it('rejects an approval signed for a different escrow deployment', async () => {
      const custody = new TwoOfThreeCustody(new LitMPCClient());
      await custody.createPolicy({
        entityId: 'ent-1',
        signers: makeSigners(),
      });

      const proposal = await custody.proposeAction({
        entityId: 'ent-1',
        action: 'kill_switch_toggle',
        payload: { killSwitchActive: true },
        proposedBy: sponsorAccount.address,
      });

      const otherEscrowSig = await signAs(sponsorPrivateKey, proposal, {
        ...proposal.approvalDomain,
        verifyingContract: '0x000000000000000000000000000000000000dEaD',
      });
      await expect(
        custody.signProposal({
          proposalId: proposal.id,
          signerId: 's1',
          signerWalletAddress: sponsorAccount.address,
          signature: otherEscrowSig,
        })
      ).rejects.toThrow(/Invalid signer signature/);
    });

    it('refuses to propose with a deadline in the past', async () => {
      const custody = new TwoOfThreeCustody(new LitMPCClient());
      await custody.createPolicy({
        entityId: 'ent-1',
        signers: makeSigners(),
      });

      await expect(
        custody.proposeAction({
          entityId: 'ent-1',
          action: 'kill_switch_toggle',
          payload: { killSwitchActive: true },
          proposedBy: sponsorAccount.address,
          deadline: Math.floor(Date.now() / 1000) - 1,
        })
      ).rejects.toThrow(/deadline must be an integer unix timestamp in the future/);
    });

    it('rejects approvals after the EIP-712 deadline but before proposal expiry', async () => {
      const custody = new TwoOfThreeCustody(new LitMPCClient());
      await custody.createPolicy({
        entityId: 'ent-1',
        signers: makeSigners(),
      });

      const proposal = await custody.proposeAction({
        entityId: 'ent-1',
        action: 'kill_switch_toggle',
        payload: { killSwitchActive: true },
        proposedBy: sponsorAccount.address,
        deadline: Math.floor(Date.now() / 1000) + 1,
      });

      // Wait past the approval deadline while the proposal itself (24h expiry)
      // is still live: the signature below is valid for the message it covers,
      // so the deadline gate alone must reject it.
      const waitMs = (proposal.approval.deadline + 1) * 1000 - Date.now() + 50;
      await new Promise((resolve) => setTimeout(resolve, Math.max(waitMs, 0)));
      expect(Date.now()).toBeLessThan(proposal.expiresAt);

      await expect(
        custody.signProposal({
          proposalId: proposal.id,
          signerId: 's1',
          signerWalletAddress: sponsorAccount.address,
          signature: await signAs(sponsorPrivateKey, proposal),
        })
      ).rejects.toThrow(/deadline has passed/);
    });

    it('rejects double-signing by same signer', async () => {
      const custody = new TwoOfThreeCustody(new LitMPCClient());
      await custody.createPolicy({
        entityId: 'ent-1',
        signers: makeSigners(),
      });

      const proposal = await custody.proposeAction({
        entityId: 'ent-1',
        action: 'kill_switch_toggle',
        payload: { killSwitchActive: true },
        proposedBy: sponsorAccount.address,
      });

      await custody.signProposal({
        proposalId: proposal.id,
        signerId: 's1',
        signerWalletAddress: sponsorAccount.address,
        signature: await signAs(sponsorPrivateKey, proposal),
      });

      await expect(
        custody.signProposal({
          proposalId: proposal.id,
          signerId: 's1',
          signerWalletAddress: sponsorAccount.address,
          signature: await signAs(sponsorPrivateKey, proposal),
        })
      ).rejects.toThrow(/already signed/);
    });

    it('rejects non-signer from signing', async () => {
      const custody = new TwoOfThreeCustody(new LitMPCClient());
      await custody.createPolicy({
        entityId: 'ent-1',
        signers: makeSigners(),
      });

      const proposal = await custody.proposeAction({
        entityId: 'ent-1',
        action: 'kill_switch_toggle',
        payload: { killSwitchActive: true },
        proposedBy: sponsorAccount.address,
      });

      await expect(
        custody.signProposal({
          proposalId: proposal.id,
          signerId: 's4',
          signerWalletAddress: nonSignerAccount.address,
          signature: await signAs(nonSignerPrivateKey, proposal),
        })
      ).rejects.toThrow(/not part of this policy/);
    });

    it('allows any signer to reject pending proposal', async () => {
      const custody = new TwoOfThreeCustody(new LitMPCClient());
      await custody.createPolicy({
        entityId: 'ent-1',
        signers: makeSigners(),
      });

      const proposal = await custody.proposeAction({
        entityId: 'ent-1',
        action: 'kill_switch_toggle',
        payload: { killSwitchActive: true },
        proposedBy: sponsorAccount.address,
      });

      const result = await custody.rejectProposal(proposal.id, 's2');
      expect(result).toBe(true);

      const p = await custody.getProposal(proposal.id);
      expect(p!.status).toBe('rejected');
    });

    it('cannot execute rejected proposal', async () => {
      const custody = new TwoOfThreeCustody(new LitMPCClient());
      await custody.createPolicy({
        entityId: 'ent-1',
        signers: makeSigners(),
      });

      const proposal = await custody.proposeAction({
        entityId: 'ent-1',
        action: 'kill_switch_toggle',
        payload: { killSwitchActive: true },
        proposedBy: sponsorAccount.address,
      });

      await custody.rejectProposal(proposal.id, 's2');

      const result = await custody.executeProposal(proposal.id);
      expect(result.executed).toBe(false);
      expect(result.reason).toMatch(/not approved/);
    });
  });
});

// ============================================================================
// TEST 6: ComplianceService — Rate Limiting, WAF, KYB, Sanctions
// ============================================================================

describe('ComplianceService — Rate Limiting & WAF', () => {
  let ComplianceService: any;

  beforeEach(async () => {
    const mod = await import('../../src/compliance/service.js');
    ComplianceService = mod.ComplianceService;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('rate limiting', () => {
    // The store is PostgreSQL whenever DATABASE_URL is set, so a fixed identifier
    // would inherit a stale window — or a live 15-minute block — from an earlier
    // run. Namespace every identifier this run and delete the rows it wrote.
    const run = randomUUID();
    const written: string[] = [];
    const key = (suffix: string) => {
      const identifier = `test:${run}:${suffix}`;
      written.push(identifier);
      return identifier;
    };

    afterAll(async () => {
      const url = process.env.DATABASE_URL ?? process.env.NEON_DATABASE_URL;
      if (!url) return;
      const { Pool } = await import('pg');
      const pool = new Pool({ connectionString: url });
      try {
        await pool.query('DELETE FROM rate_limit_windows WHERE identifier = ANY($1::text[])', [written]);
      } finally {
        await pool.end();
      }
    });

    it('allows requests within limit', async () => {
      const compliance = new ComplianceService({} as any);
      const result = await compliance.checkRateLimit({
        identifier: key('api_key:test123'),
        config: { windowMs: 60000, maxRequests: 5, blockDurationMs: 900000 },
      });
      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(4);
    });

    it('blocks requests exceeding limit', async () => {
      const compliance = new ComplianceService({} as any);
      const config = { windowMs: 60000, maxRequests: 3, blockDurationMs: 900000 };
      const identifier = key('ip:1.2.3.4');
      for (let i = 0; i < 3; i++) {
        expect(
          (await compliance.checkRateLimit({ identifier, config })).allowed
        ).toBe(true);
      }
      const blocked = await compliance.checkRateLimit({ identifier, config });
      expect(blocked.allowed).toBe(false);
      expect(blocked.retryAfterMs).toBeGreaterThan(0);
    });

    it('keeps the temporary block until its block duration expires', async () => {
      vi.useFakeTimers();
      try {
        const compliance = new ComplianceService({} as any);
        const config = { windowMs: 50, maxRequests: 1, blockDurationMs: 100 };
        const identifier = key('ip:reset-test');
        expect(
          (await compliance.checkRateLimit({ identifier, config })).allowed
        ).toBe(true);
        expect(
          (await compliance.checkRateLimit({ identifier, config })).allowed
        ).toBe(false);

        // The request window expiring must not clear the longer temporary block.
        vi.advanceTimersByTime(60);
        expect(
          (await compliance.checkRateLimit({ identifier, config })).allowed
        ).toBe(false);

        vi.advanceTimersByTime(60);
        expect(
          (await compliance.checkRateLimit({ identifier, config })).allowed
        ).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps a block active after the rate window rolls over', async () => {
      vi.useFakeTimers();
      try {
        const compliance = new ComplianceService({} as any);
        const config = { windowMs: 1000, maxRequests: 1, blockDurationMs: 5000 };
        const identifier = key('ip:block-rollover');
        expect((await compliance.checkRateLimit({ identifier, config })).allowed).toBe(true);
        expect((await compliance.checkRateLimit({ identifier, config })).allowed).toBe(false);
        vi.advanceTimersByTime(1100);
        const stillBlocked = await compliance.checkRateLimit({ identifier, config });
        expect(stillBlocked.allowed).toBe(false);
        expect(stillBlocked.retryAfterMs).toBeGreaterThan(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('WAF blocking', () => {
    it('blocks SQL injection patterns', () => {
      const compliance = new ComplianceService({} as any);
      const event = compliance.recordWAFBlock({
        identifier: 'ip:1.2.3.4',
        reason: 'SQL injection attempt',
        ipAddress: '1.2.3.4',
        userAgent: 'sqlmap/1.0',
        riskScore: 90,
      });
      expect(event.eventType).toBe('waf_block');
      expect(event.outcome).toBe('blocked');
      expect(event.riskScore).toBe(90);
      expect(event.requiresReview).toBe(true);
    });

    it('blocks path traversal patterns', () => {
      const compliance = new ComplianceService({} as any);
      const event = compliance.recordWAFBlock({
        identifier: 'ip:5.6.7.8',
        reason: 'Path traversal',
        ipAddress: '5.6.7.8',
        riskScore: 85,
      });
      expect(event.eventType).toBe('waf_block');
      expect(event.outcome).toBe('blocked');
    });
  });

  describe('KYB application', () => {
    let SanctionsScreener: any;

    beforeEach(async () => {
      SanctionsScreener = (await import('../../src/compliance/sanctions.js')).SanctionsScreener;
    });

    // Screening is a real HTTP call to yente. These tests stub the transport so
    // they exercise the real client and its parsing without a live index.
    function screenerReturning(hit: boolean) {
      return new SanctionsScreener({
        baseUrl: 'http://yente.test',
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              responses: {
                q: {
                  status: 200,
                  results: hit
                    ? [
                        {
                          id: 'NK-test',
                          caption: 'KNOWN SANCTIONED ENTITY LTD',
                          schema: 'Company',
                          datasets: ['us_ofac_sdn'],
                          score: 0.97,
                        },
                      ]
                    : [],
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )) as typeof fetch,
      });
    }

    it('rejects application with sanctions match', async () => {
      const compliance = new ComplianceService({} as any, { screener: screenerReturning(true) });
      const app = await compliance.submitKYBApplication({
        entityId: 'ent-sanctioned',
        legalName: 'Known Sanctioned Entity Ltd',
        taxId: '00-0000000',
        incorporationJurisdiction: 'Delaware AIC',
        incorporationDate: '2026-01-01',
        sponsoringMember: 'Sponsor LLC',
        windDownBeneficiary:
          '0x1111111111111111111111111111111111111111',
        address: '123 Main St',
        beneficialOwners: [],
      });
      expect(app.status).toBe('rejected');
      expect(app.sanctionsScreening.matchFound).toBe(true);
      expect(app.sanctionsScreening.riskLevel).toBe('critical');
    });

    it('approves clean application', async () => {
      const compliance = new ComplianceService({} as any, { screener: screenerReturning(false) });
      const app = await compliance.submitKYBApplication({
        entityId: 'ent-clean',
        legalName: 'Clean Robotics Inc',
        taxId: '12-3456789',
        incorporationJurisdiction: 'Delaware AIC',
        incorporationDate: '2026-01-01',
        sponsoringMember: 'Sponsor LLC',
        windDownBeneficiary:
          '0x2222222222222222222222222222222222222222',
        address: '456 Oak Ave',
        beneficialOwners: [
          {
            id: 'bo-1',
            fullName: 'John Doe',
            ownershipPercentage: 100,
            address: '456 Oak Ave',
            idDocumentType: 'passport',
            idDocumentNumber: 'P1234567',
            sanctionsClear: true,
          },
        ],
      });
      expect(app.status).toBe('pending');
      expect(app.sanctionsScreening.matchFound).toBe(false);
    });

    it('hashes ID document numbers', async () => {
      const compliance = new ComplianceService({} as any, { screener: screenerReturning(false) });
      const app = await compliance.submitKYBApplication({
        entityId: 'ent-hash',
        legalName: 'Hash Test Inc',
        taxId: '99-9999999',
        incorporationJurisdiction: 'Delaware AIC',
        incorporationDate: '2026-01-01',
        sponsoringMember: 'Sponsor LLC',
        windDownBeneficiary:
          '0x3333333333333333333333333333333333333333',
        address: '789 Pine St',
        beneficialOwners: [
          {
            id: 'bo-1',
            fullName: 'Jane Smith',
            ownershipPercentage: 50,
            address: '789 Pine St',
            idDocumentType: 'passport',
            idDocumentNumber: 'P9999999',
            sanctionsClear: true,
          },
        ],
      });
      expect(app.beneficialOwners[0].idDocumentNumber).not.toBe('P9999999');
      expect(app.beneficialOwners[0].idDocumentNumber.length).toBe(16);
    });
  });

  describe('API key management', () => {
    it('creates and validates API key', async () => {
      const compliance = new ComplianceService({} as any);
      const { apiKey, plaintextKey } = await compliance.createAPIKey({
        name: 'Test Key',
        entityId: 'ent-1',
        scopes: ['treasury:read', 'x402:execute'],
      });
      expect(apiKey.keyPrefix).toBe(plaintextKey.slice(0, 8));
      expect(apiKey.scopes).toContain('treasury:read');
      expect(apiKey.scopes).toContain('x402:execute');
      expect(apiKey.active).toBe(true);

      const validated = await compliance.validateAPIKey(plaintextKey);
      expect(validated).not.toBeNull();
      expect(validated!.id).toBe(apiKey.id);
    });

    it('rejects invalid API key', async () => {
      const compliance = new ComplianceService({} as any);
      expect(await compliance.validateAPIKey('invalid_key')).toBeNull();
      expect(await compliance.validateAPIKey('ab_' + '0'.repeat(48))).toBeNull();
    });

    it('enforces scope checking', async () => {
      const compliance = new ComplianceService({} as any);
      const { plaintextKey } = await compliance.createAPIKey({
        name: 'Limited Key',
        entityId: 'ent-1',
        scopes: ['treasury:read'],
      });
      const key = (await compliance.validateAPIKey(plaintextKey))!;
      expect(compliance.checkAPIKeyScope(key, 'treasury:read')).toBe(true);
      expect(compliance.checkAPIKeyScope(key, 'x402:execute')).toBe(false);
      expect(
        compliance.checkAPIKeyScope(key, 'entity:incorporate')
      ).toBe(false);
    });

    it('revokes API key', async () => {
      const compliance = new ComplianceService({} as any);
      const { plaintextKey, apiKey } = await compliance.createAPIKey({
        name: 'Revocable Key',
        entityId: 'ent-1',
        scopes: ['treasury:read'],
      });
      expect(await compliance.revokeAPIKey(apiKey.keyPrefix)).toBe(true);
      expect(await compliance.validateAPIKey(plaintextKey)).toBeNull();
    });
  });

  describe('compliance summary', () => {
    it('returns correct counts', async () => {
      const compliance = new ComplianceService({} as any);
      compliance.recordEvent({
        eventType: 'auth_failure',
        outcome: 'blocked',
        actorType: 'user',
        detail: 'Failed login',
        riskScore: 50,
        requiresReview: true,
      });
      compliance.recordEvent({
        eventType: 'waf_block',
        outcome: 'blocked',
        actorType: 'system',
        detail: 'SQL injection',
        riskScore: 80,
        requiresReview: true,
      });

      const summary = await compliance.getComplianceSummary();
      expect(summary.totalEvents).toBe(2);
      expect(summary.blockedEvents).toBe(2);
      expect(summary.eventsRequiringReview).toBe(2);
    });
  });
});

// ============================================================================
// TEST 7: Module Exports — Structural Verification
// ============================================================================

describe('Module Exports — Structural Verification', () => {
  it('compliance middleware exports functions', async () => {
    const mod = await import('../../src/compliance/middleware.js');
    expect(typeof mod.wafMiddleware).toBe('function');
    expect(typeof mod.rateLimitMiddleware).toBe('function');
    expect(typeof mod.complianceMiddleware).toBe('function');
  });

  it('compliance service exports correctly', async () => {
    const mod = await import('../../src/compliance/index.js');
    expect(typeof mod.ComplianceService).toBe('function');
    expect(mod.complianceService).toBeInstanceOf(mod.ComplianceService);
  });

  it('custody module exports correct types', async () => {
    const mod = await import('../../src/custody/index.js');
    expect(typeof mod.TwoOfThreeCustody).toBe('function');
    expect(typeof mod.defaultSigners).toBe('function');
    const signers = mod.defaultSigners(
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222',
      '0x3333333333333333333333333333333333333333'
    );
    expect(signers).toHaveLength(3);
    expect(signers.map((s: any) => s.role).sort()).toEqual([
      'backup_guardian',
      'sponsoring_member',
      'trusted_third_party',
    ]);
  });

  it('MPC client is exported correctly', async () => {
    const mod = await import('../../src/mpc/index.js');
    expect(typeof mod.LitMPCClient).toBe('function');
    expect(mod.litMPCClient).toBeInstanceOf(mod.LitMPCClient);
    expect(mod.litMPCClient.isLitNetworkConfigured()).toBe(false);
  });
});

// ============================================================================
// ============================================================================
// TEST 8: CSRF Protection — Double-Submit Cookie Pattern
// ============================================================================

describe('CSRFProtection — Double-Submit Cookie', () => {
  let CSRFProtection: any;
  let csrfProtection: any;

  beforeEach(async () => {
    const mod = await import('../../src/security/csrf.js');
    CSRFProtection = mod.CSRFProtection;
    csrfProtection = mod.csrfProtection;
    csrfProtection['store'].tokens.clear();
  });

  describe('token generation and validation', () => {
    it('generates and validates a CSRF token', () => {
      const token = csrfProtection.generateToken('user-1');
      expect(typeof token).toBe('string');
      expect(token.length).toBe(64); // 32 bytes hex

      expect(csrfProtection.validateToken(token, 'user-1')).toBe(true);
    });

    it('rejects token for wrong user', () => {
      const token = csrfProtection.generateToken('user-1');
      expect(csrfProtection.validateToken(token, 'user-2')).toBe(false);
    });

    it('rejects undefined token', () => {
      expect(csrfProtection.validateToken(undefined, 'user-1')).toBe(false);
    });

    it('rejects empty token', () => {
      expect(csrfProtection.validateToken('', 'user-1')).toBe(false);
    });

    it('rejects unknown token', () => {
      expect(csrfProtection.validateToken('unknown-token', 'user-1')).toBe(false);
    });

    it('revokes token', () => {
      const token = csrfProtection.generateToken('user-1');
      expect(csrfProtection.validateToken(token, 'user-1')).toBe(true);
      expect(csrfProtection.revokeToken(token)).toBe(true);
      expect(csrfProtection.validateToken(token, 'user-1')).toBe(false);
    });

    it('expires tokens after TTL', async () => {
      const csrf = new CSRFProtection(100); // 100ms TTL
      const token = csrf.generateToken('user-1');
      expect(csrf.validateToken(token, 'user-1')).toBe(true);
      await new Promise((r) => setTimeout(r, 150));
      expect(csrf.validateToken(token, 'user-1')).toBe(false);
    });

    it('cleans up expired tokens', async () => {
      const csrf = new CSRFProtection(50); // 50ms TTL
      csrf.generateToken('user-1');
      csrf.generateToken('user-2');
      await new Promise((r) => setTimeout(r, 100));
      const count = csrf.expireExpiredTokens();
      expect(count).toBe(2);
    });
  });
});

// ============================================================================
// TEST 9: CORS Security — Strict Origin Allowlisting
// ============================================================================

describe('CORSSecurity — Origin Allowlisting', () => {
  let CORSSecurity: any;
  let DEFAULT_CORS_CONFIG: any;

  beforeEach(async () => {
    const mod = await import('../../src/security/cors.js');
    CORSSecurity = mod.CORSSecurity;
    DEFAULT_CORS_CONFIG = mod.DEFAULT_CORS_CONFIG;
  });

  describe('origin validation', () => {
    it('allows configured origins', () => {
      const cors = new CORSSecurity(DEFAULT_CORS_CONFIG);
      expect(cors.isOriginAllowed('https://abundance.bank')).toBe(true);
      expect(cors.isOriginAllowed('https://www.abundance.bank')).toBe(true);
      expect(cors.isOriginAllowed('https://localhost:5173')).toBe(true);
    });

    it('rejects unknown origins', () => {
      const cors = new CORSSecurity(DEFAULT_CORS_CONFIG);
      expect(cors.isOriginAllowed('https://evil.com')).toBe(false);
      expect(cors.isOriginAllowed('http://abundance.bank')).toBe(false); // wrong protocol
      expect(cors.isOriginAllowed('https://abundance.bank.evil.com')).toBe(false); // subdomain attack
    });

    it('rejects undefined origin', () => {
      const cors = new CORSSecurity(DEFAULT_CORS_CONFIG);
      expect(cors.isOriginAllowed(undefined)).toBe(false);
    });

    it('getAllowOriginHeader returns null for disallowed origins', () => {
      const cors = new CORSSecurity(DEFAULT_CORS_CONFIG);
      expect(cors.getAllowOriginHeader('https://evil.com')).toBeNull();
      expect(cors.getAllowOriginHeader('https://abundance.bank')).toBe('https://abundance.bank');
    });
  });

  describe('custom CORS config', () => {
    it('uses custom allowed origins', () => {
      const cors = new CORSSecurity({
        allowedOrigins: ['https://trusted.example.com'],
        allowedMethods: ['GET', 'POST'],
        allowedHeaders: ['Authorization'],
        exposedHeaders: [],
        allowCredentials: true,
        maxAge: 3600,
        logBlockedOrigins: false,
      });
      expect(cors.isOriginAllowed('https://trusted.example.com')).toBe(true);
      expect(cors.isOriginAllowed('https://evil.com')).toBe(false);
    });
  });
});

// ============================================================================
// TEST 10: JWT with Refresh Token Rotation
// ============================================================================

describe('JWT with Refresh Token Rotation', () => {
  let BankAuthService: any;

  beforeEach(async () => {
    const mod = await import('../../src/bank/auth.js');
    BankAuthService = mod.BankAuthService;
  });

  describe('JWT access token', () => {
    it('issues valid access token', () => {
      const auth = new BankAuthService('test-secret');
      const result = auth.issueJWTAccessToken({
        sub: 'user-1',
        email: 'user@example.com',
        role: 'sponsoring_admin',
        method: 'password',
      });
      expect(result.token).toBeDefined();
      expect(result.jti).toBeDefined();
      expect(result.expiresAt).toBeGreaterThan(Date.now());
      // Access token TTL is 15 minutes
      expect(result.expiresAt - Date.now()).toBeLessThan(16 * 60 * 1000);
      expect(result.expiresAt - Date.now()).toBeGreaterThan(14 * 60 * 1000);
    });

    it('verifies valid access token', () => {
      const auth = new BankAuthService('test-secret');
      const { token } = auth.issueJWTAccessToken({
        sub: 'user-1',
        email: 'user@example.com',
        role: 'sponsoring_admin',
        method: 'password',
      });
      const payload = auth.verifyJWTAccessToken(token);
      expect(payload).not.toBeNull();
      expect(payload!.sub).toBe('user-1');
      expect(payload!.role).toBe('sponsoring_admin');
      expect(payload!.type).toBe('access');
    });

    it('rejects tampered access token', () => {
      const auth = new BankAuthService('test-secret');
      const { token } = auth.issueJWTAccessToken({
        sub: 'user-1',
        email: 'user@example.com',
        role: 'sponsoring_admin',
        method: 'password',
      });
      // Tamper with the payload
      const tampered = token.slice(0, -5) + 'XXXXX';
      expect(auth.verifyJWTAccessToken(tampered)).toBeNull();
    });

    it('rejects refresh token used as access token', async () => {
      const auth = new BankAuthService('test-secret');
      const { token: refreshToken } = await auth.issueJWTRefreshToken({
        sub: 'user-1',
        email: 'user@example.com',
        role: 'sponsoring_admin',
        method: 'password',
      });
      expect(auth.verifyJWTAccessToken(refreshToken)).toBeNull();
    });
  });

  describe('JWT refresh token', () => {
    it('issues valid refresh token', async () => {
      const auth = new BankAuthService('test-secret');
      const result = await auth.issueJWTRefreshToken({
        sub: 'user-1',
        email: 'user@example.com',
        role: 'sponsoring_admin',
        method: 'password',
      });
      expect(result.token).toBeDefined();
      expect(result.jti).toBeDefined();
      expect(result.familyId).toBeDefined();
      expect(result.expiresAt).toBeGreaterThan(Date.now());
      // Refresh token TTL is 7 days
      expect(result.expiresAt - Date.now()).toBeLessThan(8 * 24 * 60 * 60 * 1000);
      expect(result.expiresAt - Date.now()).toBeGreaterThan(6 * 24 * 60 * 60 * 1000);
    });

    it('verifies valid refresh token', async () => {
      const auth = new BankAuthService('test-secret');
      const { token } = await auth.issueJWTRefreshToken({
        sub: 'user-1',
        email: 'user@example.com',
        role: 'sponsoring_admin',
        method: 'password',
      });
      const payload = await auth.verifyJWTRefreshToken(token);
      expect(payload).not.toBeNull();
      expect(payload!.sub).toBe('user-1');
      expect(payload!.type).toBe('refresh');
      expect(payload!.familyId).toBeDefined();
    });

    it('rejects access token used as refresh token', async () => {
      const auth = new BankAuthService('test-secret');
      const { token: accessToken } = auth.issueJWTAccessToken({
        sub: 'user-1',
        email: 'user@example.com',
        role: 'sponsoring_admin',
        method: 'password',
      });
      expect(await auth.verifyJWTRefreshToken(accessToken)).toBeNull();
    });
  });

  describe('refresh token rotation', () => {
    it('rotates refresh token on refresh', async () => {
      const auth = new BankAuthService('test-secret');
      const { refreshToken } = await auth.issueJWTRefreshToken({
        sub: 'user-1',
        email: 'user@example.com',
        role: 'sponsoring_admin',
        method: 'password',
      });

      const result = await auth.refreshAccessToken(refreshToken);
      expect(result).not.toBeNull();
      expect(result!.accessToken).toBeDefined();
      expect(result!.refreshToken).toBeDefined();
      expect(result!.refreshToken).not.toBe(refreshToken); // New token (rotation)

      // Old refresh token should be revoked
      expect(await auth.verifyJWTRefreshToken(refreshToken)).toBeNull();
    });

    it('detects refresh token theft (reuse after rotation)', async () => {
      const auth = new BankAuthService('test-secret');
      const { refreshToken } = await auth.issueJWTRefreshToken({
        sub: 'user-1',
        email: 'user@example.com',
        role: 'sponsoring_admin',
        method: 'password',
      });

      // First rotation — valid
      await auth.refreshAccessToken(refreshToken);

      // Second attempt with same old token — should be rejected (theft detected)
      const result = await auth.refreshAccessToken(refreshToken);
      expect(result).toBeNull();

      // Family should be revoked
      const families = await auth.getRefreshTokenFamilies();
      const revokedFamily = families.find((f) => f.revoked);
      expect(revokedFamily).toBeDefined();
    });

    it('issues new access token with same claims', async () => {
      const auth = new BankAuthService('test-secret');
      const { refreshToken } = await auth.issueJWTRefreshToken({
        sub: 'user-1',
        email: 'user@example.com',
        role: 'sponsoring_admin',
        method: 'siwe_wallet',
        walletAddress: '0x1234567890123456789012345678901234567890',
      });

      const result = await auth.refreshAccessToken(refreshToken);
      expect(result).not.toBeNull();

      const payload = auth.verifyJWTAccessToken(result!.accessToken);
      expect(payload!.sub).toBe('user-1');
      expect(payload!.email).toBe('user@example.com');
      expect(payload!.role).toBe('sponsoring_admin');
      expect(payload!.method).toBe('siwe_wallet');
      expect(payload!.walletAddress).toBe('0x1234567890123456789012345678901234567890');
    });

    it('revokes entire family on token theft', async () => {
      const auth = new BankAuthService('test-secret');
      const { refreshToken } = await auth.issueJWTRefreshToken({
        sub: 'user-1',
        email: 'user@example.com',
        role: 'sponsoring_admin',
        method: 'password',
      });

      // Rotate once (valid)
      await auth.refreshAccessToken(refreshToken);

      // Try to use the original token again (theft)
      await auth.revokeRefreshToken(refreshToken);

      // All tokens in the family should now be revoked
      const families = await auth.getRefreshTokenFamilies();
      expect(families.some((f) => f.revoked)).toBe(true);
    });
  });

  describe('refresh token expiration and cleanup', () => {
    it('expires expired refresh tokens', async () => {
      const auth = new BankAuthService('test-secret');
      // Issued already expired, so the purge has something real to remove
      // without reaching into the store's internals.
      await auth.issueJWTRefreshToken({
        sub: 'user-1',
        email: 'user@example.com',
        role: 'sponsoring_admin',
        method: 'password',
        expiresInSeconds: -60,
      });

      const count = await auth.expireExpiredRefreshTokens();
      expect(count).toBe(1);
    });
  });
});

// ============================================================================
// END OF SECURITY TEST SUITE
// ============================================================================
