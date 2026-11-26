/**
 * Arniko pre-spend gate — fail-closed semantics.
 *
 * The gate authorizes treasury spend after a security scan. An unreachable or
 * broken scanner must refuse the spend, never authorize it. These tests pin that
 * invariant so a future refactor cannot quietly restore the old fail-open path.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ArnikoBridge } from '../../src/bridge/arniko-bridge.js';

const ORIGINAL_ENV = { ...process.env };

function stubFetch(impl: () => Promise<Response> | Response) {
  vi.stubGlobal('fetch', vi.fn(impl));
}

describe('ArnikoBridge — fail-closed pre-spend gate', () => {
  beforeEach(() => {
    delete process.env.ARNIKO_FAIL_OPEN;
    delete process.env.NODE_ENV;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...ORIGINAL_ENV };
  });

  it('refuses the spend when the scanner is unreachable', async () => {
    stubFetch(() => Promise.reject(new Error('ECONNREFUSED')));
    const result = await new ArnikoBridge().scanCode('code', 'task-1');
    expect(result.passed).toBe(false);
    expect(result.reason).toContain('failing closed');
  });

  it('refuses the spend when the scanner returns a 5xx', async () => {
    stubFetch(() => new Response('upstream error', { status: 503 }));
    const result = await new ArnikoBridge().scanCode('code', 'task-2');
    expect(result.passed).toBe(false);
  });

  it('refuses the spend when the scanner returns a malformed body', async () => {
    stubFetch(() => new Response('not json', { status: 200 }));
    const result = await new ArnikoBridge().scanCode('code', 'task-3');
    expect(result.passed).toBe(false);
  });

  it('still fails closed in production even with ARNIKO_FAIL_OPEN set', async () => {
    process.env.NODE_ENV = 'production';
    process.env.ARNIKO_FAIL_OPEN = 'true';
    stubFetch(() => Promise.reject(new Error('offline')));
    const result = await new ArnikoBridge().scanCode('code', 'task-4');
    expect(result.passed).toBe(false);
  });

  it('honours the explicit development fail-open opt-in', async () => {
    process.env.NODE_ENV = 'development';
    process.env.ARNIKO_FAIL_OPEN = 'true';
    stubFetch(() => Promise.reject(new Error('offline')));
    const result = await new ArnikoBridge().scanCode('code', 'task-5');
    expect(result.passed).toBe(true);
    expect(result.maturityScore).toBe(0);
  });

  it('passes a clean scan and blocks one with a critical finding', async () => {
    stubFetch(() => new Response(JSON.stringify({ findings: [] }), { status: 200 }));
    await expect(new ArnikoBridge().scanCode('clean', 't-clean')).resolves.toMatchObject({
      passed: true,
      maturityScore: 1,
    });

    stubFetch(
      () =>
        new Response(JSON.stringify({ findings: [{ severity: 'critical' }] }), { status: 200 })
    );
    const blocked = await new ArnikoBridge().scanCode('bad', 't-bad');
    expect(blocked.passed).toBe(false);
    expect(blocked.reason).toContain('Critical');
  });
});
