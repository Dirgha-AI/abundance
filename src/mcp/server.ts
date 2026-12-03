#!/usr/bin/env node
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
 * Tools are registered on the protocol handlers directly rather than through
 * `McpServer.tool()`. The SDK's `ToolCallback` type instantiates enough of the
 * zod v3/v4 compatibility graph to exceed TypeScript's instantiation depth
 * (TS2589) under `strict`, which made this file unrepresentable to `tsc`.
 * Argument validation is unchanged: every handler parses its input with the
 * same zod schema before calling the engine.
 *
 * Run: `abundance mcp` (installed bin, stdio transport), or
 *   `npx tsx src/mcp/server.ts` from a checkout.
 *   `abundance-mcp --help` prints usage and exits immediately.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { AbundanceBankEngine } from '../bank/engine.js';

const SERVER_VERSION = '2.0.0';

interface TreasuryTool {
  definition: Tool;
  run: (args: Record<string, unknown>) => CallToolResult | Promise<CallToolResult>;
}

/** ASCII-only usage, printed before any transport is opened. */
function printUsage(): void {
  console.log(`Abundance Bank MCP server

Usage:
  abundance mcp [options]        (installed bin)
  abundance-mcp [options]
  npx tsx src/mcp/server.ts [options]

With no options, the server speaks MCP over stdin/stdout (stdio transport).
stdout is the protocol channel; startup logs go to stderr.

Options:
  -h, --help     Print this usage and exit 0
  -v, --version  Print the server version and exit 0

Tools (6):
  get_state          Full treasury snapshot, optionally scoped by entityId
  get_entity         One entity's policy and balances
  list_listings      Marketplace listings, optionally filtered by category
  create_escrow      Lock funds in a 70/20/10 compute escrow
  propose_kill_switch  Propose a 2-of-3 custody kill-switch toggle
  list_proposals     Pending custody proposals for an entity

Environment:
  NODE_ENV=production          Production policy checks
  DATABASE_URL, NEON_DATABASE_URL  Optional durable persistence
  LIT_API_KEY, LIT_HUB_URL     Optional Lit signing credentials
  MCP_OAUTH_SIGNING_SECRET     OAuth signing secret for the HTTP transport
`);
}

