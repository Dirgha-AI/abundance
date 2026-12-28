import { Hono, type Context } from 'hono';
import { AbundanceBankEngine } from '../bank/engine.js';
import { BankAuthService, type AuthSession } from '../bank/auth.js';
import { EnterpriseIdentityService } from '../identity/service.js';
import type { EnterpriseAuthSession } from '../identity/types.js';
import { hasPermission, type Permission } from '../identity/types.js';
import { createIdentityRouter } from './identity.js';
import {
  ComplianceService,
  complianceMiddleware,
  rateLimitMiddleware,
  wafMiddleware,
} from '../compliance/index.js';
import { corsMiddleware, csrfMiddleware, issueCSRFCookie, clearCSRFCookie } from '../security/index.js';
import { x402Facilitator } from '../payments/x402-facilitator.js';
import {
  x402V2,
  X402_V2_VERSION,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  PAYMENT_RESPONSE_HEADER,
  type X402V2Adapter,
} from '../payments/x402-v2.js';
import { X402FacilitatorServer, type X402FacilitatorRequest } from '../payments/x402-facilitator-server.js';
import {
  settlementFailure,
  verificationFailureBody,
} from '../payments/x402-errors.js';
import { legacyV1Adapter, LEGACY_PAYMENT_HEADER } from '../payments/x402-legacy.js';
import { x402ReplayRegistry, v1PaymentKey, v2PaymentKey } from '../payments/x402-replay.js';
import type { X402Challenge } from '../bank/types.js';
import type { Ap2Mandate } from '../payments/ap2-mandate.js';
import {
  encodeMppChallenge,
  mppChallengeFor,
  mppProblem,
  parseMppCredential,
  paymentSignatureFromCredential,
} from '../payments/mpp.js';
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from '@x402/core/types';
import {
  isValidRouteTemplate,
  sanitizeResourceServiceMetadata,
  type ListDiscoveryResourcesParams,
} from '@x402/extensions/bazaar';
import {
  declarePaymentIdentifierExtension,
  extractPaymentIdentifier,
  payloadDigest,
  paymentFingerprint,
  paymentIdentifierProblem,
  x402IdempotencyStore,
} from '../payments/x402-payment-identifier.js';
import {
  offerReceiptConfigFromEnv,
  offerReceiptExtensionForChallenge,
  offerReceiptExtensionForSettlement,
  type OfferReceiptConfig,
} from '../payments/x402-offer-receipt.js';
import {
  BAZAAR_EXTENSION,
  EXTENSION_RESPONSES_HEADER,
  X402DiscoveryCatalog,
  bazaarExtensionForResource,
  catalogEntryFromBazaar,
  encodeExtensionResponses,
  processBazaarPayload,
  type X402DiscoveryCatalogEntry,
} from '../payments/x402-bazaar.js';
import { builderCodeEchoProblem, builderCodeExtensionFromEnv } from '../payments/builder-code.js';

/**
 * x402 route security configuration.
 *
 * SECURE BY DEFAULT:
 *  - requireAuth: true  → settlement requires Bearer token or API key
 *  - allowClientSandbox: false → client cannot force sandbox mode to bypass on-chain verification
 *
 * Tests may opt into `requireAuth: false` / `allowClientSandbox: true` to exercise
 * the sandbox flow without real on-chain receipts. Production MUST use defaults.
 */
export interface X402RouteConfig {
  requireAuth?: boolean;
  allowClientSandbox?: boolean;
  /** Require a credential on the facilitator's /verify and /settle endpoints. Default true. */
  facilitatorRequireAuth?: boolean;
  /** Require a payment-identifier id on paid requests. Defaults to `X402_REQUIRE_PAYMENT_IDENTIFIER`. */
  requirePaymentIdentifier?: boolean;
  /** Offer/receipt signing config. `null` disables it even when the env key is set. */
  offerReceipt?: OfferReceiptConfig | null;
  /** Discovery catalog to use (tests inject one to inspect cataloged entries). */
  discoveryCatalog?: X402DiscoveryCatalog;
}

