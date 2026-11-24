/**
 * structured-logger.ts — Structured JSON logger for Abundance Protocol 2.0
 *
 * Emits one JSON object per log line to stdout. Suitable for ingestion by
 * Loki, Datadog, Splunk, CloudWatch, or any JSON log pipeline.
 *
 * Fields:
 *   - level: "info" | "warn" | "error" | "debug"
 *   - msg: human-readable message
 *   - ts: ISO-8601 UTC timestamp
 *   - service: "abundance-protocol"
 *   - version: package version
 *   - pid, hostname: process metadata
 *   - ...any extra fields passed as the second argument
 */

import { env } from 'node:process';
import { hostname } from 'node:os';

const VERSION = (() => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require('../../package.json');
    return pkg.version as string;
  } catch {
    return '0.1.0';
  }
})();

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

function levelFromEnv(): LogLevel {
  const raw = (env.LOG_LEVEL || 'info').toLowerCase();
  if (raw in LEVEL_ORDER) return raw as LogLevel;
  return 'info';
}

const MIN_LEVEL = levelFromEnv();

function shouldLog(level: LogLevel): boolean {
  return LEVEL_ORDER[level] >= LEVEL_ORDER[MIN_LEVEL];
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Emit a structured JSON log line.
 *
 * @param level - Log severity
 * @param msg - Human-readable message
 * @param fields - Additional structured fields (merged into the JSON object)
 */
export function log(
  level: LogLevel,
  msg: string,
  fields: Record<string, unknown> = {}
): void {
  if (!shouldLog(level)) return;

  const entry: Record<string, unknown> = {
    level,
    msg,
    ts: new Date().toISOString(),
    service: 'abundance-protocol',
    version: VERSION,
    pid: process.pid,
    hostname: hostname(),
    ...fields,
  };

  process.stdout.write(safeStringify(entry) + '\n');
}

/** Debug-level log. */
export function debug(msg: string, fields?: Record<string, unknown>): void {
  log('debug', msg, fields);
}

/** Info-level log. */
export function info(msg: string, fields?: Record<string, unknown>): void {
  log('info', msg, fields);
}

/** Warn-level log. */
export function warn(msg: string, fields?: Record<string, unknown>): void {
  log('warn', msg, fields);
}

/** Error-level log. */
export function error(msg: string, fields?: Record<string, unknown>): void {
  log('error', msg, fields);
}

/**
 * Log an Error object with its stack trace and message as structured fields.
 */
export function logError(
  err: Error,
  context?: Record<string, unknown>
): void {
  error(err.message, {
    ...context,
    error_type: err.constructor.name,
    stack: err.stack,
  });
}

export { log as logger };