function text(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function failure(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function thrown(err: unknown): CallToolResult {
  return failure(`Error: ${err instanceof Error ? err.message : String(err)}`);
}

const getStateInput = z.object({ entityId: z.string().optional() });
const getEntityInput = z.object({ entityId: z.string() });
const listListingsInput = z.object({ category: z.string().optional() });
const createEscrowInput = z.object({
  entityId: z.string(),
  payerAgentId: z.string(),
  workerName: z.string(),
  workerAddress: z.string(),
  description: z.string(),
  amountTusd8: z.number(),
});
const proposeKillSwitchInput = z.object({
  entityId: z.string(),
  killSwitchActive: z.boolean(),
  proposedBy: z.string(),
});
const listProposalsInput = z.object({ entityId: z.string() });

function treasuryTools(bank: AbundanceBankEngine): TreasuryTool[] {
  return [
    {
      definition: {
        name: 'get_state',
        description:
          'Get the full Abundance Bank treasury snapshot (entities, agents, escrows, schedules, ledger). Optionally scope to an entityId.',
        inputSchema: {
          type: 'object',
          properties: { entityId: { type: 'string' } },
          additionalProperties: false,
        },
      },
      run: (args) => {
        const parsed = getStateInput.safeParse(args);
        if (!parsed.success) return failure(`Invalid arguments: ${parsed.error.message}`);
        const entityId = parsed.data.entityId;
        const snapshot = bank.getSnapshot();
        if (!entityId) return text(snapshot);
        return text({
          ...snapshot,
          entities: snapshot.entities.filter((e) => e.id === entityId),
          agents: snapshot.agents.filter((a) => a.entityId === entityId),
          escrows: snapshot.escrows.filter((e) => e.entityId === entityId),
          schedules: snapshot.schedules.filter((s) => s.entityId === entityId),
          ledger: snapshot.ledger.filter((t) => t.entityId === entityId),
        });
      },
    },
    {
      definition: {
        name: 'get_entity',
        description: "Get one entity's policy and balances by ID.",
        inputSchema: {
          type: 'object',
          properties: { entityId: { type: 'string' } },
          required: ['entityId'],
          additionalProperties: false,
        },
      },
      run: (args) => {
        const parsed = getEntityInput.safeParse(args);
        if (!parsed.success) return failure(`Invalid arguments: ${parsed.error.message}`);
        try {
          return text(bank.getEntity(parsed.data.entityId));
        } catch (err) {
          return thrown(err);
        }
      },
    },
    {
      definition: {
        name: 'list_listings',
        description: 'List marketplace listings (optionally filtered by category).',
        inputSchema: {
          type: 'object',
          properties: { category: { type: 'string' } },
          additionalProperties: false,
        },
      },
      run: (args) => {
        const parsed = listListingsInput.safeParse(args);
        if (!parsed.success) return failure(`Invalid arguments: ${parsed.error.message}`);
        const { category } = parsed.data;
        const snapshot = bank.getSnapshot();
        const listings = category
          ? snapshot.listings.filter((l) => l.category === category)
          : snapshot.listings;
        return text(listings);
      },
    },
    {
      definition: {
        name: 'create_escrow',
        description:
          'Lock funds in a 70/20/10 compute escrow (requires an authorized session in production; this MCP path is for agent-initiated drafts).',
        inputSchema: {
          type: 'object',
          properties: {
            entityId: { type: 'string' },
            payerAgentId: { type: 'string' },
            workerName: { type: 'string' },
            workerAddress: { type: 'string' },
            description: { type: 'string' },
            amountTusd8: { type: 'number' },
          },
          required: [
            'entityId',
            'payerAgentId',
            'workerName',
            'workerAddress',
            'description',
            'amountTusd8',
          ],
          additionalProperties: false,
        },
      },
      run: async (args) => {
        const parsed = createEscrowInput.safeParse(args);
        if (!parsed.success) return failure(`Invalid arguments: ${parsed.error.message}`);
        const { entityId, payerAgentId, workerName, workerAddress, description, amountTusd8 } =
          parsed.data;
        try {
          const result = await bank.createEscrowJob({
            entityId,
            payerAgentId,
            workerName,
            workerAddress: workerAddress as `0x${string}`,
            description,
            amountTusd8,
          });
          return text(result);
        } catch (err) {
          return thrown(err);
        }
      },
    },
    {
      definition: {
        name: 'propose_kill_switch',
        description:
          'Propose a 2-of-3 custody kill-switch toggle. The proposer must be a signer on the entity policy.',
        inputSchema: {
          type: 'object',
          properties: {
            entityId: { type: 'string' },
            killSwitchActive: { type: 'boolean' },
            proposedBy: { type: 'string' },
          },
          required: ['entityId', 'killSwitchActive', 'proposedBy'],
          additionalProperties: false,
        },
      },
      run: async (args) => {
        const parsed = proposeKillSwitchInput.safeParse(args);
        if (!parsed.success) return failure(`Invalid arguments: ${parsed.error.message}`);
        const { entityId, killSwitchActive, proposedBy } = parsed.data;
        try {
          const result = await bank.proposeKillSwitchToggle({
            entityId,
            killSwitchActive,
            proposedBy,
          });
          return text(result);
        } catch (err) {
          return thrown(err);
        }
      },
    },
    {
      definition: {
        name: 'list_proposals',
        description: 'List pending 2-of-3 custody proposals for an entity.',
        inputSchema: {
          type: 'object',
          properties: { entityId: { type: 'string' } },
          required: ['entityId'],
          additionalProperties: false,
        },
      },
      run: async (args) => {
        const parsed = listProposalsInput.safeParse(args);
        if (!parsed.success) return failure(`Invalid arguments: ${parsed.error.message}`);
        return text(await bank.listPendingCustodyProposals(parsed.data.entityId));
      },
    },
  ];
}

export function createAbundanceMcpServer(
  bank: AbundanceBankEngine = new AbundanceBankEngine()
): McpServer {
  const server = new McpServer({
    name: 'abundance-bank',
    version: SERVER_VERSION,
  });

  const tools = treasuryTools(bank);
  const byName = new Map(tools.map((tool) => [tool.definition.name, tool]));

  server.server.registerCapabilities({ tools: {} });
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((tool) => tool.definition),
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = byName.get(request.params.name);
    if (!tool) return failure(`Unknown tool: ${request.params.name}`);
    return tool.run(request.params.arguments ?? {});
  });

  return server;
}

/**
 * Run the MCP server over stdio (for Claude Desktop / AAIF clients).
 *
 * Exported so `abundance mcp` and the `abundance-mcp` bin share this exact
 * entry point instead of each re-implementing the transport setup.
 */
export async function runStdioServer(argv: string[] = process.argv.slice(2)): Promise<void> {
  // Answer probes before connecting stdio. Without this fast path, `--help`
  // starts a live transport that reads stdin forever and prints nothing.
  if (argv.includes('--help') || argv.includes('-h')) {
    printUsage();
    return;
  }
  if (argv.includes('--version') || argv.includes('-v')) {
    console.log(`abundance-bank-mcp ${SERVER_VERSION}`);
    return;
  }

  const server = createAbundanceMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stderr is safe for logs; stdout is the MCP protocol channel.
  console.error('[abundance-mcp] Abundance Bank MCP server running on stdio');
}

// Only auto-run when executed directly (not when imported by tests or the CLI).
// Matches both the TypeScript source under tsx and the compiled dist file.
const invokedPath = process.argv[1] ?? '';
if (/(?:^|[\\/])server\.(?:ts|js)$/.test(invokedPath)) {
  runStdioServer().catch((err) => {
    console.error('[abundance-mcp] fatal:', err);
    process.exit(1);
  });
}
