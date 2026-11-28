/**
 * A6.4 — Abundance Bank MCP over Streamable HTTP, with OAuth 2.1.
 *
 * The stdio server in `server.ts` is fine for a local agent. A hosted treasury
 * needs the remote transport from the MCP specification (2025-06-18):
 *
 *   - **Streamable HTTP** (`POST /mcp`, `GET /mcp`, `DELETE /mcp`) with an
 *     `Mcp-Session-Id`, JSON responses, and a 401 that tells the client where
 *     the authorization server is.
 *   - **OAuth 2.1** (draft-ietf-oauth-v2-1): authorization code with **PKCE
 *     S256 only** (no `plain`, no implicit), exact redirect-URI matching,
 *     single-use codes, rotating refresh tokens, and bearer tokens that are
 *     JWTs, not opaque strings the process has to remember.
 *   - **RFC 9728** protected-resource metadata at
 *     `/.well-known/oauth-protected-resource` and **RFC 8414**
 *     authorization-server metadata, so a client can discover the issuer
 *     instead of being configured with it.
 *   - **RFC 8707 resource indicators**: the client names the resource it wants
 *     a token for, on both the authorization and the token request; that value
 *     is bound into the code and becomes the token's `audience`. A token minted
 *     for one MCP server therefore cannot be replayed against another — which
 *     is the whole reason RFC 8707 exists.
 *
 * Fail-closed choices worth naming:
 *   - No signing secret and no explicit `allowEphemeralKey` → the server refuses
 *     to start rather than mint tokens anyone can forge once the secret leaks
 *     from a default.
 *   - A `resource` that is not this server's canonical URI is `invalid_target`,
 *     not silently accepted (RFC 8707 §2.2).
 *   - With no `consent` handler the authorize endpoint returns 401. There is no
 *     "auto-approve because nobody configured login" path.
 *
 * Out of scope, stated so nobody assumes it: authorization codes, refresh
 * tokens and MCP sessions live in memory. One daemon, one process. Making them
 * survive a restart is the same work the token stores got in A4.1b/A4.1c and is
 * not done here.
 */

import { createHash, randomBytes, randomUUID } from 'crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import {
  StreamableHTTPServerTransport,
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createAbundanceMcpServer } from './server.js';
import { AbundanceBankEngine } from '../bank/engine.js';

export class McpOAuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpOAuthConfigError';
  }
}

export interface ConsentContext {
  clientId: string;
  redirectUri: string;
  resource: string;
  scopes: string[];
  state?: string;
}

export interface ConsentDecision {
  /** Stable subject id, e.g. the authenticated user or entity id. */
  subject: string;
  scopes?: string[];
}

export interface McpHttpConfig {
  /** Canonical URI of this MCP endpoint, e.g. `https://bank.example.com/mcp`. */
  resource: string;
  /** Authorization server issuer, must be an absolute https URI (or http on loopback). */
  issuer: string;
  /** HMAC secret, at least 32 bytes. Required unless `allowEphemeralKey`. */
  signingSecret?: string;
  /** Tests only: generate a per-process key when no secret is supplied. */
  allowEphemeralKey?: boolean;
  /** The bank the tools act on. Defaults to the demo-state engine. */
  bank?: AbundanceBankEngine;
  /**
   * Interactive login + consent. Returning null means "not authenticated".
   * Without this handler the authorize endpoint refuses every request.
   */
  consent?: (ctx: ConsentContext) => Promise<ConsentDecision | null>;
  accessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  /** Testable clock. */
  now?: () => number;
}

interface RegisteredClient {
  clientId: string;
  redirectUris: string[];
  clientName?: string;
  createdAt: number;
}

interface AuthorizationCode {
  code: string;
  clientId: string;
  redirectUri: string;
  resource: string;
  scopes: string[];
  challenge: string;
  subject: string;
  expiresAt: number;
}

interface RefreshToken {
  token: string;
  clientId: string;
  resource: string;
  scopes: string[];
  subject: string;
  expiresAt: number;
}

const SUPPORTED_SCOPES = ['treasury:read', 'treasury:execute'];
const CODE_TTL_MS = 60_000;

