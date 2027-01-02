#!/usr/bin/env node
/**
 * `abundance` - the composable entry point.
 *
 * This is a thin shell over services that already exist; it does not
 * re-implement any treasury logic:
 *
 *   abundance serve    start the existing daemon and print its URL
 *   abundance mcp      speak MCP over stdio (same server as `abundance-mcp`)
 *   abundance health   GET /health from a running daemon
 *   abundance status   GET /status from a running daemon
 *
 * `serve` resolves its port from --port, then $ABUNDANCE_PORT, then $PORT,
 * then 3000, and prints one line naming the URL to probe (audit F15).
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

/** ANSI is for a human terminal only: honour NO_COLOR (presence, any value). */
export function useColor(
  stream: { isTTY?: boolean | undefined } = process.stdout,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.NO_COLOR !== undefined) return false;
  return Boolean(stream.isTTY);
}

/**
 * The one line an operator (or a supervisor parsing stdout) needs in order to
 * reach the daemon. Kept as a pure function so the shape is testable.
 */
export function serveBanner(
  port: number,
  options: { color?: boolean; host?: string } = {}
): string {
  const url = `http://${options.host ?? '127.0.0.1'}:${port}`;
  const color = options.color ?? useColor();
  const shown = color ? `\u001b[4m${url}\u001b[0m` : url;
  return `Listening at ${shown} (health: /health)`;
}

/**
 * Resolve the HTTP port before the daemon starts: --port beats
 * $ABUNDANCE_PORT, which beats $PORT, and 3000 is the default. A malformed
 * environment value fails loudly instead of letting the daemon bind NaN.
 */
export function resolveServePort(
  optionPort: number | undefined,
  env: NodeJS.ProcessEnv = process.env
): number {
  if (optionPort !== undefined) return optionPort;
  for (const name of ['ABUNDANCE_PORT', 'PORT'] as const) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new InvalidArgumentError(`${name} must be an integer in 1..65535, got "${raw}"`);
    }
    return port;
  }
  return 3000;
}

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
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    // A refused connection or a timeout is the common first-run case: the
    // daemon is not running yet. Name the URL and the next step instead of
    // letting the bare "fetch failed" reach the user.
    const detail =
      error instanceof Error && error.cause instanceof Error
        ? `${error.message}: ${error.cause.message}`
        : error instanceof Error
          ? error.message
          : String(error);
    throw new Error(
      `cannot reach the Abundance daemon at ${url.toString()}: ${detail}. Start it with \`abundance serve\` or pass the daemon's address with --url.`
    );
  }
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
    .description(
      [
        'Start the Abundance daemon (HTTP API).',
        '',
        'Port: --port, then $ABUNDANCE_PORT, then $PORT, then 3000.',
        'ABUNDANCE_PORT is the named environment variable; PORT is a fallback.',
        '',
        'Examples:',
        '  abundance serve --port 3019',
        '  ABUNDANCE_PORT=3019 abundance serve',
      ].join('\n')
    )
    .option(
      '-p, --port <port>',
      'HTTP port for the daemon (wins over $ABUNDANCE_PORT and $PORT)',
      (value: string) => {
        const port = Number.parseInt(value, 10);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new InvalidArgumentError(`port must be an integer in 1..65535, got "${value}"`);
        }
        return port;
      }
    )
    .action(async (options: { port?: number }) => {
      // The daemon reads PORT at startup (src/daemon/index.ts); setting it from
      // the CLI-resolved value makes --port and ABUNDANCE_PORT the documented
      // paths instead of two competing sources of truth.
      const port = resolveServePort(options.port);
      process.env.PORT = String(port);
      // Importing the daemon entry starts `main()`. The compiled file is
      // CommonJS, which tsc emits as require() for this dynamic import.
      const daemon = await import('../daemon/index.js');
      // Printed only after the daemon reports its socket bound and
      // listening, so an import/bind failure never claims a URL.
      await daemon.daemonListening;
      console.log(serveBanner(port));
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
