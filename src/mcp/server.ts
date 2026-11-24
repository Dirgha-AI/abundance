/**
 * Abundance Bank MCP Server
 *
 * Exposes treasury operations over the Model Context Protocol so AI agents
 * and agentic frameworks (Claude, the Agentic AI Foundation ecosystem, any
 * MCP client) can query and act on an Abundance Bank treasury.
 *
 * Why this exists (AAIF requirement):
 *   - The Agentic AI Foundation is "the home of MCP"; contributing a treasury
 *     MCP server packages Abundance Bank as a standard agent tool surface.
 *
 * Tools exposed:
 *   - get_state        — full treasury snapshot (scoped by entityId)
 *   - get_entity       — one entity's policy and balances
 *   - list_listings    — marketplace listings
 *   - create_escrow    — lock funds in 70/20/10 escrow
 *   - propose_kill_switch — propose a 2-of-3 custody kill-switch toggle
 *   - list_proposals   — pending custody proposals for an entity
 *
 * Run: `npx tsx src/mcp/server.ts` (stdio transport).
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { AbundanceBankEngine } from '../bank/engine.js';

export function createAbundanceMcpServer(
  bank: AbundanceBankEngine = new AbundanceBankEngine()
): McpServer {
  const server = new McpServer({
    name: 'abundance-bank',
    version: '2.0.0',
  });

  server.tool(
    'get_state',
    'Get the full Abundance Bank treasury snapshot (entities, agents, escrows, schedules, ledger). Optionally scope to an entityId.',
    { entityId: z.string().optional() },
    async ({ entityId }) => {
      const snapshot = bank.getSnapshot();
      if (!entityId) {
        return { content: [{ type: 'text', text: JSON.stringify(snapshot, null, 2) }] };
      }
      const scoped = {
        ...snapshot,
        entities: snapshot.entities.filter((e) => e.id === entityId),
        agents: snapshot.agents.filter((a) => a.entityId === entityId),
        escrows: snapshot.escrows.filter((e) => e.entityId === entityId),
        schedules: snapshot.schedules.filter((s) => s.entityId === entityId),
        ledger: snapshot.ledger.filter((t) => t.entityId === entityId),
      };
      return { content: [{ type: 'text', text: JSON.stringify(scoped, null, 2) }] };
    }
  );

  server.tool(
    'get_entity',
    "Get one entity's policy and balances by ID.",
    { entityId: z.string() },
    async ({ entityId }) => {
      try {
        const entity = bank.getEntity(entityId);
        return { content: [{ type: 'text', text: JSON.stringify(entity, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'list_listings',
    'List marketplace listings (optionally filtered by category).',
    { category: z.string().optional() },
    async ({ category }) => {
      const snapshot = bank.getSnapshot();
      const listings = category
        ? snapshot.listings.filter((l) => l.category === category)
        : snapshot.listings;
      return { content: [{ type: 'text', text: JSON.stringify(listings, null, 2) }] };
    }
  );

  server.tool(
    'create_escrow',
    'Lock funds in a 70/20/10 compute escrow (requires an authorized session in production; this MCP path is for agent-initiated drafts).',
    {
      entityId: z.string(),
      payerAgentId: z.string(),
      workerName: z.string(),
      workerAddress: z.string(),
      description: z.string(),
      amountTusd8: z.number(),
    },
    async ({ entityId, payerAgentId, workerName, workerAddress, description, amountTusd8 }) => {
      try {
        const result = await bank.createEscrowJob({
          entityId,
          payerAgentId,
          workerName,
          workerAddress: workerAddress as `0x${string}`,
          description,
          amountTusd8,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'propose_kill_switch',
    'Propose a 2-of-3 custody kill-switch toggle. The proposer must be a signer on the entity policy.',
    {
      entityId: z.string(),
      killSwitchActive: z.boolean(),
      proposedBy: z.string(),
    },
    async ({ entityId, killSwitchActive, proposedBy }) => {
      try {
        const result = await bank.proposeKillSwitchToggle({
          entityId,
          killSwitchActive,
          proposedBy,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'list_proposals',
    'List pending 2-of-3 custody proposals for an entity.',
    { entityId: z.string() },
    async ({ entityId }) => {
      const proposals = bank.listPendingCustodyProposals(entityId);
      return { content: [{ type: 'text', text: JSON.stringify(proposals, null, 2) }] };
    }
  );

  return server;
}

/** Run the MCP server over stdio (for Claude Desktop / AAIF clients). */
async function main() {
  const server = createAbundanceMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stderr is safe for logs; stdout is the MCP protocol channel.
  console.error('[abundance-mcp] Abundance Bank MCP server running on stdio');
}

// Only auto-run when executed directly (not when imported by tests).
if (process.argv[1] && process.argv[1].endsWith('server.ts')) {
  main().catch((err) => {
    console.error('[abundance-mcp] fatal:', err);
    process.exit(1);
  });
}