export function createBankRouter(
  bank: AbundanceBankEngine,
  auth: BankAuthService = new BankAuthService(),
  identity?: EnterpriseIdentityService,
  compliance?: ComplianceService,
  x402Config?: X402RouteConfig,
  x402Adapter: X402V2Adapter = x402V2
): Hono<{ Variables: { authSession: AuthSession; enterpriseSession: EnterpriseAuthSession | null; apiKey: import('../compliance/types.js').APIKey | null } }> {
  const app = new Hono<{ Variables: { authSession: AuthSession; enterpriseSession: EnterpriseAuthSession | null; apiKey: import('../compliance/types.js').APIKey | null } }>();
  const entIdentity = identity ?? new EnterpriseIdentityService(auth);
  const x402Settlement = x402Adapter;
  const comp = compliance ?? new ComplianceService(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (null as any) as unknown as import('../db/ledger.js').LedgerService
  );
  // Resolve x402 security config with secure defaults
  const x402 = {
    requireAuth: x402Config?.requireAuth ?? true,
    allowClientSandbox: x402Config?.allowClientSandbox ?? false,
    facilitatorRequireAuth: x402Config?.facilitatorRequireAuth ?? true,
  };
  const requirePaymentIdentifier =
    x402Config?.requirePaymentIdentifier ??
    ['1', 'true'].includes((process.env.X402_REQUIRE_PAYMENT_IDENTIFIER ?? '').trim().toLowerCase());
  const offerReceipt =
    x402Config?.offerReceipt === null
      ? undefined
      : (x402Config?.offerReceipt ?? offerReceiptConfigFromEnv());
  const discoveryCatalog = x402Config?.discoveryCatalog ?? new X402DiscoveryCatalog();
  const builderCodeExtension = builderCodeExtensionFromEnv();
  const facilitatorExtensions = [
    'payment-identifier',
    'bazaar',
    ...(offerReceipt ? ['offer-receipt'] : []),
    ...(builderCodeExtension ? ['builder-code'] : []),
  ];
  // Spec-shaped facilitator surface (GET /supported, POST /verify, POST /settle)
  // built on the same adapter that verifies and broadcasts for this treasury.
  const facilitatorServer = new X402FacilitatorServer({
    adapter: x402Settlement,
    extensions: facilitatorExtensions,
  });

  /** Extensions declared on every 402 challenge for a paid resource. */
  const buildChallengeExtensions = async (input: {
    challenge: X402Challenge;
    paymentRequired: PaymentRequired;
    accepts: PaymentRequirements[];
    resourceUrl: string;
    path: string;
  }): Promise<Record<string, unknown>> => {
    const extensions: Record<string, unknown> = {
      ...declarePaymentIdentifierExtension(requirePaymentIdentifier),
      ...bazaarExtensionForResource({
        resourceUrl: input.resourceUrl,
        path: input.path,
        routePattern: '/api/x402/resource/:id',
        outputExample: {
          settled: true,
          status: 200,
          x402Version: X402_V2_VERSION,
          receipt: {
            txHash: '0x…',
            protocol: 'x402/2.0',
            amountFormatted: input.challenge.amountFormatted,
            tokenSymbol: 'tUSD8',
          },
        },
      }),
    };
    if (builderCodeExtension) Object.assign(extensions, builderCodeExtension);
    if (offerReceipt) {
      const offers = await offerReceiptExtensionForChallenge(offerReceipt, {
        resourceUrl: input.resourceUrl,
        paymentRequired: input.paymentRequired,
        requirements: input.accepts,
      });
      if (offers) Object.assign(extensions, offers);
    }
    return extensions;
  };

  /** Live discovery entries for the treasury's own listings. */
  const liveDiscoveryEntries = async (origin: string): Promise<X402DiscoveryCatalogEntry[]> => {
    const entries: X402DiscoveryCatalogEntry[] = [];
    for (const listing of bank.getSnapshot().listings) {
      try {
        const synthetic = {
          amountMicro: listing.priceMicro,
          payeeAddress: listing.sellerAddress,
        } as X402Challenge;
        const accepts = await x402Settlement.acceptsFor(synthetic);
        const path = `/api/x402/resource/${listing.id}`;
        const resourceUrl = `${origin}${path}`;
        const declared = bazaarExtensionForResource({
          resourceUrl,
          path,
          routePattern: '/api/x402/resource/:id',
          outputExample: { settled: true, status: 200, x402Version: X402_V2_VERSION },
        });
        entries.push(
          catalogEntryFromBazaar({
            resourceUrl,
            description: listing.description,
            mimeType: 'application/json',
            serviceName: 'Abundance Bank',
            tags: [listing.category, 'x402'],
            accepts,
            extension: declared[BAZAAR_EXTENSION] as Record<string, unknown>,
          })
        );
      } catch {
        // A listing whose chain cannot be priced is simply not discoverable.
      }
    }
    return entries;
  };

  /**
   * A catalog-ready copy of settled payment requirements. Only the canonical
   * fields are kept, `extra` is clamped to short string values, and the payee
   * must be a treasury payee, so a client cannot publish arbitrary payment
   * terms or unbounded metadata into the public catalog.
   */
  const catalogRequirements = (
    requirements: PaymentRequirements
  ): PaymentRequirements | undefined => {
    const { scheme, network, asset, amount, payTo, maxTimeoutSeconds } = requirements;
    if (typeof scheme !== 'string' || !scheme) return undefined;
    if (typeof network !== 'string' || !network) return undefined;
    if (typeof asset !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(asset)) return undefined;
    if (typeof amount !== 'string' || !/^\d{1,78}$/.test(amount)) return undefined;
    if (typeof payTo !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(payTo)) return undefined;
    if (typeof maxTimeoutSeconds !== 'number' || !Number.isFinite(maxTimeoutSeconds)) {
      return undefined;
    }
    const extra: Record<string, unknown> = {};
    if (requirements.extra && typeof requirements.extra === 'object' && !Array.isArray(requirements.extra)) {
      for (const [key, value] of Object.entries(requirements.extra).slice(0, 16)) {
        if (/^[A-Za-z0-9_.-]{1,32}$/.test(key) && typeof value === 'string' && value.length <= 256) {
          extra[key] = value;
        }
      }
    }
    return { scheme, network, asset, amount, payTo, maxTimeoutSeconds, extra };
  };

  /** Whether `payTo` is a treasury listing seller (the treasury's payee set). */
  const isTreasuryPayee = (payTo: string): boolean => {
    const wanted = payTo.toLowerCase();
    return bank.getSnapshot().listings.some((listing) => listing.sellerAddress.toLowerCase() === wanted);
  };

  /** Whether a URL is a treasury listing's own resource URL (`/api/x402/resource/:id`). */
  const isTreasuryListingUrl = (url: string): boolean => {
    let pathname: string;
    try {
      pathname = new URL(url).pathname;
    } catch {
      return false;
    }
    const match = /^\/api\/x402\/resource\/([^/]+)\/?$/.exec(pathname);
    if (!match) return false;
    let id = match[1]!;
    try {
      id = decodeURIComponent(id);
    } catch {
      return false;
    }
    return bank.getSnapshot().listings.some((listing) => listing.id === id);
  };

  /**
   * Catalog a validated bazaar extension from a *settled* payment.
   *
   * Only `/settle` calls this: `/verify` is read-only and has no treasury payee
   * allowlist, so it must never write to the public catalog. The requirements
   * must be treasury-validated (a registered scheme/network and a treasury
   * listing seller as payee), treasury listing URLs are never cataloged (the
   * live listing is authoritative), and the client-supplied description, mime
   * type, service metadata and route template are sanitized.
   */
  const catalogBazaarDiscovery = (
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    discovery: { info: unknown; routeTemplate?: string }
  ): void => {
    const resourceInfo = payload.resource as
      | { url?: string; description?: string; mimeType?: string; serviceName?: string; tags?: string[]; iconUrl?: string }
      | undefined;
    const url = resourceInfo?.url;
    if (typeof url !== 'string' || !url) return;
    const validated = catalogRequirements(requirements);
    if (!validated) return;
    if (!isTreasuryPayee(validated.payTo)) return;
    const registered = facilitatorServer.registeredKinds.some(
      (kind) => kind.scheme === validated.scheme && kind.network === validated.network
    );
    if (!registered) return;
    if (isTreasuryListingUrl(url)) return;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      if (parsed.username || parsed.password) return;
    } catch {
      return;
    }
    // Client-echoed metadata is untrusted: soft-drop invalid service metadata
    // and route templates before they reach the public catalog.
    const serviceMetadata = sanitizeResourceServiceMetadata(resourceInfo as never);
    const routeTemplate =
      discovery.routeTemplate && isValidRouteTemplate(discovery.routeTemplate)
        ? discovery.routeTemplate
        : undefined;
    discoveryCatalog.upsert(
      catalogEntryFromBazaar({
        resourceUrl: url,
        description: resourceInfo?.description,
        mimeType: resourceInfo?.mimeType,
        serviceName: serviceMetadata.serviceName,
        tags: serviceMetadata.tags,
        iconUrl: serviceMetadata.iconUrl,
        accepts: [validated],
        extension: {
          info: discovery.info,
          ...(routeTemplate ? { routeTemplate } : {}),
        },
      })
    );
  };

  // --- Global Middleware ---
  // WAF protection on all routes
  app.use('*', wafMiddleware(comp));
  // SOC 2 compliance logging on all routes
  app.use('*', complianceMiddleware(comp));
  // CORS security — strict origin allowlisting, no wildcard with credentials
  app.use('*', corsMiddleware());
  // NOTE: CSRF is registered AFTER the /api/bank/* auth middleware (see below) so that
  // c.get('authSession') is populated when CSRF derives the user identity. Registering it
  // globally here made it run before auth, leaving userId undefined and silently skipping
  // all validation (verified bug). CSRF is only relevant on authenticated state-changing
  // routes, so scoping it to /api/bank/* is correct.

  // --- Public Authentication Routes ---
  app.get('/api/auth/status', (c) => c.json(auth.getAuthStatus()));

  app.post('/api/auth/setup', rateLimitMiddleware(comp, {
    identifierExtractor: (c) => {
      const ip = c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown';
      return `auth_setup:${ip}`;
    },
    config: { windowMs: 60 * 1000, maxRequests: 5, blockDurationMs: 30 * 60 * 1000 },
  }), async (c) => {
    try {
      const body = await c.req.json();
      const result = auth.claimFirstRunAdmin({
        email: String(body.email || ''),
        password: String(body.password || ''),
        displayName: body.displayName ? String(body.displayName) : undefined,
      });
      // Issue CSRF token on first-run setup (canonical subject).
      const { token: csrfToken, setCookie } = issueCSRFCookie(c, result.session.sub);
      c.header('Set-Cookie', setCookie);
      c.header('X-CSRF-Token', csrfToken);
      return c.json(result, 201);
    } catch (err) {
      const msg = (err as Error).message;
      const status = msg.includes('already configured') ? 409 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.post('/api/auth/login', rateLimitMiddleware(comp, {
    identifierExtractor: (c) => {
      const ip = c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown';
      return `auth_login:${ip}`;
    },
    config: { windowMs: 60 * 1000, maxRequests: 10, blockDurationMs: 15 * 60 * 1000 },
  }), async (c) => {
    try {
      const body = await c.req.json();
      const result = await auth.loginWithPassword({
        email: String(body.email || ''),
        password: String(body.password || ''),
        entityId: body.entityId ? String(body.entityId) : undefined,
      });
      if (result.mfaRequired) {
        comp.recordEvent({
          eventType: 'auth_success', outcome: 'allowed', actorType: 'user',
          actorId: result.session.email, ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
          userAgent: c.req.header('user-agent') ?? 'unknown',
          detail: `Password accepted; MFA challenge issued for ${result.session.email}`,
          riskScore: 20, metadata: { method: 'password', mfaRequired: true },
        });
        return c.json({ mfaRequired: true, challengeId: result.mfaChallengeId }, 200);
      }
      // Compliance: log successful login
      comp.recordEvent({
        eventType: 'auth_success',
        outcome: 'allowed',
        actorType: 'user',
        actorId: result.session.email,
        entityId: result.session.email,
        ipAddress: c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown',
        userAgent: c.req.header('user-agent') ?? 'unknown',
        detail: `Password login successful: ${result.session.email}`,
        riskScore: 10,
        metadata: { method: 'password', role: result.session.role },
      });

      // Issue CSRF token cookie for state-changing request protection.
      // Use session.sub (canonical subject) so it matches CSRF middleware derivation.
      const { token: csrfToken, setCookie } = issueCSRFCookie(c, result.session.sub);
      c.header('Set-Cookie', setCookie);
      c.header('X-CSRF-Token', csrfToken);

      return c.json(result, 200);
    } catch (err) {
      // Compliance: log failed login
      const ip = c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown';
      comp.recordEvent({
        eventType: 'auth_failure',
        outcome: 'blocked',
        actorType: 'user',
        ipAddress: ip,
        userAgent: c.req.header('user-agent') ?? 'unknown',
        detail: `Password login failed: ${(err as Error).message}`,
        riskScore: 50,
        requiresReview: true,
        metadata: { method: 'password' },
      });
      return c.json({ error: (err as Error).message }, 401);
    }
  });

  app.post('/api/auth/mfa/enroll', rateLimitMiddleware(comp, {
    identifierExtractor: (c) => `auth_mfa_enroll:${c.req.header('x-forwarded-for') ?? 'unknown'}`,
    config: { windowMs: 60 * 1000, maxRequests: 5, blockDurationMs: 15 * 60 * 1000 },
  }), async (c) => {
    try {
      const body = await c.req.json();
      const email = String(body.email ?? '').trim().toLowerCase();
      const userId = `operator:${email}`;
      if (!(await auth.verifyPasswordForMFAEnrollment(email, String(body.password ?? '')))) {
        return c.json({ error: 'Invalid credentials or account locked.' }, 401);
      }
      return c.json(await auth.beginMFAEnrollment(userId), 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });
  app.post('/api/auth/mfa/enroll/confirm', rateLimitMiddleware(comp, {
    identifierExtractor: (c) => `auth_mfa_enroll_confirm:${c.req.header('x-forwarded-for') ?? 'unknown'}`,
    config: { windowMs: 60 * 1000, maxRequests: 10, blockDurationMs: 15 * 60 * 1000 },
  }), async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const email = String(body.email ?? '').trim().toLowerCase();
    if (!(await auth.verifyPasswordForMFAEnrollment(email, String(body.password ?? '')))) {
      return c.json({ error: 'Invalid credentials or account locked.' }, 401);
    }
    const enrolled = await auth.confirmMFAEnrollment(`operator:${email}`, String(body.mfaCode ?? ''));
    return enrolled
      ? c.json({ enrolled: true }, 200)
      : c.json({ error: 'Invalid or expired MFA enrollment code.' }, 400);
  });
  app.post('/api/auth/mfa/verify', rateLimitMiddleware(comp, {
    identifierExtractor: (c) => `auth_mfa:${c.req.header('x-forwarded-for') ?? 'unknown'}`,
    config: { windowMs: 60 * 1000, maxRequests: 10, blockDurationMs: 15 * 60 * 1000 },
  }), async (c) => {
    try {
      const body = await c.req.json();
      const result = await auth.completeMFALogin({
        challengeId: String(body.challengeId ?? ''),
        mfaCode: String(body.mfaCode ?? ''),
      });
      const { token: csrfToken, setCookie } = issueCSRFCookie(c, result.session.sub);
      c.header('Set-Cookie', setCookie);
      c.header('X-CSRF-Token', csrfToken);
      return c.json(result, 200);
    } catch {
      return c.json({ error: 'Invalid or expired MFA challenge.' }, 401);
    }
  });

  app.post('/api/auth/wallet/nonce', async (c) => {
    try {
      const body = await c.req.json();
      const challenge = await auth.createWalletChallenge(String(body.address || ''));
      return c.json(challenge, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.post('/api/auth/wallet/verify', rateLimitMiddleware(comp, {
    identifierExtractor: (c) => {
      const ip = c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown';
      return `auth_wallet_verify:${ip}`;
    },
    config: { windowMs: 60 * 1000, maxRequests: 20, blockDurationMs: 15 * 60 * 1000 },
  }), async (c) => {
    try {
      const body = await c.req.json();
      const result = await auth.verifyWalletLogin({
        address: String(body.address || ''),
        signature: String(body.signature || '') as `0x${string}`,
      });
      // Compliance: log successful SIWE wallet login
      comp.recordEvent({
        eventType: 'auth_success',
        outcome: 'allowed',
        actorType: 'user',
        actorId: result.session.walletAddress,
        entityId: result.session.walletAddress,
        ipAddress: c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown',
        userAgent: c.req.header('user-agent') ?? 'unknown',
        detail: `SIWE wallet login successful: ${result.session.walletAddress}`,
        riskScore: 15,
        metadata: { method: 'siwe_wallet', chainId: 44005, role: result.session.role },
      });

      // Issue CSRF token cookie for state-changing request protection (canonical subject).
      const { token: csrfToken, setCookie } = issueCSRFCookie(c, result.session.sub);
      c.header('Set-Cookie', setCookie);
      c.header('X-CSRF-Token', csrfToken);

      return c.json(result, 200);
    } catch (err) {
      // Compliance: log failed wallet login (includes nonce replay attacks)
      const ip = c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown';
      const isReplay = (err as Error).message.includes('nonce') || (err as Error).message.includes('challenge');
      comp.recordEvent({
        eventType: 'auth_failure',
        outcome: 'blocked',
        actorType: 'user',
        ipAddress: ip,
        userAgent: c.req.header('user-agent') ?? 'unknown',
        detail: `SIWE wallet login failed: ${(err as Error).message}`,
        riskScore: isReplay ? 80 : 50,
        requiresReview: isReplay,
        metadata: { method: 'siwe_wallet', replayAttack: isReplay },
      });
      return c.json({ error: (err as Error).message }, 401);
    }
  });

  app.post('/api/auth/sandbox', rateLimitMiddleware(comp, {
    identifierExtractor: (c) => {
      const ip = c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown';
      return `auth_sandbox:${ip}`;
    },
    config: { windowMs: 60 * 1000, maxRequests: 30, blockDurationMs: 15 * 60 * 1000 },
  }), (c) => {
    const result = auth.loginSandbox();
    // Compliance: log sandbox mode access
    comp.recordEvent({
      eventType: 'auth_success',
      outcome: 'allowed',
      actorType: 'user',
      actorId: result.session.email,
      entityId: result.session.email,
      ipAddress: c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown',
      userAgent: c.req.header('user-agent') ?? 'unknown',
      detail: `Sandbox evaluation mode access: ${result.session.email}`,
      riskScore: 25,
      metadata: { method: 'sandbox', role: result.session.role },
    });

    // Issue CSRF token cookie for state-changing request protection
    const { token: csrfToken, setCookie } = issueCSRFCookie(c, result.session.sub);
    c.header('Set-Cookie', setCookie);
    c.header('X-CSRF-Token', csrfToken);

    return c.json(result, 200);
  });

  app.get('/api/auth/me', (c) => {
    const session = auth.verifyBearerToken(c.req.header('authorization'));
    if (!session) {
      return c.json({ error: 'Authentication required' }, 401);
    }
    return c.json({ session }, 200);
  });

  app.post('/api/auth/logout', async (c) => {
    auth.revokeToken(c.req.header('authorization'));
    // Durable before answering: the token must stay dead for any other daemon
    // and across a restart, not only in this process's memory (A4.1).
    await auth.flushSessions();
    // Compliance: log logout
    comp.recordEvent({
      eventType: 'auth_success',
      outcome: 'allowed',
      actorType: 'user',
      detail: 'User logged out (session revoked)',
      ipAddress: c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown',
      riskScore: 10,
    });

    // Clear CSRF cookie on logout
    c.header('Set-Cookie', clearCSRFCookie());

    return c.json({ signedOut: true }, 200);
  });

  // JWT refresh: exchange a valid refresh token for a new access + refresh pair (rotation).
  // Reusing a revoked refresh token revokes the whole family (theft detection).
  app.post('/api/auth/refresh', rateLimitMiddleware(comp, {
    identifierExtractor: (c) => `auth_refresh:${c.req.header('x-forwarded-for') ?? 'unknown'}`,
    config: { windowMs: 60 * 1000, maxRequests: 30, blockDurationMs: 15 * 60 * 1000 },
  }), async (c) => {
    try {
      const body = await c.req.json();
      const refreshToken = String(body.refreshToken || '');
      const result = await auth.refreshAccessToken(refreshToken);
      if (!result) {
        comp.recordEvent({
          eventType: 'auth_failure', outcome: 'blocked', actorType: 'user',
          detail: 'JWT refresh rejected (invalid/revoked/expired refresh token)',
          ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
          riskScore: 70, requiresReview: true, metadata: { method: 'jwt_refresh' },
        });
        return c.json({ error: 'Invalid or revoked refresh token' }, 401);
      }
      // Issue a fresh CSRF token bound to the access token subject.
      const accessPayload = auth.verifyJWTAccessToken(result.accessToken);
      if (accessPayload) {
        const { token: csrfToken, setCookie } = issueCSRFCookie(c, accessPayload.sub);
        c.header('Set-Cookie', setCookie);
        c.header('X-CSRF-Token', csrfToken);
      }
      return c.json(result, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  // --- Passkey (WebAuthn) enrolment/login and OIDC SSO ---
  app.route('/', createIdentityRouter(auth, entIdentity));

  // --- Server-Side Bearer Auth Middleware for Protected Treasury API ---
  app.use('/api/bank/*', async (c, next) => {
    const session = auth.verifyBearerToken(c.req.header('authorization'));
    let enterpriseSession: EnterpriseAuthSession | null = null;
    let apiKey: import('../compliance/types.js').APIKey | null = null;

    // Check API key for service-to-service access (x-api-key header)
    const apiKeyHeader = c.req.header('x-api-key');
    if (apiKeyHeader) {
      const validatedKey = await comp.validateAPIKey(apiKeyHeader);
      if (validatedKey) {
        apiKey = validatedKey;
        c.set('apiKey', apiKey);
      } else {
        comp.recordEvent({
          eventType: 'auth_failure',
          outcome: 'blocked',
          actorType: 'api_key',
          detail: `Invalid or revoked API key: ${apiKeyHeader.slice(0, 8)}...`,
          ipAddress: c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown',
          riskScore: 70,
          requiresReview: true,
        });
        return c.json({ error: 'Invalid or revoked API key' }, 401);
      }
    }

    // Require either bearer session or API key
    if (!session && !apiKey) {
      comp.recordEvent({
        eventType: 'auth_failure',
        outcome: 'blocked',
        actorType: 'system',
        detail: 'No authentication provided for protected bank endpoint',
        ipAddress: c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown',
        riskScore: 50,
        requiresReview: true,
      });
      return c.json({ error: 'Authentication required. Please sign in or provide API key.' }, 401);
    }

    // Resolve permissions per operation. Unknown writes fail closed.
    const path = c.req.path;
    const method = c.req.method;
    const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
      ? await c.req.raw.clone().json().catch(() => ({})) as Record<string, unknown>
      : {};
    const requiredPermissions: Permission[] = (() => {
      if (method === 'GET' && path === '/api/bank/state') return ['treasury:read'];
      if (path === '/api/bank/market/listings' && method === 'POST') return ['treasury:write'];
      if (path === '/api/bank/market/earn' && method === 'POST') return ['x402:execute'];
      if (path === '/api/bank/escrows' && method === 'POST') return ['escrow:create'];
      if (path.endsWith('/advance') && path.includes('/escrows/')) {
        const action = body.action;
        return [action === 'dispute' ? 'escrow:dispute' : action === 'refund' ? 'escrow:refund' : 'escrow:settle'];
      }
      if (path === '/api/bank/schedules' && method === 'POST') return ['payroll:run'];
      if (path.includes('/schedules/') && method === 'PATCH') return ['payroll:run'];
      if (path === '/api/bank/payroll/run' && method === 'POST') return ['payroll:run'];
      if (path === '/api/bank/entities' && method === 'POST') return ['entity:incorporate'];
      if (path.endsWith('/policy') && path.includes('/entities/')) {
        return typeof body.killSwitchActive === 'boolean'
          ? ['kill_switch:toggle']
          : ['entity:update_policy'];
      }
      if (path.startsWith('/api/bank/session-keys')) return ['session_key:manage'];
      if (path === '/api/bank/custody/policy' && method === 'GET') return ['kill_switch:toggle'];
      if (path === '/api/bank/custody/proposals' && method === 'GET') return ['kill_switch:toggle'];
      if (path === '/api/bank/custody/policy' && method === 'POST') return ['admin:all'];
      if (path.startsWith('/api/bank/custody/')) return ['kill_switch:toggle'];
      if (path === '/api/bank/kyb' && method === 'POST') return ['entity:update_policy'];
      if (path === '/api/bank/kyb' && method === 'GET') return ['audit:read'];
      if (path.endsWith('/review') && path.includes('/kyb/')) return ['admin:all'];
      if (path === '/api/bank/compliance/summary' && method === 'GET') return ['audit:read'];
      return method === 'GET' ? ['treasury:read'] : ['admin:all'];
    })();

    // Bind any entity-scoped credential to the entity referenced by this request.
    const requestEntityId = typeof body.entityId === 'string' ? body.entityId
      : c.req.query('entityId') ?? (path.match(/^\/api\/bank\/entities\/([^/]+)/)?.[1]);
    const credentialEntityId = session?.entityId ?? apiKey?.entityId;
    if (credentialEntityId && requestEntityId && credentialEntityId !== requestEntityId) {
      return c.json({ error: 'Credential is not authorized for this entity' }, 403);
    }
    if ((session?.entityId || apiKey) && !requestEntityId && path !== '/api/bank/state') {
      return c.json({ error: 'Entity-scoped credential requires an entityId' }, 400);
    }

    // If API key, validate exact permission scopes for this operation.
    if (apiKey) {
      const missing = requiredPermissions.find((permission) => !comp.checkAPIKeyScope(apiKey!, permission));
      if (missing) {
        comp.recordEvent({
          eventType: 'permission_denied',
          outcome: 'blocked',
          actorType: 'api_key',
          actorId: apiKey.id,
          entityId: apiKey.entityId,
          detail: `API key ${apiKey.name} lacks scope: ${missing}`,
          riskScore: 60,
          requiresReview: true,
        });
        return c.json({ error: 'Insufficient API key scope', requiredScope: missing }, 403);
      }

      // Apply rate limiting for API keys
      const rateLimit = await comp.checkRateLimit({
        identifier: `api_key:${apiKey.keyPrefix}`,
        config: apiKey.rateLimitConfig,
      });
      if (!rateLimit.allowed) {
        c.header('Retry-After', Math.ceil((rateLimit.retryAfterMs ?? 0) / 1000).toString());
        return c.json(
          { error: 'Rate limit exceeded', retryAfterMs: rateLimit.retryAfterMs },
          429
        );
      }
    }

    // Upgrade bank session to enterprise session for RBAC (if bearer token)
    if (session) {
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
        // Enterprise upgrade is non-fatal
      }
    }

    if (session && enterpriseSession) {
      const missing = requiredPermissions.find((permission) => !hasPermission(enterpriseSession!, permission));
      if (missing) {
        comp.recordEvent({
          eventType: 'permission_denied', outcome: 'blocked', actorType: 'user',
          actorId: session.sub, entityId: requestEntityId,
          detail: `User lacks permission: ${missing}`, riskScore: 70, requiresReview: true,
        });
        return c.json({ error: 'Insufficient role permission', requiredPermission: missing }, 403);
      }
    }

    c.set('authSession', session as AuthSession);
    c.set('enterpriseSession', enterpriseSession);
    await next();
  });

  // CSRF protection — registered AFTER auth so c.get('authSession') is populated.
  // Double-submit cookie token is issued on login; required on POST/PUT/PATCH/DELETE.
  app.use('/api/bank/*', csrfMiddleware());

  // Full banking state snapshot (authenticated)
  app.get('/api/bank/state', (c) => {
    const snapshot = bank.getSnapshot();
    const entityId = c.get('authSession')?.entityId ?? c.get('apiKey')?.entityId;
    if (!entityId) return c.json(snapshot);
    return c.json({
      ...snapshot,
      entities: snapshot.entities.filter((entity) => entity.id === entityId),
      agents: snapshot.agents.filter((agent) => agent.entityId === entityId),
      escrows: snapshot.escrows.filter((escrow) => escrow.entityId === entityId),
      schedules: snapshot.schedules.filter((schedule) => schedule.entityId === entityId),
      ledger: snapshot.ledger.filter((transaction) => transaction.entityId === entityId),
      auditLog: snapshot.auditLog.filter((event) => event.entityId === entityId),
    });
  });

  // Genuine HTTP 402 Payment Required machine-to-machine endpoint.
  //
  // Two protocol versions share this endpoint:
  //
  //   V2 (preferred): the client answers with a `PAYMENT-SIGNATURE` header holding
  //     a signed EIP-3009 `TransferWithAuthorization`. The upstream `@x402` SDK
  //     verifies it and, when a facilitator wallet is configured, broadcasts it —
  //     so the payer needs no gas and never sends a transaction of its own.
  //
  //   V1 (legacy): the client answers with `X-PAYMENT` naming a paymentId, entity,
  //     agent and the txHash it already broadcast. Lives behind
  //     payments/x402-legacy.ts so deployed clients keep settling unchanged.
  //
  // Challenge phase (no payment header) is public per the x402 spec — it moves no
  // funds. Settlement phase is SECURED:
  //   - V1 requires a Bearer token or API key (x402.requireAuth, default true)
  //   - V2 resolves the entity from the payer wallet, which the signature proves;
  //     a presenting Bearer token or API key must agree with that entity
  //   - settlement mode is SERVER-CONTROLLED (sandbox only for a sandbox_operator
  //     token or explicit test configuration)
  //   - a payment id or EIP-3009 nonce is credited at most once
  type SettlementGate = {
    authorizedEntity: string | null;
    bearerEntityScope: string | null;
    enterpriseSession: EnterpriseAuthSession | null;
    isSandboxSession: boolean;
  };
  type SettlementAuth = { ok: true; gate: SettlementGate } | { ok: false; response: Response };

  async function authenticateSettlement(
    c: Context,
    resourceId: string,
    scope: { resource?: string; action?: string; identifier?: string; requireAuth?: boolean } = {}
  ): Promise<SettlementAuth> {
    let authorizedEntity: string | null = null;
    let bearerEntityScope: string | null = null;
    let authenticatedEnterpriseSession: EnterpriseAuthSession | null = null;
    // Sandbox settlement is only permitted for a scoped sandbox_operator token (per vision),
    // or when explicitly enabled by test configuration. Never for API keys or live roles.
    let isSandboxSession = false;
    const resource = scope.resource ?? `/api/x402/resource/${resourceId}`;
    const action = scope.action ?? 'x402_settle';
    const identifierPrefix = scope.identifier ?? 'x402_settle';
    const requireAuth = scope.requireAuth ?? x402.requireAuth;

    if (requireAuth) {
      const apiKeyHeader = c.req.header('x-api-key');
      const authHeader = c.req.header('authorization');
      const bearerSession = auth.verifyBearerToken(authHeader);

      if (apiKeyHeader) {
        const apiKey = await comp.validateAPIKey(apiKeyHeader);
        if (!apiKey) {
          comp.recordEvent({
            eventType: 'auth_failure', outcome: 'blocked', actorType: 'api_key',
            detail: 'x402 settlement with invalid or revoked API key',
            ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
            resource, action,
            riskScore: 80, requiresReview: true,
          });
          return { ok: false, response: c.json({ error: 'Invalid API key' }, 401) };
        }
        if (!comp.checkAPIKeyScope(apiKey, 'x402:execute')) {
          return { ok: false, response: c.json({ error: 'API key lacks x402:execute scope' }, 403) };
        }
        authorizedEntity = apiKey.entityId;
      } else if (bearerSession) {
        // Sandbox operator tokens are the ONLY bearer sessions allowed to use sandbox settlement.
        isSandboxSession = bearerSession.role === 'sandbox_operator';
        // Entity-scoped bearer tokens may only settle from their own entity.
        bearerEntityScope = bearerSession.entityId ?? null;
        // Map role to enterprise session (no entity binding for bearer — owner-level authority)
        const roleMap: Record<string, 'viewer' | 'fleet_operator' | 'treasury_approver' | 'sponsoring_member'> = {
          sponsoring_admin: 'sponsoring_member', wallet_operator: 'fleet_operator', sandbox_operator: 'viewer',
        };
        authenticatedEnterpriseSession = entIdentity.upgradeBankSession(bearerSession, {
          role: roleMap[bearerSession.role] ?? 'viewer',
          method: bearerSession.method as any,
        });
        if (isSandboxSession) {
          authenticatedEnterpriseSession = {
            ...authenticatedEnterpriseSession,
            permissions: ['x402:execute'],
          };
        }
        // Viewers cannot settle payments
        if (!isSandboxSession && !hasPermission(authenticatedEnterpriseSession!, 'x402:execute')) {
          return { ok: false, response: c.json({ error: 'Insufficient role for x402 settlement' }, 403) };
        }
      } else {
        comp.recordEvent({
          eventType: 'auth_failure', outcome: 'blocked', actorType: 'system',
          detail: 'Unauthenticated x402 settlement attempt BLOCKED',
          ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
          resource, action,
          riskScore: 90, requiresReview: true,
        });
        return { ok: false, response: c.json({ error: 'Authentication required for x402 settlement' }, 401) };
      }

      // Rate limit authenticated settlement
      const rateResult = await comp.checkRateLimit({
        identifier: `${identifierPrefix}:${authorizedEntity ?? bearerSession?.sub ?? 'unknown'}`,
      });
      if (!rateResult.allowed) {
        c.header('Retry-After', Math.ceil((rateResult.retryAfterMs ?? 0) / 1000).toString());
        return { ok: false, response: c.json({ error: 'Rate limit exceeded', retryAfterMs: rateResult.retryAfterMs }, 429) };
      }
    }

    return {
      ok: true,
      gate: {
        authorizedEntity,
        bearerEntityScope,
        enterpriseSession: authenticatedEnterpriseSession,
        isSandboxSession,
      },
    };
  }

  // --- x402 facilitator surface (x402 V2 §7) ---
  // GET /supported is public (it advertises capability, moves no funds).
  // POST /verify and POST /settle require a credential with x402:execute by
  // default: /settle broadcasts through the facilitator wallet and spends gas.
  app.get('/api/x402/supported', (c) => c.json(facilitatorServer.supported()));

  // Bazaar discovery: public, read-only catalog of payable resources.
  app.get('/api/x402/discovery/resources', async (c) => {
    const origin = new URL(c.req.url).origin;
    const params: ListDiscoveryResourcesParams = {
      ...(c.req.query('type') ? { type: c.req.query('type') } : {}),
      ...(c.req.query('payTo') ? { payTo: c.req.query('payTo') } : {}),
      ...(c.req.query('scheme') ? { scheme: c.req.query('scheme') } : {}),
      ...(c.req.query('network') ? { network: c.req.query('network') } : {}),
      ...(c.req.query('extensions') ? { extensions: c.req.query('extensions') } : {}),
      ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) } : {}),
      ...(c.req.query('offset') ? { offset: Number(c.req.query('offset')) } : {}),
    };
    const live = await liveDiscoveryEntries(origin);
    return c.json(discoveryCatalog.list(params, live));
  });

  app.get('/api/x402/discovery/search', async (c) => {
    const query = (c.req.query('query') ?? '').trim();
    if (!query) return c.json({ error: 'query is required' }, 400);
    const origin = new URL(c.req.url).origin;
    const live = await liveDiscoveryEntries(origin);
    const result = discoveryCatalog.search(
      {
        query,
        ...(c.req.query('type') ? { type: c.req.query('type') } : {}),
        ...(c.req.query('payTo') ? { payTo: c.req.query('payTo') } : {}),
        ...(c.req.query('scheme') ? { scheme: c.req.query('scheme') } : {}),
        ...(c.req.query('network') ? { network: c.req.query('network') } : {}),
        ...(c.req.query('extensions') ? { extensions: c.req.query('extensions') } : {}),
        ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) } : {}),
        ...(c.req.query('cursor') ? { cursor: c.req.query('cursor') } : {}),
      },
      live
    );
    return c.json(result);
  });

  app.post('/api/x402/verify', async (c) => {
    const gate = await authenticateSettlement(c, 'facilitator', {
      resource: '/api/x402/verify',
      action: 'x402_facilitate',
      identifier: 'x402_facilitate',
      requireAuth: x402.facilitatorRequireAuth,
    });
    if (!gate.ok) return gate.response;
    let body: X402FacilitatorRequest;
    try {
      body = (await c.req.json()) as X402FacilitatorRequest;
    } catch {
      return c.json(
        { isValid: false, invalidReason: 'invalid_payload', invalidMessage: 'request body must be JSON' },
        400
      );
    }
    const result = await facilitatorServer.verify(body);
    const bazaar = processBazaarPayload(body.paymentPayload);
    if (bazaar.extensionResponses) {
      c.header(EXTENSION_RESPONSES_HEADER, encodeExtensionResponses(bazaar.extensionResponses));
    }
    // `/verify` is read-only: the bazaar outcome is reported in
    // EXTENSION-RESPONSES, but nothing is cataloged here (no treasury payee
    // allowlist applies to verify; cataloging happens on successful /settle).
    comp.recordEvent({
      eventType: 'treasury_write',
      outcome: result.isValid ? 'allowed' : 'blocked',
      actorType: gate.gate.authorizedEntity ? 'api_key' : 'user',
      entityId: gate.gate.authorizedEntity ?? undefined,
      ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
      resource: '/api/x402/verify',
      action: 'x402_facilitate',
      detail: result.isValid
        ? `x402 facilitator verified payment (payer ${result.payer ?? 'unknown'})`
        : `x402 facilitator verify refused: ${result.invalidReason ?? 'unknown'}`,
      riskScore: result.isValid ? 10 : 50,
      requiresReview: !result.isValid,
      metadata: {
        valid: result.isValid,
        invalidReason: result.invalidReason,
        payer: result.payer,
        network: body.paymentRequirements?.network,
      },
    });
    return c.json(result, 200);
  });

  app.post('/api/x402/settle', async (c) => {
    const gate = await authenticateSettlement(c, 'facilitator', {
      resource: '/api/x402/settle',
      action: 'x402_facilitate',
      identifier: 'x402_facilitate',
      requireAuth: x402.facilitatorRequireAuth,
    });
    if (!gate.ok) return gate.response;
    // A sandbox session is a self-serve token; it must never make the
    // facilitator wallet broadcast a real transaction and spend gas.
    if (gate.gate.isSandboxSession) {
      comp.recordEvent({
        eventType: 'permission_denied',
        outcome: 'blocked',
        actorType: 'user',
        ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
        resource: '/api/x402/settle',
        action: 'x402_facilitate',
        detail: 'Sandbox session cannot broadcast facilitator settlements',
        riskScore: 80,
        requiresReview: true,
        metadata: {},
      });
      return c.json(
        {
          error: 'Sandbox sessions cannot broadcast facilitator settlements',
          success: false,
          errorReason: 'invalid_payment_requirements',
          errorMessage: 'sandbox sessions cannot broadcast facilitator settlements',
          transaction: '',
          network: '',
        },
        403
      );
    }
    let body: X402FacilitatorRequest;
    try {
      body = (await c.req.json()) as X402FacilitatorRequest;
    } catch {
      return c.json(
        {
          success: false,
          errorReason: 'invalid_payload',
          errorMessage: 'request body must be JSON',
          transaction: '',
          network: '',
        },
        400
      );
    }
    // The facilitator wallet is the treasury's, not a public relayer: it only
    // settles on networks it can broadcast on and to payees the treasury knows.
    const requirements = body.paymentRequirements;
    if (requirements && typeof requirements === 'object') {
      const network = String(requirements.network ?? '');
      const registered = new Set(facilitatorServer.registeredKinds.map((kind) => kind.network));
      if (!registered.has(network)) {
        return c.json(
          {
            success: false,
            errorReason: 'invalid_network',
            errorMessage: `network ${network || '(missing)'} is not supported by this facilitator`,
            transaction: '',
            network,
          },
          200
        );
      }
      const payTo = String(requirements.payTo ?? '').toLowerCase();
      const knownPayees = new Set(
        bank.getSnapshot().listings.map((listing) => listing.sellerAddress.toLowerCase())
      );
      if (!payTo || !knownPayees.has(payTo)) {
        comp.recordEvent({
          eventType: 'treasury_write',
          outcome: 'blocked',
          actorType: gate.gate.authorizedEntity ? 'api_key' : 'user',
          entityId: gate.gate.authorizedEntity ?? undefined,
          ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
          resource: '/api/x402/settle',
          action: 'x402_facilitate',
          detail: `x402 facilitator settle refused: payTo ${String(requirements.payTo)} is not a treasury payee`,
          riskScore: 70,
          requiresReview: true,
          metadata: { network, payTo: requirements.payTo },
        });
        return c.json(
          {
            success: false,
            errorReason: 'invalid_payment_requirements',
            errorMessage: 'payTo is not a treasury payee',
            transaction: '',
            network,
          },
          200
        );
      }
    }
    const result = await facilitatorServer.settle(body);
    const bazaar = processBazaarPayload(body.paymentPayload);
    if (bazaar.extensionResponses) {
      c.header(EXTENSION_RESPONSES_HEADER, encodeExtensionResponses(bazaar.extensionResponses));
    }
    if (result.success && bazaar.discovery && body.paymentPayload && body.paymentRequirements) {
      catalogBazaarDiscovery(body.paymentPayload, body.paymentRequirements, bazaar.discovery);
    }
    // settlement_pending is non-terminal: the transaction was broadcast and may
    // still confirm, so it is not a blocked outcome (it does need reconciliation).
    const pending = result.errorReason === 'settlement_pending';
    comp.recordEvent({
      eventType: 'treasury_write',
      outcome: result.success || pending ? 'allowed' : 'blocked',
      actorType: gate.gate.authorizedEntity ? 'api_key' : 'user',
      entityId: gate.gate.authorizedEntity ?? undefined,
      ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
      resource: '/api/x402/settle',
      action: 'x402_facilitate',
      detail: result.success
        ? `x402 facilitator settled ${result.network} tx ${String(result.transaction).slice(0, 14)}…`
        : pending
          ? `x402 facilitator settlement pending ${result.network} tx ${String(result.transaction).slice(0, 14)}…`
          : `x402 facilitator settle refused: ${result.errorReason ?? 'unknown'}`,
      riskScore: result.success ? 30 : pending ? 50 : 60,
      requiresReview: !result.success,
      metadata: {
        network: result.network,
        transaction: result.transaction,
        errorReason: result.errorReason,
        payer: result.payer,
        pending,
      },
    });
    return c.json(result, 200);
  });

  app.get('/api/x402/resource/:id', async (c) => {
    const resourceId = c.req.param('id');
    let paymentSignatureHeader = c.req.header(PAYMENT_SIGNATURE_HEADER);
    const legacyPaymentHeader = c.req.header(LEGACY_PAYMENT_HEADER);

    // S6 — an MPP `Authorization: Payment <b64url>` credential carries the same
    // x402 `exact` payload; translating it once here keeps a single settle path.
    let mppCredential;
    try {
      mppCredential = parseMppCredential(c.req.header('authorization'));
    } catch (error) {
      return c.json(mppProblem('malformed-credential', (error as Error).message), 402);
    }
    if (mppCredential) {
      try {
        paymentSignatureHeader = paymentSignatureFromCredential(mppCredential);
      } catch (error) {
        return c.json(mppProblem('invalid-challenge', (error as Error).message), 402);
      }
    }

    // --- Challenge phase: public, no funds moved ---
    if (!paymentSignatureHeader && !legacyPaymentHeader) {
      let challenge: X402Challenge;
      try {
        challenge = bank.createX402Challenge(resourceId);
      } catch (err) {
        return c.json({ error: (err as Error).message }, 404);
      }

      // The V1 challenge always travels: any deployed client still reads it.
      for (const [name, value] of Object.entries(legacyV1Adapter.challengeHeaders(challenge))) {
        c.header(name, value);
      }

      // The V2 challenge appears only when this chain's token can honour it, and
      // its absence is reported rather than silently swallowed.
      let paymentRequired: PaymentRequired | undefined;
      let v2Unavailable: string | undefined;
      try {
        await x402Settlement.assertSupported();
        const resourceUrl = new URL(c.req.url).toString();
        const v2Challenge = await x402Settlement.challengeFor(
          challenge,
          resourceUrl,
          ({ paymentRequired: built, accepts }) =>
            buildChallengeExtensions({
              challenge,
              paymentRequired: built,
              accepts,
              resourceUrl,
              path: `/api/x402/resource/${resourceId}`,
            })
        );
        paymentRequired = v2Challenge.paymentRequired;
        c.header(PAYMENT_REQUIRED_HEADER, v2Challenge.header);
        // S6 — the same offer in MPP's dialect, so an MPP-only counterparty can
        // pay by method "exact" without a second payment stack.
        c.header('WWW-Authenticate', encodeMppChallenge(mppChallengeFor(paymentRequired, challenge.paymentId)));
      } catch (err) {
        v2Unavailable = (err as Error).message;
      }

      // A 402 challenge is per-request and must not be stored by shared caches
      // (x402 HTTP transport: `Cache-Control: no-store`).
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          error: 'Payment Required',
          status: 402,
          x402Version: paymentRequired ? X402_V2_VERSION : 1,
          ...(paymentRequired ? { paymentRequired } : {}),
          ...(v2Unavailable ? { v2Unavailable } : {}),
          challenge,
        },
        402
      );
    }

    const authenticated = await authenticateSettlement(c, resourceId);
    if (!authenticated.ok) return authenticated.response;
    const gate = authenticated.gate;

    // --- V2 settlement: signed EIP-3009 authorization ---
    if (paymentSignatureHeader) {
      const capability = await x402Settlement.capability();
      if (!capability.supported) {
        return c.json(
          {
            error: 'x402 V2 is unavailable on this chain',
            x402Version: 1,
            detail: capability.evidence,
          },
          402
        );
      }

      let challenge: X402Challenge;
      try {
        challenge = bank.createX402Challenge(resourceId);
      } catch (err) {
        return c.json({ error: (err as Error).message }, 404);
      }

      let payload: PaymentPayload;
      try {
        payload = x402Settlement.decodePaymentSignature(paymentSignatureHeader);
      } catch (err) {
        comp.recordEvent({
          eventType: 'auth_failure', outcome: 'blocked', actorType: 'agent',
          detail: `Malformed x402 V2 PAYMENT-SIGNATURE: ${(err as Error).message}`,
          ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
          resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
          riskScore: 70, requiresReview: true,
        });
        return c.json(
          {
            ...verificationFailureBody({
              invalidReason: 'invalid_payload',
              invalidMessage: `Malformed PAYMENT-SIGNATURE: ${(err as Error).message}`,
            }),
            x402Version: X402_V2_VERSION,
          },
          400
        );
      }

      // Verify against the requirement the client actually accepted (scheme +
      // network), so a multi-chain `accepts` list and the `upto` scheme verify
      // against the terms the payer signed rather than always the first entry.
      let requirements: PaymentRequirements;
      try {
        const accepts = await x402Settlement.acceptsFor(challenge);
        const accepted = payload.accepted as { scheme?: string; network?: string } | undefined;
        requirements =
          accepts.find(
            (option) => option.scheme === accepted?.scheme && option.network === accepted?.network
          ) ??
          accepts[0] ??
          (await x402Settlement.requirementsFor(challenge));
      } catch (err) {
        return c.json({ error: (err as Error).message }, 404);
      }

      // payment-identifier: the client's idempotency key. A missing required id
      // or a malformed id is a 400; a known id replays the cached response, a
      // different fingerprint is a 409, and a concurrent duplicate is a 409.
      const identifier = extractPaymentIdentifier(payload);
      const identifierProblem = paymentIdentifierProblem(identifier, requirePaymentIdentifier);
      if (identifierProblem) {
        c.header('Cache-Control', 'no-store');
        return c.json(
          {
            error: identifierProblem.error,
            message: identifierProblem.message,
            x402Version: X402_V2_VERSION,
          },
          400
        );
      }
      // builder-code echo validation: the client must echo the declared app
      // code exactly and may not pad the service list beyond the budget.
      const builderCodeProblem = builderCodeEchoProblem(builderCodeExtension, payload);
      if (builderCodeProblem) {
        comp.recordEvent({
          eventType: 'treasury_write', outcome: 'blocked', actorType: 'agent',
          entityId: gate.authorizedEntity ?? undefined,
          detail: `x402 V2 builder-code echo rejected: ${builderCodeProblem.message}`,
          ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
          resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
          riskScore: 70, requiresReview: true,
        });
        c.header('Cache-Control', 'no-store');
        return c.json(
          {
            error: builderCodeProblem.code,
            message: builderCodeProblem.message,
            x402Version: X402_V2_VERSION,
          },
          400
        );
      }
      const idempotencyScope = `resource:${resourceId}`;
      const fingerprint = paymentFingerprint({
        scheme: requirements.scheme,
        network: requirements.network,
        asset: requirements.asset,
        amount: requirements.amount,
        payTo: requirements.payTo,
        resource: `/api/x402/resource/${resourceId}`,
        method: 'GET',
        payloadDigest: payloadDigest(payload),
      });
      let idempotencyClaimed = false;
      if (identifier.present && identifier.id) {
        const lookup = await x402IdempotencyStore.claim(idempotencyScope, identifier.id, fingerprint);
        if (lookup.kind === 'replay') {
          for (const [name, value] of Object.entries(lookup.record.headers ?? {})) {
            c.header(name, value);
          }
          c.header('Cache-Control', 'private');
          return c.json(lookup.record.body as never, lookup.record.status as never);
        }
        if (lookup.kind === 'conflict') {
          c.header('Cache-Control', 'no-store');
          return c.json(
            {
              error: 'payment_identifier_conflict',
              message: 'payment-identifier was already used with different payment terms',
              x402Version: X402_V2_VERSION,
            },
            409
          );
        }
        if (lookup.kind === 'in_progress') {
          c.header('Cache-Control', 'no-store');
          return c.json(
            {
              error: 'payment_identifier_in_progress',
              message: 'payment-identifier is already being processed',
              x402Version: X402_V2_VERSION,
            },
            409
          );
        }
        idempotencyClaimed = true;
      }

      const settleV2 = async (): Promise<Response> => {
      const verification = await x402Settlement.verifyPayment(payload, requirements);
      if (!verification.valid || !verification.payer) {
        const failure = verificationFailureBody({
          invalidReason: verification.invalidReason,
          invalidMessage: verification.invalidMessage ?? verification.reason,
        });
        comp.recordEvent({
          eventType: 'treasury_write', outcome: 'blocked', actorType: 'agent',
          entityId: gate.authorizedEntity ?? undefined,
          detail: `x402 V2 authorization rejected: ${failure.invalidReason}${failure.invalidMessage ? ` (${failure.invalidMessage})` : ''}`,
          ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
          resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
          riskScore: 80, requiresReview: true,
        });
        // A rejected payment gets a fresh 402 challenge whose `error` names the
        // canonical code, matching the SDK's HTTP resource server behaviour.
        try {
          const resourceUrl = new URL(c.req.url).toString();
          const refreshed = await x402Settlement.challengeFor(
            challenge,
            resourceUrl,
            ({ paymentRequired: built, accepts }) =>
              buildChallengeExtensions({
                challenge,
                paymentRequired: built,
                accepts,
                resourceUrl,
                path: `/api/x402/resource/${resourceId}`,
              })
          );
          const rejected: PaymentRequired = { ...refreshed.paymentRequired, error: failure.invalidReason };
          c.header(PAYMENT_REQUIRED_HEADER, encodePaymentRequiredHeader(rejected));
        } catch {
          // The chain may be unable to build a fresh challenge; the body still carries the code.
        }
        c.header('Cache-Control', 'no-store');
        return c.json({ ...failure, x402Version: X402_V2_VERSION }, 402);
      }

      const payer = verification.payer;
      const authorization = (payload.payload as { authorization?: { nonce?: string } }).authorization;
      if (!authorization?.nonce) {
        return c.json({ error: 'PAYMENT-SIGNATURE carries no EIP-3009 authorization nonce' }, 400);
      }

      // The signature proves control of the wallet; the wallet decides the entity.
      const payerAgent = bank
        .getSnapshot()
        .agents.find((agent) => agent.walletAddress.toLowerCase() === payer.toLowerCase());
      if (!payerAgent) {
        comp.recordEvent({
          eventType: 'permission_denied', outcome: 'blocked', actorType: 'agent',
          detail: `x402 V2 payer ${payer} is not a registered agent wallet`,
          ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
          resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
          riskScore: 85, requiresReview: true,
        });
        return c.json({ error: `Payer wallet ${payer} is not a registered agent wallet` }, 403);
      }
      if (gate.authorizedEntity && gate.authorizedEntity !== payerAgent.entityId) {
        comp.recordEvent({
          eventType: 'permission_denied', outcome: 'blocked', actorType: 'api_key',
          entityId: payerAgent.entityId,
          detail: `API key entity ${gate.authorizedEntity} tried to settle for payer entity ${payerAgent.entityId}`,
          riskScore: 90, requiresReview: true,
          resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
        });
        return c.json({ error: 'API key not authorized for this payer wallet' }, 403);
      }
      if (gate.bearerEntityScope && gate.bearerEntityScope !== payerAgent.entityId) {
        comp.recordEvent({
          eventType: 'permission_denied', outcome: 'blocked', actorType: 'user',
          entityId: payerAgent.entityId,
          detail: `Entity-scoped token (${gate.bearerEntityScope}) tried to settle for payer entity ${payerAgent.entityId}`,
          riskScore: 90, requiresReview: true,
          resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
        });
        return c.json({ error: 'Token not authorized for this payer wallet' }, 403);
      }

      // Non-reuse is enforced before any debit: the EIP-3009 nonce is the token's
      // own anti-replay primitive, so a replayed header cannot buy the resource twice.
      const reserved = await x402ReplayRegistry.tryReserve([
        v2PaymentKey({
          network: requirements.network,
          asset: requirements.asset,
          payer,
          nonce: authorization.nonce,
        }),
      ], payerAgent.entityId);
      if (!reserved.ok) {
        comp.recordEvent({
          eventType: 'treasury_write', outcome: 'blocked', actorType: 'agent',
          actorId: payerAgent.agentId, entityId: payerAgent.entityId,
          detail: `x402 V2 replayed authorization rejected (nonce ${authorization.nonce.slice(0, 12)}…)`,
          ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
          resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
          riskScore: 90, requiresReview: true,
        });
        return c.json(
          {
            error: 'x402 V2 authorization already settled',
            x402Version: X402_V2_VERSION,
            // The reference exact-EVM scheme's code for a consumed EIP-3009 nonce.
            errorReason: 'invalid_exact_evm_nonce_already_used',
          },
          409
        );
      }

      const settlementMode: 'sandbox' | 'aevum_live' =
        gate.isSandboxSession || x402.allowClientSandbox ? 'sandbox' : 'aevum_live';

      let onchainTxHash: string | undefined;
      if (settlementMode === 'aevum_live') {
        if (!x402Settlement.canSettleOnchain()) {
          await reserved.reservation.release();
          return c.json(
            {
              error:
                'No facilitator signer configured: set X402_FACILITATOR_PRIVATE_KEY to broadcast V2 settlements',
              x402Version: X402_V2_VERSION,
              errorReason: 'unexpected_settle_error',
            },
            503
          );
        }
        const settlement = await x402Settlement.settlePayment(payload, requirements);
        if (!settlement.success || !settlement.txHash) {
          await reserved.reservation.release();
          const failure = settlementFailure({
            errorReason: settlement.errorReason,
            errorMessage: settlement.errorMessage ?? settlement.reason,
            network: requirements.network,
            payer,
            transaction: settlement.txHash ?? '',
            fallback: 'unexpected_settle_error',
          });
          comp.recordEvent({
            eventType: 'treasury_write', outcome: 'blocked', actorType: 'agent',
            actorId: payerAgent.agentId, entityId: payerAgent.entityId,
            detail: `x402 V2 broadcast failed: ${failure.errorReason}${failure.errorMessage ? ` (${failure.errorMessage})` : ''}`,
            resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
            riskScore: 60, requiresReview: true,
          });
          // Settlement failure is a 402 with a PAYMENT-RESPONSE header carrying
          // the canonical errorReason (and the broadcast hash when pending).
          c.header(PAYMENT_RESPONSE_HEADER, encodePaymentResponseHeader(failure));
          c.header('Cache-Control', 'no-store');
          return c.json(
            {
              error: failure.errorMessage ?? failure.errorReason,
              x402Version: X402_V2_VERSION,
              errorReason: failure.errorReason,
              errorMessage: failure.errorMessage,
              settled: false,
              transaction: failure.transaction,
            },
            402
          );
        }
        onchainTxHash = settlement.txHash;
      }

      // S5 — the principal's AP2 mandate travels with the payment: a JSON object
      // in `X-AP2-Mandate`, `{ "mandate": {...}, "signature": "0x..." }`. It is
      // optional unless the entity set `requirePaymentMandate`.
      const mandateHeader = c.req.header('x-ap2-mandate');
      let mandate: Ap2Mandate | undefined;
      let mandateSignature: `0x${string}` | undefined;
      if (mandateHeader) {
        try {
          const parsed = JSON.parse(mandateHeader) as { mandate?: Ap2Mandate; signature?: string };
          if (!parsed.mandate || typeof parsed.signature !== 'string') {
            throw new Error('X-AP2-Mandate must carry { mandate, signature }');
          }
          mandate = parsed.mandate;
          mandateSignature = parsed.signature as `0x${string}`;
        } catch (error) {
          return c.json(
            { error: `Malformed X-AP2-Mandate header: ${error instanceof Error ? error.message : String(error)}` },
            400
          );
        }
      }

      const result = await bank.settleX402Payment({
        resourceId,
        entityId: payerAgent.entityId,
        agentId: payerAgent.agentId,
        paymentId: challenge.paymentId,
        settlementMode,
        onChainTxHash: onchainTxHash,
        payerAddress: payer,
        authSession: gate.enterpriseSession ?? c.get('enterpriseSession'),
        claimsToCommit: [...reserved.reservation.keys],
        mandate,
        mandateSignature,
      });

      if (!result.settled) {
        await reserved.reservation.release();
        comp.recordEvent({
          eventType: 'treasury_write', outcome: 'blocked', actorType: 'agent',
          actorId: payerAgent.agentId, entityId: payerAgent.entityId,
          ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
          resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
          detail: `x402 V2 payment blocked: ${result.reason} (${result.challenge.resourceTitle})`,
          riskScore: 50, requiresReview: true,
          metadata: {
            settlementMode: result.transaction.settlementMode,
            txHash: result.transaction.txHash,
            reason: result.reason,
            policyChecks: result.transaction.policyChecks,
          },
        });
        return c.json(
          { error: result.reason || 'Payment rejected by entity policy', settled: false, transaction: result.transaction },
          403
        );
      }

      // A durable claim is committed by the ledger transaction that writes the
      // debit and credit (`claimsToCommit` above), so it cannot outlive a
      // rolled-back ledger write. The in-memory store has no ledger to ride on.
      if (x402ReplayRegistry.kind === 'memory') await reserved.reservation.commit();

      comp.recordEvent({
        eventType: 'treasury_write', outcome: 'allowed', actorType: 'agent',
        actorId: result.transaction.agentId, entityId: result.transaction.entityId,
        ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
        resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
        detail: `x402 V2 payment settled: ${result.challenge.resourceTitle}, ${result.challenge.amountFormatted} tUSD8 (payer ${payer})`,
        riskScore: result.transaction.amountMicro > 1000000 ? 40 : 20,
        requiresReview: result.transaction.amountMicro > 1000000,
        metadata: {
          x402Version: X402_V2_VERSION,
          settlementMode: result.transaction.settlementMode,
          txHash: result.transaction.txHash,
          payer,
        },
      });

      const settlementResponse: SettleResponse = {
        success: true,
        transaction: result.transaction.txHash,
        network: requirements.network,
        payer,
        amount: String(result.transaction.amountMicro),
      };
      if (offerReceipt) {
        const receiptExtension = await offerReceiptExtensionForSettlement(offerReceipt, {
          resourceUrl: new URL(c.req.url).toString(),
          paymentPayload: payload,
          requirements,
          result: settlementResponse,
        });
        if (receiptExtension) settlementResponse.extensions = receiptExtension;
      }
      c.header('X-PAYMENT-RECEIPT', result.transaction.txHash);
      c.header(PAYMENT_RESPONSE_HEADER, encodePaymentResponseHeader(settlementResponse));
      c.header('Cache-Control', 'private');
      return c.json(
        {
          settled: true,
          status: 200,
          x402Version: X402_V2_VERSION,
          receipt: {
            txHash: result.transaction.txHash,
            protocol: 'x402/2.0',
            amountFormatted: result.challenge.amountFormatted,
            tokenSymbol: 'tUSD8',
          },
          transaction: result.transaction,
          resource: result.resourcePayload,
        },
        200
      );
      };

      let response: Response;
      try {
        response = await settleV2();
      } catch (error) {
        if (idempotencyClaimed && identifier.id) {
          await x402IdempotencyStore.release(idempotencyScope, identifier.id);
        }
        throw error;
      }
      if (idempotencyClaimed && identifier.id) {
        if (response.status === 200) {
          const body = await response.clone().json();
          const headers: Record<string, string> = {};
          for (const name of [PAYMENT_RESPONSE_HEADER, 'X-PAYMENT-RECEIPT']) {
            const value = response.headers.get(name);
            if (value) headers[name] = value;
          }
          await x402IdempotencyStore.complete(idempotencyScope, identifier.id, {
            fingerprint,
            status: 200,
            body,
            headers,
            createdAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
          });
        } else {
          await x402IdempotencyStore.release(idempotencyScope, identifier.id);
        }
      }
      return response;
    }

    // --- V1 settlement: legacy adapter ---
    try {
      const payload = legacyV1Adapter.parsePaymentHeader(legacyPaymentHeader!);

      // SECURITY: entity authorization — API key may only spend from its own entity
      if (x402.requireAuth && gate.authorizedEntity && gate.authorizedEntity !== payload.entityId) {
        comp.recordEvent({
          eventType: 'permission_denied', outcome: 'blocked', actorType: 'api_key',
          entityId: payload.entityId, detail: `API key entity ${gate.authorizedEntity} tried to settle for ${payload.entityId}`,
          riskScore: 90, requiresReview: true,
          resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
        });
        return c.json({ error: 'API key not authorized for this entity' }, 403);
      }

      // SECURITY: entity-scoped bearer tokens may only settle from their own entity.
      if (x402.requireAuth && gate.bearerEntityScope && gate.bearerEntityScope !== payload.entityId) {
        comp.recordEvent({
          eventType: 'permission_denied', outcome: 'blocked', actorType: 'user',
          entityId: payload.entityId, detail: `Entity-scoped token (${gate.bearerEntityScope}) tried to settle for ${payload.entityId}`,
          riskScore: 90, requiresReview: true,
          resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
        });
        return c.json({ error: 'Token not authorized for this entity' }, 403);
      }

      // SECURITY: settlement mode is SERVER-CONTROLLED, never trusted from client.
      // Sandbox is honored ONLY for a scoped sandbox_operator token (or explicit test config).
      // Live roles and API keys are forced onto aevum_live with real on-chain verification.
      const settlementMode: 'sandbox' | 'aevum_live' =
        (gate.isSandboxSession || x402.allowClientSandbox) && payload.settlementMode === 'sandbox'
          ? 'sandbox'
          : 'aevum_live';

      // Non-reuse, before the debit: a treasury-issued paymentId is credited once.
      const reserved = payload.paymentId
        ? await x402ReplayRegistry.tryReserve([v1PaymentKey(payload.paymentId)], payload.entityId)
        : undefined;
      if (reserved && !reserved.ok) {
        comp.recordEvent({
          eventType: 'treasury_write', outcome: 'blocked', actorType: 'agent',
          actorId: payload.agentId, entityId: payload.entityId,
          detail: `x402 paymentId replay rejected: ${payload.paymentId}`,
          ipAddress: c.req.header('x-forwarded-for') ?? 'unknown',
          resource: `/api/x402/resource/${resourceId}`, action: 'x402_settle',
          riskScore: 90, requiresReview: true,
        });
        return c.json({ error: 'Payment ID already settled', x402Version: 1 }, 409);
      }
      const reservation = reserved?.ok ? reserved.reservation : undefined;

      const result = await bank.settleX402Payment({
        resourceId,
        entityId: payload.entityId,
        agentId: payload.agentId,
        paymentId: payload.paymentId,
        settlementMode,
        onChainTxHash: payload.txHash,
        authSession: gate.enterpriseSession ?? c.get('enterpriseSession'),
        claimsToCommit: reservation ? [...reservation.keys] : undefined,
      });

      if (!result.settled) {
        await reservation?.release();
        // Compliance: log blocked x402 payment
        comp.recordEvent({
          eventType: 'treasury_write',
          outcome: 'blocked',
          actorType: result.transaction.agentId ? 'agent' : 'user',
          actorId: result.transaction.agentId,
          entityId: result.transaction.entityId,
          ipAddress: c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown',
          resource: `/api/x402/resource/${resourceId}`,
          action: 'x402_settle',
          detail: `x402 payment blocked: ${result.reason} (${result.challenge.resourceTitle}, ${result.challenge.amountFormatted} tUSD8)`,
          riskScore: 50,
          requiresReview: true,
          metadata: {
            settlementMode: result.transaction.settlementMode,
            txHash: result.transaction.txHash,
            reason: result.reason,
            policyChecks: result.transaction.policyChecks,
          },
        });
        return c.json(
          {
            error: result.reason || 'Payment rejected by entity policy',
            settled: false,
            transaction: result.transaction,
          },
          403
        );
      }

      // See the V2 path: a durable claim is committed inside the ledger transaction.
      if (x402ReplayRegistry.kind === 'memory') await reservation?.commit();

      // x402 facilitator settlement (canonical Coinbase x402 interface).
      // In local mode this confirms the already-verified on-chain txHash; in
      // remote mode it delegates to the configured facilitator's /settle.
      const facilitatorSettle = await x402Facilitator.settle(
        {
          scheme: 'exact',
          network: result.challenge.network,
          payload: { transaction: payload.txHash },
        },
        {
          scheme: 'exact',
          network: result.challenge.network,
          maxAmountRequired: String(result.challenge.amountMicro),
          resource: `/api/x402/resource/${resourceId}`,
          payTo: result.challenge.payeeAddress,
          asset: result.challenge.tokenSymbol,
        },
        payload.txHash as `0x${string}` | undefined,
        { x402Version: 1 }
      );

      // Compliance: log successful x402 settlement
      comp.recordEvent({
        eventType: 'treasury_write',
        outcome: 'allowed',
        actorType: result.transaction.agentId ? 'agent' : 'user',
        actorId: result.transaction.agentId,
        entityId: result.transaction.entityId,
        ipAddress: c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown',
        resource: `/api/x402/resource/${resourceId}`,
        action: 'x402_settle',
        detail: `x402 payment settled: ${result.challenge.resourceTitle}, ${result.challenge.amountFormatted} tUSD8 (facilitator: ${facilitatorSettle.success ? 'confirmed' : 'local'})`,
        riskScore: result.transaction.amountMicro > 1000000 ? 40 : 20,
        requiresReview: result.transaction.amountMicro > 1000000,
        metadata: {
          settlementMode: result.transaction.settlementMode,
          txHash: result.transaction.txHash,
          amountMicro: result.transaction.amountMicro,
          onchainVerified: result.resourcePayload?.onchainVerified,
          sessionKeyId: result.resourcePayload?.sessionKeyId,
        },
      });

      c.header('X-PAYMENT-RECEIPT', result.transaction.txHash);
      return c.json(
        {
          settled: true,
          status: 200,
          x402Version: 1,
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
      const escrow = bank.advanceEscrow(id, body.action, body.txHash, c.get('enterpriseSession'));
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
      const schedule = bank.createSchedule(
        {
          entityId: body.entityId,
          payeeName: body.payeeName,
          payeeAddress: body.payeeAddress || '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
          category: body.category === 'payroll' ? 'payroll' : 'vendor_sub',
          amountTusd8: Number(body.amountTusd8),
          cadence: body.cadence || 'weekly',
        },
        c.get('enterpriseSession')
      );
      return c.json({ schedule }, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.patch('/api/bank/schedules/:id', async (c) => {
    try {
      const id = c.req.param('id');
      const body = await c.req.json();
      const schedule = bank.toggleSchedule(id, Boolean(body.active), c.get('enterpriseSession'));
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

  // --- ERC-4337 Session Key Management (scoped robot / agent keys) ---
  app.post('/api/bank/session-keys', async (c) => {
    try {
      const body = await c.req.json();
      const key = await bank.createSessionKey(
        {
          entityId: body.entityId,
          agentId: body.agentId,
          sessionSigner: body.sessionSigner,
          smartAccountAddress: body.smartAccountAddress,
          role: body.role || 'robot_amr',
          maxPerTxMicro: Number(body.maxPerTxMicro || 0),
          dailyLimitMicro: Number(body.dailyLimitMicro || 0),
          expiresAt: Number(body.expiresAt || Date.now() + 86400000),
          approvedTargets: body.approvedTargets || [],
        },
        c.get('enterpriseSession')
      );
      return c.json({ key }, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.get('/api/bank/session-keys', async (c) => {
    const entityId = c.req.query('entityId');
    if (!entityId) return c.json({ error: 'entityId query param required' }, 400);
    const keys = await bank.listSessionKeys(entityId, c.get('enterpriseSession'));
    return c.json({ keys }, 200);
  });

  app.delete('/api/bank/session-keys/:id', async (c) => {
    const ok = await bank.revokeSessionKey(c.req.param('id'), c.get('enterpriseSession'));
    return c.json({ revoked: ok }, ok ? 200 : 404);
  });

  // --- 2-of-3 MPC Custody (kill switch / wind-down beneficiary) ---
  app.post('/api/bank/custody/policy', async (c) => {
    try {
      const body = await c.req.json();
      const result = await bank.createCustodyPolicy(
        {
          entityId: body.entityId,
          signers: body.signers,
          protectedActions: body.protectedActions,
        },
        c.get('enterpriseSession')
      );
      return c.json(result, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.get('/api/bank/custody/policy', async (c) => {
    const entityId = c.req.query('entityId');
    if (!entityId) return c.json({ error: 'entityId query param required' }, 400);
    return c.json(await bank.getCustodyPolicy(entityId), 200);
  });

  app.post('/api/bank/custody/propose/kill-switch', async (c) => {
    try {
      const body = await c.req.json();
      const result = await bank.proposeKillSwitchToggle(
        {
          entityId: body.entityId,
          killSwitchActive: Boolean(body.killSwitchActive),
          proposedBy: body.proposedBy,
          ttlMs: body.ttlMs,
          chainId: body.chainId,
          escrow: body.escrow,
          deadline: body.deadline,
        },
        c.get('enterpriseSession')
      );
      return c.json(result, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.post('/api/bank/custody/propose/beneficiary', async (c) => {
    try {
      const body = await c.req.json();
      const result = await bank.proposeWindDownBeneficiaryChange(
        {
          entityId: body.entityId,
          newBeneficiary: body.newBeneficiary,
          proposedBy: body.proposedBy,
          ttlMs: body.ttlMs,
          chainId: body.chainId,
          escrow: body.escrow,
          deadline: body.deadline,
        },
        c.get('enterpriseSession')
      );
      return c.json(result, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.post('/api/bank/custody/sign', async (c) => {
    try {
      const body = await c.req.json();
      const result = await bank.signCustodyProposal(
        {
          proposalId: body.proposalId,
          signerId: body.signerId,
          signerWalletAddress: body.signerWalletAddress,
          signature: body.signature,
        },
        c.get('enterpriseSession')
      );
      return c.json(result, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.post('/api/bank/custody/execute', async (c) => {
    try {
      const body = await c.req.json();
      const result = await bank.executeCustodyProposal(body.proposalId, c.get('enterpriseSession'));
      return c.json(result, result.executed ? 200 : 403);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.get('/api/bank/custody/proposals', async (c) => {
    const entityId = c.req.query('entityId');
    if (!entityId) return c.json({ error: 'entityId query param required' }, 400);
    return c.json(
      { proposals: await bank.listPendingCustodyProposals(entityId, c.get('enterpriseSession')) },
      200
    );
  });

  // --- KYB / KYC onboarding + sanctions screening ---
  app.post('/api/bank/kyb', async (c) => {
    try {
      const body = await c.req.json();
      const application = await comp.submitKYBApplication({
        entityId: body.entityId,
        legalName: body.legalName,
        taxId: body.taxId,
        incorporationJurisdiction: body.incorporationJurisdiction || 'Delaware AIC',
        incorporationDate: body.incorporationDate || new Date().toISOString().slice(0, 10),
        sponsoringMember: body.sponsoringMember,
        windDownBeneficiary: body.windDownBeneficiary,
        website: body.website,
        phone: body.phone,
        address: body.address || '',
        beneficialOwners: body.beneficialOwners || [],
      });
      return c.json({ application }, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.get('/api/bank/kyb', async (c) => {
    const status = c.req.query('status') as any;
    return c.json({ applications: await comp.listKYBApplications(status) }, 200);
  });

  app.post('/api/bank/kyb/:id/review', async (c) => {
    try {
      const body = await c.req.json();
      const application = await comp.reviewKYBApplication({
        applicationId: c.req.param('id'),
        reviewerId: body.reviewerId,
        status: body.status,
        rejectionReason: body.rejectionReason,
      });
      return c.json({ application }, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  // --- Compliance summary / audit export (SOC 2 evidence) ---
  app.get('/api/bank/compliance/summary', async (c) => c.json(await comp.getComplianceSummary(), 200));

  return app;
}
