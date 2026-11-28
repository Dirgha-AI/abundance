/**
 * A6.4 — MCP over Streamable HTTP with OAuth 2.1 and RFC 8707.
 *
 * These tests drive the wire protocol with `fetch`, not the exported helpers,
 * because the card is about what a remote MCP client experiences:
 * discovery, PKCE, resource binding, session establishment and a tool call.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'net';
import { SignJWT } from 'jose';
import { createMcpHttpServer, McpOAuthConfigError, pkceChallenge, type McpHttpServer } from '../../src/mcp/http.js';
import { AbundanceBankEngine } from '../../src/bank/engine.js';

const SECRET = 'test-only-mcp-oauth-signing-secret-0123456789';
const REDIRECT_URI = 'http://127.0.0.1:9999/callback';
const CLIENT = {
  redirect_uris: [REDIRECT_URI],
  client_name: 'vitest mcp client',
};

let freePort = 0;
let server: McpHttpServer;
let base = '';
let resource = '';
let issuer = '';

async function probeFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

type Json = Record<string, unknown>;

async function readRpc(res: Response): Promise<Json> {
  const text = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    const line = text
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean)
      .at(-1);
    return line ? (JSON.parse(line) as Json) : {};
  }
  return text.length > 0 ? (JSON.parse(text) as Json) : {};
}

async function registerClient(): Promise<string> {
  const res = await fetch(`${issuer}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(CLIENT),
  });
  const body = (await res.json()) as Json;
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.client_id as string;
}

describe('A6.4 — OAuth 2.1 authorization server for MCP', () => {
  let verifier = '';

  beforeAll(async () => {
    freePort = await probeFreePort();
    base = `http://127.0.0.1:${freePort}`;
    resource = `${base}/mcp`;
    issuer = base;
    server = createMcpHttpServer({
      resource,
      issuer,
      signingSecret: SECRET,
      bank: AbundanceBankEngine.withDemoState(),
      consent: async ({ scopes }) => ({ subject: 'user-42', scopes }),
    });
    await server.listen(freePort);
  });

  afterAll(async () => {
    await server.close();
  });

  it('publishes protected-resource metadata naming itself as the resource (RFC 9728)', async () => {
    const res = await fetch(`${issuer}/.well-known/oauth-protected-resource`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Json;
    expect(body.resource).toBe(resource);
    expect(body.authorization_servers).toEqual([issuer]);
    expect(body.bearer_methods_supported).toEqual(['header']);
  });

  it('publishes authorization-server metadata with PKCE S256 only (RFC 8414)', async () => {
    const res = await fetch(`${issuer}/.well-known/oauth-authorization-server`);
    const body = (await res.json()) as Json;
    expect(body.code_challenge_methods_supported).toEqual(['S256']);
    expect(body.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(body.response_types_supported).toEqual(['code']);
    expect(body.resource_parameter_supported).toBe(true);
  });

  it('refuses /mcp without a token and points at the metadata', async () => {
    const res = await fetch(resource, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(
      `resource_metadata="${issuer}/.well-known/oauth-protected-resource"`
    );
  });

  it('rejects a token minted for another resource (RFC 8707 audience check)', async () => {
    const foreign = await new SignJWT({ scope: 'treasury:read', client_id: 'other' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience('https://another-bank.example.com/mcp')
      .setSubject('user-42')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new Uint8Array(Buffer.from(SECRET, 'utf8')));

    const res = await fetch(resource, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${foreign}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(res.status).toBe(401);
  });

  it('rejects an authorization request for a different resource with invalid_target', async () => {
    const clientId = await registerClient();
    const url = new URL(`${issuer}/oauth/authorize`);
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', CLIENT.redirect_uris[0]);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('code_challenge', pkceChallenge('a'.repeat(43)));
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('resource', 'https://evil.example.com/mcp');
    const res = await fetch(url, { redirect: 'manual' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as Json).error).toBe('invalid_target');
  });

  it('requires PKCE S256 and refuses plain', async () => {
    const clientId = await registerClient();
    const missing = new URL(`${issuer}/oauth/authorize`);
    missing.searchParams.set('client_id', clientId);
    missing.searchParams.set('redirect_uri', CLIENT.redirect_uris[0]);
    missing.searchParams.set('response_type', 'code');
    missing.searchParams.set('resource', resource);
    const noPkce = await fetch(missing, { redirect: 'manual' });
    expect(noPkce.status).toBe(400);
    expect(((await noPkce.json()) as Json).error).toBe('invalid_request');

    missing.searchParams.set('code_challenge', 'x'.repeat(43));
    missing.searchParams.set('code_challenge_method', 'plain');
    const plain = await fetch(missing, { redirect: 'manual' });
    expect(plain.status).toBe(400);
    expect(((await plain.json()) as Json).error).toBe('invalid_request');
  });

  it('runs the full flow: register, authorize, PKCE token, MCP session, tool call', async () => {
    const clientId = await registerClient();
    verifier = 'v'.repeat(43) + Math.random().toString(36).slice(2);
    const authorizeUrl = new URL(`${issuer}/oauth/authorize`);
    authorizeUrl.searchParams.set('client_id', clientId);
    authorizeUrl.searchParams.set('redirect_uri', CLIENT.redirect_uris[0]);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('code_challenge', pkceChallenge(verifier));
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('resource', resource);
    authorizeUrl.searchParams.set('state', 'state-123');

    const authorize = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(authorize.status).toBe(302);
    const redirect = new URL(authorize.headers.get('location') ?? '');
    const code = redirect.searchParams.get('code') ?? '';
    expect(code.length).toBeGreaterThan(0);
    expect(redirect.searchParams.get('state')).toBe('state-123');

    // A wrong verifier fails and burns the code: PKCE is checked before use.
    const wrong = await fetch(`${issuer}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: CLIENT.redirect_uris[0],
        code_verifier: 'z'.repeat(50),
        resource,
      }),
    });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as Json).error).toBe('invalid_grant');

    const replay = await fetch(`${issuer}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: CLIENT.redirect_uris[0],
        code_verifier: verifier,
        resource,
      }),
    });
    expect(((await replay.json()) as Json).error).toBe('invalid_grant');

    // Fresh code, correct verifier.
    const second = await fetch(authorizeUrl, { redirect: 'manual' });
    const code2 = new URL(second.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const tokenRes = await fetch(`${issuer}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code2,
        client_id: clientId,
        redirect_uri: CLIENT.redirect_uris[0],
        code_verifier: verifier,
        resource,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as Json;
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.scope).toBe('treasury:read treasury:execute');
    const accessToken = tokens.access_token as string;

    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${accessToken}`,
    };

    const init = await fetch(resource, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'vitest', version: '1.0.0' },
        },
      }),
    });
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    const initBody = await readRpc(init);
    expect((initBody.result as Json).serverInfo).toMatchObject({ name: 'abundance-bank' });

    await fetch(resource, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sessionId! },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });

    const list = await fetch(resource, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sessionId! },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(list.status).toBe(200);
    const tools = await readRpc(list);
    const names = ((tools.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
    expect(names).toContain('get_entity');

    const call = await fetch(resource, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sessionId! },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_entity', arguments: { entityId: 'ent-helios-aic' } },
      }),
    });
    expect(call.status).toBe(200);
    const callBody = await readRpc(call);
    expect(JSON.stringify(callBody.result)).toContain('helios');

    const end = await fetch(resource, {
      method: 'DELETE',
      headers: { ...headers, 'mcp-session-id': sessionId! },
    });
    expect(end.status).toBe(204);

    const afterEnd = await fetch(resource, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sessionId! },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    });
    expect(afterEnd.status).toBe(404);
  });

  it('refuses a token request whose resource differs from the authorization request', async () => {
    const clientId = await registerClient();
    const verifierLocal = 'q'.repeat(50);
    const authorizeUrl = new URL(`${issuer}/oauth/authorize`);
    authorizeUrl.searchParams.set('client_id', clientId);
    authorizeUrl.searchParams.set('redirect_uri', CLIENT.redirect_uris[0]);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('code_challenge', pkceChallenge(verifierLocal));
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('resource', resource);
    const authorize = await fetch(authorizeUrl, { redirect: 'manual' });
    const code = new URL(authorize.headers.get('location') ?? '').searchParams.get('code') ?? '';

    const res = await fetch(`${issuer}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: CLIENT.redirect_uris[0],
        code_verifier: verifierLocal,
        resource: 'https://evil.example.com/mcp',
      }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as Json).error).toBe('invalid_target');
  });

  it('rotates refresh tokens and refuses the rotated one', async () => {
    const clientId = await registerClient();
    const verifierLocal = 'r'.repeat(50);
    const authorizeUrl = new URL(`${issuer}/oauth/authorize`);
    authorizeUrl.searchParams.set('client_id', clientId);
    authorizeUrl.searchParams.set('redirect_uri', CLIENT.redirect_uris[0]);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('code_challenge', pkceChallenge(verifierLocal));
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('resource', resource);
    const authorize = await fetch(authorizeUrl, { redirect: 'manual' });
    const code = new URL(authorize.headers.get('location') ?? '').searchParams.get('code') ?? '';

    const tokenRes = await fetch(`${issuer}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: CLIENT.redirect_uris[0],
        code_verifier: verifierLocal,
        resource,
      }),
    });
    const first = (await tokenRes.json()) as Json;

    const refreshed = await fetch(`${issuer}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: first.refresh_token as string,
        client_id: clientId,
        resource,
      }),
    });
    expect(refreshed.status).toBe(200);
    const second = (await refreshed.json()) as Json;
    expect(second.refresh_token).not.toBe(first.refresh_token);

    const replay = await fetch(`${issuer}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: first.refresh_token as string,
        client_id: clientId,
        resource,
      }),
    });
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as Json).error).toBe('invalid_grant');
  });

  it('refuses a tool call when the token has not been granted treasury:execute', async () => {
    const clientId = await registerClient();
    const verifierLocal = 'w'.repeat(50);
    const authorizeUrl = new URL(`${issuer}/oauth/authorize`);
    authorizeUrl.searchParams.set('client_id', clientId);
    authorizeUrl.searchParams.set('redirect_uri', CLIENT.redirect_uris[0]);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('code_challenge', pkceChallenge(verifierLocal));
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('resource', resource);
    authorizeUrl.searchParams.set('scope', 'treasury:read');
    const authorize = await fetch(authorizeUrl, { redirect: 'manual' });
    const code = new URL(authorize.headers.get('location') ?? '').searchParams.get('code') ?? '';

    const tokenRes = await fetch(`${issuer}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: CLIENT.redirect_uris[0],
        code_verifier: verifierLocal,
        resource,
      }),
    });
    const tokens = (await tokenRes.json()) as Json;
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${tokens.access_token as string}`,
    };
    const init = await fetch(resource, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vitest', version: '1' } },
      }),
    });
    const sessionId = init.headers.get('mcp-session-id')!;
    const call = await fetch(resource, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sessionId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_entity', arguments: { entityId: 'ent-helios-aic' } },
      }),
    });
    expect(call.status).toBe(403);
  });
});

describe('A6.4 — fail-closed configuration', () => {
  it('refuses to start without a signing secret', () => {
    expect(() =>
      createMcpHttpServer({ resource: 'https://bank.example.com/mcp', issuer: 'https://bank.example.com' })
    ).toThrow(McpOAuthConfigError);
  });

  it('refuses every authorize request when no consent handler is configured', async () => {
    const port = await probeFreePort();
    const s = createMcpHttpServer({
      resource: `http://127.0.0.1:${port}/mcp`,
      issuer: `http://127.0.0.1:${port}`,
      signingSecret: SECRET,
      bank: AbundanceBankEngine.withDemoState(),
    });
    await s.listen(port);
    try {
      const register = await fetch(`http://127.0.0.1:${port}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(CLIENT),
      });
      const clientId = ((await register.json()) as Json).client_id as string;
      const url = new URL(`http://127.0.0.1:${port}/oauth/authorize`);
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('redirect_uri', CLIENT.redirect_uris[0]);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('code_challenge', pkceChallenge('c'.repeat(43)));
      url.searchParams.set('code_challenge_method', 'S256');
      url.searchParams.set('resource', `http://127.0.0.1:${port}/mcp`);
      const res = await fetch(url, { redirect: 'manual' });
      expect(res.status).toBe(401);
      expect(((await res.json()) as Json).error).toBe('access_denied');
    } finally {
      await s.close();
    }
  });

  it('refuses non-loopback plain http as a resource', () => {
    expect(() =>
      createMcpHttpServer({
        resource: 'http://bank.example.com/mcp',
        issuer: 'https://bank.example.com',
        signingSecret: SECRET,
      })
    ).toThrow(McpOAuthConfigError);
  });
});
