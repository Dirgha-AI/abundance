/**
 * Tests for grant-integration modules:
 *   - x402 facilitator adapter (Coinbase grant)
 *   - ERC-20 token generalization / USDC (Circle grant)
 *   - IPFS audit WORM (Filecoin grant)
 *   - MCP server tool registration (AAIF)
 */

import { describe, it, expect } from 'vitest';
import { AbundanceX402Facilitator } from '../../src/payments/x402-facilitator.js';
import { SETTLEMENT_TOKENS } from '../../src/payments/onchain-verifier.js';
import { IpfsAuditWorm } from '../../src/audit/ipfs-worm.js';
import { createAbundanceMcpServer } from '../../src/mcp/server.js';
import type { AuditEvent } from '../../src/bank/types.js';

describe('x402 facilitator adapter', () => {
  it('reports local mode when no facilitator URL is configured', () => {
    const facilitator = new AbundanceX402Facilitator();
    expect(facilitator.isRemote()).toBe(false);
  });

  it('reports supported schemes and networks', () => {
    const facilitator = new AbundanceX402Facilitator();
    const supported = facilitator.supported();
    expect(supported.schemes).toContain('exact');
    expect(supported.networks.length).toBeGreaterThan(0);
  });

  it('rejects local verification without on-chain expectations', async () => {
    const facilitator = new AbundanceX402Facilitator();
    const result = await facilitator.verify(
      { scheme: 'exact', network: 'qday-aevum', payload: {} },
      {
        scheme: 'exact',
        network: 'qday-aevum',
        maxAmountRequired: '1000000',
        resource: '/api/x402/resource/mkt-1',
        payTo: '0x0000000000000000000000000000000000000001',
        asset: 'tUSD8',
      }
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toContain('requires');
  });

  it('local settle returns the provided txHash', async () => {
    const facilitator = new AbundanceX402Facilitator();
    const result = await facilitator.settle(
      { scheme: 'exact', network: 'qday-aevum', payload: {} },
      {
        scheme: 'exact',
        network: 'qday-aevum',
        maxAmountRequired: '1000000',
        resource: '/r',
        payTo: '0x0000000000000000000000000000000000000001',
        asset: 'tUSD8',
      },
      '0xdeadbeef'
    );
    expect(result.success).toBe(true);
    expect(result.txHash).toBe('0xdeadbeef');
  });
});

describe('settlement token registry (USDC support)', () => {
  it('includes tUSD8 and USDC', () => {
    expect(SETTLEMENT_TOKENS.tUSD8).toBeDefined();
    expect(SETTLEMENT_TOKENS.USDC).toBeDefined();
    expect(SETTLEMENT_TOKENS.USDC.decimals).toBe(6);
  });

  it('USDC has a contract address', () => {
    expect(SETTLEMENT_TOKENS.USDC.contract).toMatch(/^0x/);
  });
});

describe('IPFS audit WORM', () => {
  const events: AuditEvent[] = [
    { id: 'a2', entityId: 'ent-1', actor: 'agent', action: 'PAY', outcome: 'allowed', detail: 'd', timestamp: '2026-01-01T00:00:00Z' },
    { id: 'a1', entityId: 'ent-1', actor: 'agent', action: 'PAY', outcome: 'blocked', detail: 'd', timestamp: '2026-01-01T00:00:01Z' },
  ];

  it('reports no CID when no client is configured, and a stable batch hash', async () => {
    const worm = new IpfsAuditWorm();
    expect(worm.isConfigured()).toBe(false);
    const r1 = await worm.export(events);
    const r2 = await worm.export(events);
    // A null CID means "not exported". A fabricated `bafy…` string would be a fake address.
    expect(r1.cid).toBeNull();
    expect(r1.batchHash).toBe(r2.batchHash); // deterministic
    expect(r1.count).toBe(2);
    expect(r1.batchHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects empty batches', async () => {
    const worm = new IpfsAuditWorm();
    await expect(worm.export([])).rejects.toThrow(/No audit events/);
  });
});

describe('MCP server', () => {
  it('registers treasury tools', () => {
    const server = createAbundanceMcpServer();
    expect(server).toBeDefined();
    // McpServer exposes registered tools via internal server; smoke test that
    // construction with all tools succeeds without throwing.
    expect(typeof (server as unknown as { tool: unknown }).tool).toBe('function');
  });
});