interface TokenPayload extends JWTPayload {
  sub: string;
  aud: string;
  iss: string;
  scope: string;
  client_id: string;
}

function base64url(buf: Buffer): string {
  return buf.toString('base64url');
}

/** PKCE S256: BASE64URL(SHA256(ASCII(code_verifier))). */
export function pkceChallenge(verifier: string): string {
  return base64url(createHash('sha256').update(verifier, 'ascii').digest());
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function oauthError(
  res: ServerResponse,
  status: number,
  error: string,
  description: string
): void {
  json(res, status, { error, error_description: description });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > 1_000_000) throw new Error('request body too large');
    chunks.push(buf);
  }
  if (size === 0) return {};
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function formBody(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
  return out;
}

async function readForm(req: IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return formBody(Buffer.concat(chunks).toString('utf8'));
}

function isLoopback(uri: string): boolean {
  try {
    const url = new URL(uri);
    return url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === 'localhost';
  } catch {
    return false;
  }
}

function absoluteUri(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    const url = new URL(value);
    if (!url.protocol.startsWith('http')) return null;
    if (url.hash) return null;
    // `new URL('https://bank.example.com')` stringifies with a trailing slash.
    // Keep one spelling of an origin so issuer/resource comparisons are exact.
    if (url.pathname === '/' && !url.search) return url.origin;
    return url.toString();
  } catch {
    return null;
  }
}

export interface McpHttpServer {
  handler: (req: IncomingMessage, res: ServerResponse) => void;
  listen: (port: number, host?: string) => Promise<number>;
  close: () => Promise<void>;
  /** Canonical resource URI the server was built for. */
  resource: string;
  server: Server;
}

