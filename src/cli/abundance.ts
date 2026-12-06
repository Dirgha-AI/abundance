#!/usr/bin/env node
/**
 * `abundance` - the composable entry point.
 *
 * This is a thin shell over services that already exist; it does not
 * re-implement any treasury logic:
 *
 *   abundance serve    start the existing daemon (HTTP API on :3000)
 *   abundance mcp      speak MCP over stdio (same server as `abundance-mcp`)
 *   abundance health   GET /health from a running daemon
 *   abundance status   GET /status from a running daemon
 *
 * The daemon itself is still `node dist/daemon/index.js`; this bin exists so an
 * agent framework, a supervisor, or a human can compose Abundance without
 * knowing that path.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import { runStdioServer } from '../mcp/server.js';

export const DEFAULT_BASE_URL = process.env.ABUNDANCE_URL ?? 'http://127.0.0.1:3000';

export interface ProbeResult {
  ok: boolean;
  status: number;
  body: unknown;
}

/** Read the package version without assuming ESM or CJS module metadata. */
export function packageVersion(): string {
  const fromNpm = process.env.npm_package_version;
  if (fromNpm) return fromNpm;

  const candidates = [join(process.cwd(), 'package.json')];
  const invoked = process.argv[1];
  if (invoked) {
    const here = dirname(invoked);
    candidates.push(join(here, '..', 'package.json'), join(here, '..', '..', 'package.json'));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string') return parsed.version;
    } catch {
      // Try the next candidate.
    }
  }
  return '0.0.0';
}

/** GET a daemon route and parse JSON when the response is JSON. */
export async function probe(
  baseUrl: string,
  path: string,
  timeoutMs = 3000
): Promise<ProbeResult> {
  const url = new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    // Keep the raw body; a non-JSON 200 is still worth printing.
  }
  return { ok: response.ok, status: response.status, body };
}

export function createCli(): Command {
  const program = new Command();

  program
    .name('abundance')
    .description('Non-custodial spend authority: policy, settlement and audit evidence for autonomous operations')
    .version(packageVersion());

  program
    .command('serve')
    .description('Start the Abundance daemon (HTTP API; default port 3000, or $PORT)')
    .option('-p, --port <port>', 'HTTP port for the daemon (sets PORT before startup)', (value: string) => {
      const port = Number.parseInt(value, 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new InvalidArgumentError(`port must be an integer in 1..65535, got "${value}"`);
      }
      return port;
    })
    .action(async (options: { port?: number }) => {
      // The daemon reads PORT at startup (src/daemon/index.ts); --port is
      // the documented way to choose it, instead of a silent fixed 3000.
      if (options.port !== undefined) process.env.PORT = String(options.port);
      const effective = options.port ?? process.env.PORT ?? '3000';
      console.log(`[abundance] daemon HTTP API on http://127.0.0.1:${effective} (/health to probe)`);
      // Importing the daemon entry starts `main()`. The compiled file is
      // CommonJS, which tsc emits as require() for this dynamic import.
      await import('../daemon/index.js');
    });

  program
    .command('mcp')
    .description('Run the treasury MCP server over stdio')
    .allowUnknownOption(true)
    .argument('[args...]', 'arguments forwarded to the MCP server (--help, --version)')
    .action(async (args: string[]) => {
      await runStdioServer(args);
    });

  program
    .command('health')
    .description('Probe a running daemon GET /health')
    .option('-u, --url <url>', 'base URL of the daemon', DEFAULT_BASE_URL)
    .action(async (options: { url: string }) => {
      const result = await probe(options.url, '/health');
      console.log(JSON.stringify(result.body, null, 2));
      if (!result.ok) process.exitCode = 1;
    });

  program
    .command('status')
    .description('Probe a running daemon GET /status')
    .option('-u, --url <url>', 'base URL of the daemon', DEFAULT_BASE_URL)
    .action(async (options: { url: string }) => {
      const result = await probe(options.url, '/status');
      console.log(JSON.stringify(result.body, null, 2));
      if (!result.ok) process.exitCode = 1;
    });

  return program;
}

async function main(): Promise<void> {
  await createCli().parseAsync(process.argv);
}

const invokedPath = process.argv[1] ?? '';
if (/(?:^|[\\/])abundance\.(?:ts|js)$/.test(invokedPath)) {
  main().catch((err) => {
    console.error('[abundance] fatal:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
