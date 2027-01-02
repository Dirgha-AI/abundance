/**
 * The MCP surface: a real client over an in-memory transport, not a smoke test
 * that merely constructs the server. This is what an MCP host sees.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAbundanceMcpServer } from '../../src/mcp/server.js';

describe('Abundance MCP surface', () => {
  let client: Client;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const server = createAbundanceMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'vitest-mcp-client', version: '0.0.0' }, { capabilities: {} });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    close = async () => {
      await client.close();
      await server.close();
    };
  });

  afterAll(async () => {
    await close?.();
  });

  it('lists the seven treasury tools with JSON Schemas', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'create_escrow',
      'get_entity',
      'get_state',
      'list_listings',
      'list_proposals',
      'propose_kill_switch',
      'purchase_resource',
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ type: 'object' });
      expect(typeof tool.description).toBe('string');
    }
  });

  it('answers get_state with a treasury snapshot', async () => {
    const result = await client.callTool({ name: 'get_state', arguments: {} });
    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0]?.type).toBe('text');
    const snapshot = JSON.parse(content[0]!.text) as Record<string, unknown>;
    expect(snapshot).toHaveProperty('entities');
    expect(snapshot).toHaveProperty('agents');
    expect(snapshot).toHaveProperty('ledger');
  });

  it('refuses unknown tools instead of pretending they succeeded', async () => {
    const result = await client.callTool({ name: 'not_a_tool', arguments: {} });
    expect(result.isError).toBe(true);
  });

  it('rejects invalid arguments in the tool schema', async () => {
    const result = await client.callTool({ name: 'get_entity', arguments: {} });
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0]?.text).toMatch(/Invalid arguments/);
  });
});