export function createMcpHttpServer(config: McpHttpConfig): McpHttpServer {
  const resource = absoluteUri(config.resource);
  const issuer = absoluteUri(config.issuer);
  if (!resource) throw new McpOAuthConfigError('resource must be an absolute http(s) URI');
  if (!issuer) throw new McpOAuthConfigError('issuer must be an absolute http(s) URI');
  if (!resource.startsWith('https://') && !isLoopback(resource)) {
    throw new McpOAuthConfigError('resource must be https, or loopback http for a local daemon');
  }

  let secret: Uint8Array;
  if (config.signingSecret && Buffer.byteLength(config.signingSecret, 'utf8') >= 32) {
    secret = new Uint8Array(Buffer.from(config.signingSecret, 'utf8'));
  } else if (config.allowEphemeralKey) {
    secret = new Uint8Array(randomBytes(32));
  } else {
    throw new McpOAuthConfigError(
      'MCP_OAUTH_SIGNING_SECRET must be set to at least 32 bytes (or pass allowEphemeralKey in tests)'
    );
  }

  const bank = config.bank ?? createAbundanceMcpServerBank();
  const consent = config.consent;
  const now = config.now ?? Date.now;
  const accessTtl = config.accessTokenTtlSeconds ?? 900;
  const refreshTtl = config.refreshTokenTtlSeconds ?? 30 * 24 * 3600;

  const clients = new Map<string, RegisteredClient>();
  const codes = new Map<string, AuthorizationCode>();
  const refreshTokens = new Map<string, RefreshToken>();
  const transports = new Map<string, StreamableHTTPServerTransport>();

  const metadataUrl = `${issuer}/.well-known/oauth-protected-resource`;

  async function mintAccessToken(input: {
    clientId: string;
    subject: string;
    scopes: string[];
  }): Promise<string> {
    return new SignJWT({
      scope: input.scopes.join(' '),
      client_id: input.clientId,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(issuer!)
      .setAudience(resource!)
      .setSubject(input.subject)
      .setIssuedAt(Math.floor(now() / 1000))
      .setExpirationTime(Math.floor(now() / 1000) + accessTtl)
      .setJti(randomUUID())
      .sign(secret);
  }

  function issueRefreshToken(input: {
    clientId: string;
    subject: string;
    scopes: string[];
  }): string {
    const token = base64url(randomBytes(32));
    refreshTokens.set(token, {
      token,
      clientId: input.clientId,
      resource: resource!,
      scopes: input.scopes,
      subject: input.subject,
      expiresAt: now() + refreshTtl * 1000,
    });
    return token;
  }

  function tokenResponse(accessToken: string, refreshToken: string, scopes: string[]): Record<string, unknown> {
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: accessTtl,
      refresh_token: refreshToken,
      scope: scopes.join(' '),
    };
  }

  function requireResource(value: unknown, res: ServerResponse): string | null {
    const requested = absoluteUri(value);
    if (!requested) {
      oauthError(res, 400, 'invalid_target', 'the `resource` parameter (RFC 8707) is required');
      return null;
    }
    if (requested !== resource) {
      oauthError(res, 400, 'invalid_target', `tokens are only issued for ${resource}`);
      return null;
    }
    return requested;
  }

  async function authorize(url: URL, res: ServerResponse): Promise<void> {
    const params = url.searchParams;
    const clientId = params.get('client_id') ?? '';
    const redirectUri = params.get('redirect_uri') ?? '';
    const responseType = params.get('response_type') ?? '';
    const challenge = params.get('code_challenge') ?? '';
    const method = params.get('code_challenge_method') ?? '';
    const state = params.get('state') ?? undefined;

    const client = clients.get(clientId);
    if (!client) return oauthError(res, 400, 'invalid_client', 'unknown client_id');
    if (!client.redirectUris.includes(redirectUri)) {
      return oauthError(res, 400, 'invalid_request', 'redirect_uri does not match a registered URI');
    }
    if (responseType !== 'code') {
      return oauthError(res, 400, 'unsupported_response_type', 'only response_type=code is supported');
    }
    // OAuth 2.1 removes the implicit grant and plain PKCE.
    if (!challenge || method !== 'S256') {
      return oauthError(res, 400, 'invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    const bound = requireResource(params.get('resource'), res);
    if (!bound) return;

    const requestedScopes = (params.get('scope') ?? '').split(' ').filter(Boolean);
    const scopes = requestedScopes.length > 0 ? requestedScopes : SUPPORTED_SCOPES;
    if (scopes.some((s) => !SUPPORTED_SCOPES.includes(s))) {
      return oauthError(res, 400, 'invalid_scope', `supported scopes: ${SUPPORTED_SCOPES.join(' ')}`);
    }

    if (!consent) {
      return oauthError(
        res,
        401,
        'access_denied',
        'no interactive consent handler configured on this daemon; the network cannot log a human in'
      );
    }
    const decision = await consent({ clientId, redirectUri, resource: bound, scopes, state });
    if (!decision) return oauthError(res, 401, 'access_denied', 'consent was not granted');

    const granted = decision.scopes && decision.scopes.length > 0 ? decision.scopes : scopes;
    if (granted.some((s) => !SUPPORTED_SCOPES.includes(s))) {
      return oauthError(res, 400, 'invalid_scope', 'consent granted a scope this server does not own');
    }

    const code = base64url(randomBytes(24));
    codes.set(code, {
      code,
      clientId,
      redirectUri,
      resource: bound,
      scopes: granted,
      challenge,
      subject: decision.subject,
      expiresAt: now() + CODE_TTL_MS,
    });

    const location = new URL(redirectUri);
    location.searchParams.set('code', code);
    if (state) location.searchParams.set('state', state);
    res.writeHead(302, { location: location.toString(), 'cache-control': 'no-store' });
    res.end();
  }

  async function token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = await readForm(req);
    const grantType = form.grant_type;

    if (grantType === 'authorization_code') {
      const code = codes.get(form.code ?? '');
      if (!code) return oauthError(res, 400, 'invalid_grant', 'authorization code is unknown or already used');
      // Single use: remove before any further check, so a replay cannot win.
      codes.delete(code.code);
      if (code.expiresAt < now()) return oauthError(res, 400, 'invalid_grant', 'authorization code expired');
      if (code.clientId !== form.client_id) {
        return oauthError(res, 400, 'invalid_grant', 'authorization code was issued to another client');
      }
      if (code.redirectUri !== form.redirect_uri) {
        return oauthError(res, 400, 'invalid_grant', 'redirect_uri does not match the authorization request');
      }
      const verifier = form.code_verifier ?? '';
      if (verifier.length < 43 || verifier.length > 128) {
        return oauthError(res, 400, 'invalid_grant', 'code_verifier must be 43-128 characters (RFC 7636)');
      }
      if (pkceChallenge(verifier) !== code.challenge) {
        return oauthError(res, 400, 'invalid_grant', 'PKCE verification failed');
      }
      const bound = requireResource(form.resource, res);
      if (!bound) return;
      if (bound !== code.resource) {
        return oauthError(res, 400, 'invalid_target', 'resource differs from the authorization request');
      }

      const accessToken = await mintAccessToken({
        clientId: code.clientId,
        subject: code.subject,
        scopes: code.scopes,
      });
      const refreshToken = issueRefreshToken({
        clientId: code.clientId,
        subject: code.subject,
        scopes: code.scopes,
      });
      return json(res, 200, tokenResponse(accessToken, refreshToken, code.scopes));
    }

    if (grantType === 'refresh_token') {
      const stored = refreshTokens.get(form.refresh_token ?? '');
      if (!stored) return oauthError(res, 400, 'invalid_grant', 'refresh token is unknown or already rotated');
      // Rotation: the presented token dies here, whether or not the rest passes.
      refreshTokens.delete(stored.token);
      if (stored.expiresAt < now()) return oauthError(res, 400, 'invalid_grant', 'refresh token expired');
      const bound = requireResource(form.resource ?? stored.resource, res);
      if (!bound) return;
      if (bound !== stored.resource) {
        return oauthError(res, 400, 'invalid_target', 'resource differs from the original grant');
      }
      const accessToken = await mintAccessToken({
        clientId: stored.clientId,
        subject: stored.subject,
        scopes: stored.scopes,
      });
      const refreshToken = issueRefreshToken({
        clientId: stored.clientId,
        subject: stored.subject,
        scopes: stored.scopes,
      });
      return json(res, 200, tokenResponse(accessToken, refreshToken, stored.scopes));
    }

    return oauthError(res, 400, 'unsupported_grant_type', 'supported: authorization_code, refresh_token');
  }

  async function register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return oauthError(res, 400, 'invalid_client_metadata', err instanceof Error ? err.message : 'bad body');
    }
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (redirectUris.length === 0) {
      return oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris is required');
    }
    const checked: string[] = [];
    for (const candidate of redirectUris) {
      const uri = absoluteUri(candidate);
      if (!uri) return oauthError(res, 400, 'invalid_redirect_uri', 'each redirect URI must be absolute http(s)');
      if (!uri.startsWith('https://') && !isLoopback(uri)) {
        return oauthError(res, 400, 'invalid_redirect_uri', 'redirect URIs must be https, or loopback http');
      }
      checked.push(uri);
    }
    const clientId = `mcp-${base64url(randomBytes(12))}`;
    clients.set(clientId, {
      clientId,
      redirectUris: checked,
      clientName: typeof body.client_name === 'string' ? body.client_name : undefined,
      createdAt: now(),
    });
    json(res, 201, {
      client_id: clientId,
      redirect_uris: checked,
      client_name: typeof body.client_name === 'string' ? body.client_name : undefined,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  }

  function unauthorized(res: ServerResponse, detail: string): void {
    json(
      res,
      401,
      { error: 'invalid_token', error_description: detail },
      {
        'www-authenticate': `Bearer realm="abundance-bank", resource_metadata="${metadataUrl}"`,
      }
    );
  }

  async function verifyBearer(req: IncomingMessage, res: ServerResponse): Promise<TokenPayload | null> {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      unauthorized(res, 'a bearer access token is required');
      return null;
    }
    const token = header.slice('Bearer '.length).trim();
    try {
      // Audience is the resource from RFC 8707 — not "any token this issuer signed".
      const { payload } = await jwtVerify(token, secret, {
        issuer: issuer!,
        audience: resource!,
        algorithms: ['HS256'],
      });
      return payload as TokenPayload;
    } catch {
      unauthorized(res, 'token is invalid, expired, or was minted for a different resource');
      return null;
    }
  }

  async function mcpEndpoint(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const payload = await verifyBearer(req, res);
    if (!payload) return;

    if (req.method === 'POST') {
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        return json(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'parse error' }, id: null });
      }

      const sessionId = req.headers['mcp-session-id'];
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        const transport = transports.get(sessionId);
        if (!transport) {
          return json(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'unknown session' }, id: null });
        }
        if (typeof body === 'object' && body !== null && (body as { method?: string }).method === 'tools/call') {
          const granted = payload.scope.split(' ');
          if (!granted.includes('treasury:execute')) {
            return json(res, 403, {
              jsonrpc: '2.0',
              error: { code: -32002, message: 'token lacks the treasury:execute scope' },
              id: (body as { id?: unknown }).id ?? null,
            });
          }
        }
        return transport.handleRequest(req, res, body);
      }

      if (!isInitializeRequest(body)) {
        return json(res, 400, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'no session: initialize first, or send Mcp-Session-Id' },
          id: null,
        });
      }

      // One McpServer per session: the SDK binds a transport to a single server.
      const server = createAbundanceMcpServer(bank);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id: string) => {
          transports.set(id, transport);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) transports.delete(transport.sessionId);
      };
      await server.connect(transport as unknown as Parameters<McpServer['connect']>[0]);
      return transport.handleRequest(req, res, body);
    }

    if (req.method === 'DELETE') {
      const sessionId = req.headers['mcp-session-id'];
      if (typeof sessionId !== 'string' || !transports.has(sessionId)) {
        return json(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'unknown session' }, id: null });
      }
      const transport = transports.get(sessionId)!;
      transports.delete(sessionId);
      await transport.close();
      res.writeHead(204).end();
      return;
    }

    // No server-initiated SSE stream is offered; the spec has the client fall
    // back to plain POST responses when GET is refused.
    res.writeHead(405, { allow: 'POST, DELETE' }).end();
  }

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      const url = new URL(req.url ?? '/', issuer);
      const path = url.pathname.replace(/\/+$/, '') || '/';

      if (path === '/.well-known/oauth-protected-resource' && req.method === 'GET') {
        return json(res, 200, {
          resource,
          authorization_servers: [issuer],
          scopes_supported: SUPPORTED_SCOPES,
          bearer_methods_supported: ['header'],
          resource_documentation: `${issuer}/docs/mcp`,
        });
      }

      if (path === '/.well-known/oauth-authorization-server' && req.method === 'GET') {
        return json(res, 200, {
          issuer,
          authorization_endpoint: `${issuer}/oauth/authorize`,
          token_endpoint: `${issuer}/oauth/token`,
          registration_endpoint: `${issuer}/oauth/register`,
          scopes_supported: SUPPORTED_SCOPES,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          // RFC 8707: clients must send `resource`, and it is enforced above.
          resource_parameter_supported: true,
        });
      }

      if (path === '/oauth/authorize' && req.method === 'GET') return authorize(url, res);
      if (path === '/oauth/token' && req.method === 'POST') return token(req, res);
      if (path === '/oauth/register' && req.method === 'POST') return register(req, res);
      if (path === '/mcp') return mcpEndpoint(req, res);
      if (path === '/healthz' && req.method === 'GET') return json(res, 200, { status: 'ok' });

      json(res, 404, { error: 'not_found' });
    })().catch((err: unknown) => {
      if (!res.headersSent) {
        json(res, 500, { error: 'server_error', error_description: err instanceof Error ? err.message : 'unknown' });
      } else {
        res.end();
      }
    });
  };

  const server = createServer(handler);

  return {
    handler,
    server,
    resource,
    listen: (port: number, host = '127.0.0.1') =>
      new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const address = server.address();
          resolve(typeof address === 'object' && address ? address.port : port);
        });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        for (const transport of transports.values()) void transport.close();
        transports.clear();
        server.close(() => resolve());
      }),
  };
}

/** The demo-state engine, imported lazily so tests can inject their own. */
function createAbundanceMcpServerBank(): AbundanceBankEngine {
  return new AbundanceBankEngine();
}
