import { Hono } from 'hono';
import { AbundanceBankEngine } from '../bank/engine.js';
import { BankAuthService, type AuthSession } from '../bank/auth.js';
import { EnterpriseIdentityService } from '../identity/service.js';
import type { EnterpriseAuthSession } from '../identity/types.js';

export function createBankRouter(
  bank: AbundanceBankEngine,
  auth: BankAuthService = new BankAuthService(),
  identity?: EnterpriseIdentityService
): Hono<{ Variables: { authSession: AuthSession; enterpriseSession: EnterpriseAuthSession | null } }> {
  const app = new Hono<{ Variables: { authSession: AuthSession; enterpriseSession: EnterpriseAuthSession | null } }>();
  const entIdentity = identity ?? new EnterpriseIdentityService(auth);

  // --- Public Authentication Routes ---
  app.get('/api/auth/status', (c) => c.json(auth.getAuthStatus()));

  app.post('/api/auth/setup', async (c) => {
    try {
      const body = await c.req.json();
      const result = auth.claimFirstRunAdmin({
        email: String(body.email || ''),
        password: String(body.password || ''),
        displayName: body.displayName ? String(body.displayName) : undefined,
      });
      return c.json(result, 201);
    } catch (err) {
      const msg = (err as Error).message;
      const status = msg.includes('already configured') ? 409 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.post('/api/auth/login', async (c) => {
    try {
      const body = await c.req.json();
      const result = auth.loginWithPassword({
        email: String(body.email || ''),
        password: String(body.password || ''),
      });
      return c.json(result, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 401);
    }
  });

  app.post('/api/auth/wallet/nonce', async (c) => {
    try {
      const body = await c.req.json();
      const challenge = auth.createWalletChallenge(String(body.address || ''));
      return c.json(challenge, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.post('/api/auth/wallet/verify', async (c) => {
    try {
      const body = await c.req.json();
      const result = await auth.verifyWalletLogin({
        address: String(body.address || ''),
        signature: String(body.signature || '') as `0x${string}`,
      });
      return c.json(result, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 401);
    }
  });

  app.post('/api/auth/sandbox', (c) => {
    const result = auth.loginSandbox();
    return c.json(result, 200);
  });

  app.get('/api/auth/me', (c) => {
    const session = auth.verifyBearerToken(c.req.header('authorization'));
    if (!session) {
      return c.json({ error: 'Authentication required' }, 401);
    }
    return c.json({ session }, 200);
  });

  app.post('/api/auth/logout', (c) => {
    auth.revokeToken(c.req.header('authorization'));
    return c.json({ signedOut: true }, 200);
  });

  // --- Server-Side Bearer Auth Middleware for Protected Treasury API ---
  app.use('/api/bank/*', async (c, next) => {
    const session = auth.verifyBearerToken(c.req.header('authorization'));
    if (!session) {
      return c.json({ error: 'Authentication required. Please sign in.' }, 401);
    }
    c.set('authSession', session);

    // Upgrade bank session to enterprise session for RBAC
    let enterpriseSession: EnterpriseAuthSession | null = null;
    try {
      const roleMap: Record<string, 'viewer' | 'fleet_operator' | 'treasury_approver' | 'sponsoring_member'> = {
        sponsoring_admin: 'sponsoring_member',
        wallet_operator: 'fleet_operator',
        sandbox_operator: 'viewer',
      };
      enterpriseSession = entIdentity.upgradeBankSession(session, {
        role: roleMap[session.role] ?? 'viewer',
        method: session.method as any,
      });
    } catch {
      // Enterprise upgrade is non-fatal; fall back to bank session only.
    }
    c.set('enterpriseSession', enterpriseSession);
    await next();
  });

  // Full banking state snapshot (authenticated)
  app.get('/api/bank/state', (c) => c.json(bank.getSnapshot()));

  // Genuine HTTP 402 Payment Required machine-to-machine endpoint
  // Publicly discoverable per x402 spec: returns 402 challenge without X-PAYMENT, enforces entity policy on settlement
  app.get('/api/x402/resource/:id', async (c) => {
    const resourceId = c.req.param('id');
    const paymentHeader = c.req.header('X-PAYMENT');

    if (!paymentHeader) {
      try {
        const challenge = bank.createX402Challenge(resourceId);
        c.header('X-PAYMENT-REQUIRED', JSON.stringify(challenge));
        c.header('X-PAYMENT-PROTOCOL', challenge.protocol);
        return c.json(
          {
            error: 'Payment Required',
            status: 402,
            challenge,
          },
          402
        );
      } catch (err) {
        return c.json({ error: (err as Error).message }, 404);
      }
    }

    try {
      const payload = JSON.parse(paymentHeader) as {
        paymentId?: string;
        entityId: string;
        agentId: string;
        settlementMode?: 'sandbox' | 'aevum_live';
        txHash?: string;
      };
      const result = await bank.settleX402Payment({
        resourceId,
        entityId: payload.entityId,
        agentId: payload.agentId,
        paymentId: payload.paymentId,
        settlementMode: payload.settlementMode,
        onChainTxHash: payload.txHash,
        authSession: c.get('enterpriseSession'),
      });

      if (!result.settled) {
        return c.json(
          {
            error: result.reason || 'Payment rejected by entity policy',
            settled: false,
            transaction: result.transaction,
          },
          403
        );
      }

      c.header('X-PAYMENT-RECEIPT', result.transaction.txHash);
      return c.json(
        {
          settled: true,
          status: 200,
          receipt: {
            txHash: result.transaction.txHash,
            protocol: result.challenge.protocol,
            amountFormatted: result.challenge.amountFormatted,
            tokenSymbol: 'tUSD8',
          },
          transaction: result.transaction,
          resource: result.resourcePayload,
        },
        200
      );
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  // Marketplace: publish listing or earn bounty
  app.post('/api/bank/market/listings', async (c) => {
    try {
      const body = await c.req.json();
      if (!body.title?.trim() || !body.priceTusd8 || Number(body.priceTusd8) <= 0) {
        return c.json({ error: 'Title and positive tUSD8 price are required' }, 400);
      }
      const listing = bank.publishListing({
        entityId: body.entityId,
        agentId: body.agentId,
        title: body.title,
        description: body.description || 'Autonomous agent service',
        category: body.category || 'robotics',
        priceTusd8: Number(body.priceTusd8),
        unit: body.unit || 'per job',
      });
      return c.json({ listing }, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.post('/api/bank/market/earn', async (c) => {
    try {
      const body = await c.req.json();
      const transaction = bank.fulfillBounty({
        listingId: body.listingId,
        entityId: body.entityId,
        agentId: body.agentId,
        settlementMode: body.settlementMode,
      });
      return c.json({ transaction }, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  // 70/20/10 Compute Escrow
  app.post('/api/bank/escrows', async (c) => {
    try {
      const body = await c.req.json();
      if (!body.description?.trim() || !body.amountTusd8 || Number(body.amountTusd8) <= 0) {
        return c.json({ error: 'Description and positive tUSD8 amount are required' }, 400);
      }
      const result = await bank.createEscrowJob({
        entityId: body.entityId,
        payerAgentId: body.payerAgentId,
        workerName: body.workerName || 'Abundance H100 Worker',
        workerAddress: body.workerAddress || '0x4B20993Bc481177ec7E8f571ceCaE8A9e22C02db',
        description: body.description,
        amountTusd8: Number(body.amountTusd8),
        settlementMode: body.settlementMode,
        onChainTxHash: body.txHash,
        sessionKeyId: body.sessionKeyId,
        authSession: c.get('enterpriseSession'),
      });
      if (!result.created) {
        return c.json({ error: result.reason, transaction: result.transaction }, 403);
      }
      return c.json(result, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.post('/api/bank/escrows/:id/advance', async (c) => {
    try {
      const id = c.req.param('id');
      const body = await c.req.json();
      const escrow = bank.advanceEscrow(id, body.action, body.txHash);
      return c.json({ escrow }, 200);
    } catch (err) {
      const msg = (err as Error).message;
      const code = msg.includes('Kill Switch') ? 403 : 400;
      return c.json({ error: msg }, code);
    }
  });

  // Autonomous Payroll & Subscriptions
  app.post('/api/bank/schedules', async (c) => {
    try {
      const body = await c.req.json();
      if (!body.payeeName?.trim() || !body.amountTusd8 || Number(body.amountTusd8) <= 0) {
        return c.json({ error: 'Payee name and positive tUSD8 amount are required' }, 400);
      }
      const schedule = bank.createSchedule({
        entityId: body.entityId,
        payeeName: body.payeeName,
        payeeAddress: body.payeeAddress || '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
        category: body.category === 'payroll' ? 'payroll' : 'vendor_sub',
        amountTusd8: Number(body.amountTusd8),
        cadence: body.cadence || 'weekly',
      });
      return c.json({ schedule }, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.patch('/api/bank/schedules/:id', async (c) => {
    try {
      const id = c.req.param('id');
      const body = await c.req.json();
      const schedule = bank.toggleSchedule(id, Boolean(body.active));
      return c.json({ schedule }, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.post('/api/bank/payroll/run', async (c) => {
    try {
      const body = await c.req.json();
      const result = await bank.runPayrollCycle(body.entityId, body.settlementMode, body.sessionKeyId, c.get('enterpriseSession'));
      return c.json(result, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  // Delaware AIC Zero-Human Entity Incorporation & Policy Controls
  app.post('/api/bank/entities', async (c) => {
    try {
      const body = await c.req.json();
      if (!body.legalName?.trim() || !body.sponsoringMember?.trim() || !body.managerAgentName?.trim()) {
        return c.json({ error: 'Legal name, sponsoring member, and manager agent name are required' }, 400);
      }
      const result = await bank.incorporateEntity({
        legalName: body.legalName,
        sponsoringMember: body.sponsoringMember,
        windDownBeneficiary: body.windDownBeneficiary || '0x71C7656EC7ab88b098defB751B7401B5f6d8976F',
        managerAgentName: body.managerAgentName,
        initialCapitalTusd8: Number(body.initialCapitalTusd8 || 10000),
        perTxLimitTusd8: Number(body.perTxLimitTusd8 || 1000),
        dailySpendLimitTusd8: Number(body.dailySpendLimitTusd8 || 3000),
        authSession: c.get('enterpriseSession'),
      });
      return c.json(result, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.patch('/api/bank/entities/:id/policy', async (c) => {
    try {
      const id = c.req.param('id');
      const body = await c.req.json();
      const entity = await bank.updateEntityPolicy(id, body, c.get('enterpriseSession'));
      return c.json({ entity }, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  return app;
}
