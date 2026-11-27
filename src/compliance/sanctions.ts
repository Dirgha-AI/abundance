/**
 * Sanctions / KYB screening against a self-hosted OpenSanctions `yente`
 * instance (https://github.com/opensanctions/yente, MIT licensed).
 *
 * `yente` exposes the same `POST /match/<dataset>` query-by-example endpoint as
 * the hosted OpenSanctions API: you describe a person or company in
 * FollowTheMoney terms and get back ranked candidates with a `score`.
 *
 * Fail-closed is the whole point of this module. A screener that cannot answer
 * — disabled by configuration, unreachable, slow, non-2xx, or answering with a
 * body we do not understand — throws `ScreeningUnavailableError`. Callers must
 * treat that as "screening was not performed" and refuse to proceed. It is
 * never "no matches". There is exactly one HTTP attempt per screen: no retries,
 * no backoff storm against a service that is already unhealthy.
 */

const DEFAULT_DATASET = 'default';
const DEFAULT_THRESHOLD = 0.85;
const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Risk topics a sanctions screen cares about. Scoping the candidate pool this
 * way is what yente's documentation recommends over relying on dataset names,
 * because sanctions sources also list secondary entities that are not
 * themselves designated.
 */
const DEFAULT_TOPICS = ['sanction', 'sanction.linked', 'debarment'];

export type SanctionsMode = 'yente' | 'disabled';

/** Configuration is wrong (as opposed to the upstream service being down). */
export class SanctionsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SanctionsConfigError';
  }
}

/** Screening could not be performed. Callers must refuse, never assume clear. */
export class ScreeningUnavailableError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Sanctions screening unavailable: ${reason}`);
    this.name = 'ScreeningUnavailableError';
    this.reason = reason;
  }
}

export interface SanctionsScreenerOptions {
  /** yente base URL, e.g. `http://localhost:8000`. Required unless disabled. */
  baseUrl: string;
  mode?: SanctionsMode;
  /** Dataset scope in the URL path. `default` is yente's full deduplicated collection. */
  dataset?: string;
  /** Scores at or above this are hits. Default 0.85. */
  threshold?: number;
  timeoutMs?: number;
  topics?: string[];
  fetchImpl?: typeof fetch;
}

export interface PersonScreenInput {
  name: string;
  aliases?: string[];
  country?: string;
  /** ISO date or year; yente accepts partial dates. */
  dob?: string;
}

export interface OrganizationScreenInput {
  name: string;
  aliases?: string[];
  country?: string;
}

export interface SanctionsMatch {
  entityId: string;
  /** Entity caption as OpenSanctions stores it. */
  name: string;
  /** The spelling yente reports as the candidate side of the name match. */
  matchedName: string;
  score: number;
  /** Primary source dataset, from the entity's `datasets` list. */
  dataset: string;
  datasets: string[];
  schema: string;
}

export interface ScreeningOutcome {
  screenedAt: string;
  provider: 'yente';
  dataset: string;
  threshold: number;
  /** True when at least one candidate scored at or above the threshold. */
  matchFound: boolean;
  /** Candidates at or above the threshold, best score first. */
  matches: SanctionsMatch[];
  /** Best candidate score seen, including below-threshold candidates. */
  topScore: number;
}

interface YenteMatchResult {
  id?: unknown;
  caption?: unknown;
  schema?: unknown;
  datasets?: unknown;
  score?: unknown;
  explanations?: { name_match?: { candidate?: unknown } };
}

interface YenteMatchResponse {
  responses?: {
    q?: {
      status?: unknown;
      results?: unknown;
    };
  };
}

export type SanctionsEnvironment = Record<string, string | undefined>;

export interface SanctionsStatus {
  mode: SanctionsMode | 'refused';
  /** True when a yente URL is configured, so a screen could actually run. */
  configured: boolean;
  threshold: number;
  dataset: string;
  /** Why the configuration is refused, when `mode` is `refused`. */
  reason?: string;
}

/**
 * Resolve the operating mode. `disabled` is refused under NODE_ENV=production:
 * a production treasury must not be able to silently stop screening.
 */
export function resolveSanctionsMode(env: SanctionsEnvironment = process.env): SanctionsMode {
  const raw = (env.SANCTIONS_MODE ?? '').trim().toLowerCase();
  if (raw === '') return 'yente';
  if (raw !== 'yente' && raw !== 'disabled') {
    throw new SanctionsConfigError(
      `SANCTIONS_MODE must be "yente" or "disabled", got "${env.SANCTIONS_MODE}"`
    );
  }
  if (raw === 'disabled' && (env.NODE_ENV ?? '').trim().toLowerCase() === 'production') {
    throw new SanctionsConfigError(
      'SANCTIONS_MODE=disabled is refused when NODE_ENV=production: a production deployment must screen counterparties'
    );
  }
  return raw;
}

function parseThreshold(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_THRESHOLD;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > 1) {
    throw new SanctionsConfigError(
      `SANCTIONS_THRESHOLD must be a number in (0, 1], got "${raw}"`
    );
  }
  return value;
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SanctionsConfigError(`SANCTIONS_YENTE_URL is not a valid URL: "${raw}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SanctionsConfigError(
      `SANCTIONS_YENTE_URL must be http or https, got "${parsed.protocol}"`
    );
  }
  return trimmed;
}

/**
 * Non-throwing description of the screening configuration, for the compliance
 * summary an auditor reads. A `refused` mode is reported as such instead of
 * pretending screening is on.
 */
export function describeSanctionsEnvironment(
  env: SanctionsEnvironment = process.env
): SanctionsStatus {
  try {
    const mode = resolveSanctionsMode(env);
    const threshold = parseThreshold(env.SANCTIONS_THRESHOLD);
    if (mode === 'disabled') {
      return { mode, configured: false, threshold, dataset: DEFAULT_DATASET };
    }
    const url = (env.SANCTIONS_YENTE_URL ?? '').trim();
    if (url === '') {
      return { mode, configured: false, threshold, dataset: DEFAULT_DATASET };
    }
    normalizeBaseUrl(url);
    return { mode, configured: true, threshold, dataset: DEFAULT_DATASET };
  } catch (err) {
    return {
      mode: 'refused',
      configured: false,
      threshold: DEFAULT_THRESHOLD,
      dataset: DEFAULT_DATASET,
      reason: (err as Error).message,
    };
  }
}

export class SanctionsScreener {
  readonly threshold: number;
  private readonly mode: SanctionsMode;
  private readonly baseUrl: string;
  private readonly dataset: string;
  private readonly timeoutMs: number;
  private readonly topics: string[];
  private readonly fetchImpl: typeof fetch;

  constructor(options: SanctionsScreenerOptions) {
    this.mode = options.mode ?? 'yente';
    this.threshold = options.threshold ?? DEFAULT_THRESHOLD;
    if (!Number.isFinite(this.threshold) || this.threshold <= 0 || this.threshold > 1) {
      throw new SanctionsConfigError(
        `Sanctions threshold must be in (0, 1], got ${options.threshold}`
      );
    }
    this.dataset = options.dataset?.trim() || DEFAULT_DATASET;
    if (!/^[a-z0-9_.-]+$/i.test(this.dataset)) {
      throw new SanctionsConfigError(`Invalid yente dataset name: "${this.dataset}"`);
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.topics = options.topics ?? DEFAULT_TOPICS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.baseUrl = this.mode === 'disabled' ? '' : normalizeBaseUrl(options.baseUrl);
  }

  /** Build a screener from process configuration. Throws `SanctionsConfigError`. */
  static fromEnv(env: SanctionsEnvironment = process.env): SanctionsScreener {
    const mode = resolveSanctionsMode(env);
    const threshold = parseThreshold(env.SANCTIONS_THRESHOLD);
    if (mode === 'disabled') {
      return new SanctionsScreener({ mode, baseUrl: '', threshold });
    }
    const baseUrl = (env.SANCTIONS_YENTE_URL ?? '').trim();
    if (baseUrl === '') {
      throw new SanctionsConfigError(
        'SANCTIONS_YENTE_URL is required unless SANCTIONS_MODE=disabled'
      );
    }
    return new SanctionsScreener({ mode, baseUrl, threshold });
  }

  async screenPerson(input: PersonScreenInput): Promise<ScreeningOutcome> {
    const names = collectNames(input.name, input.aliases);
    const properties: Record<string, string[]> = { name: names };
    if (input.dob?.trim()) properties.birthDate = [input.dob.trim()];
    if (input.country?.trim()) properties.country = [input.country.trim()];
    return this.match('Person', properties);
  }

  async screenOrganization(input: OrganizationScreenInput): Promise<ScreeningOutcome> {
    const names = collectNames(input.name, input.aliases);
    const properties: Record<string, string[]> = { name: names };
    if (input.country?.trim()) properties.jurisdiction = [input.country.trim()];
    return this.match('Company', properties);
  }

  private async match(
    schema: 'Person' | 'Company',
    properties: Record<string, string[]>
  ): Promise<ScreeningOutcome> {
    if (this.mode === 'disabled') {
      throw new ScreeningUnavailableError(
        'screening disabled by SANCTIONS_MODE=disabled'
      );
    }

    const url = new URL(`${this.baseUrl}/match/${this.dataset}`);
    url.searchParams.set('threshold', String(this.threshold));
    for (const topic of this.topics) url.searchParams.append('topics', topic);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    let body: string;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ queries: { q: { schema, properties } } }),
        signal: controller.signal,
      });
      body = await response.text();
    } catch (err) {
      if (controller.signal.aborted) {
        throw new ScreeningUnavailableError(
          `yente at ${this.baseUrl} did not answer within ${this.timeoutMs}ms`
        );
      }
      throw new ScreeningUnavailableError(
        `yente at ${this.baseUrl} is unreachable: ${(err as Error).message}`
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new ScreeningUnavailableError(
        `yente ${response.status} from POST /match/${this.dataset}`
      );
    }

    let payload: YenteMatchResponse;
    try {
      payload = JSON.parse(body) as YenteMatchResponse;
    } catch {
      throw new ScreeningUnavailableError('yente returned a body that is not JSON');
    }

    const answer = payload?.responses?.q;
    if (!answer || typeof answer !== 'object' || !Array.isArray(answer.results)) {
      throw new ScreeningUnavailableError(
        'yente response is missing responses.q.results'
      );
    }
    if (answer.status !== undefined && answer.status !== 200) {
      throw new ScreeningUnavailableError(
        `yente reported status ${String(answer.status)} for the match query`
      );
    }

    const matches: SanctionsMatch[] = [];
    let topScore = 0;
    for (const raw of answer.results as YenteMatchResult[]) {
      if (!raw || typeof raw.id !== 'string' || typeof raw.score !== 'number' || !Number.isFinite(raw.score)) {
        throw new ScreeningUnavailableError(
          'yente returned a candidate without a string id and numeric score'
        );
      }
      topScore = Math.max(topScore, raw.score);
      if (raw.score < this.threshold) continue;
      const datasets = Array.isArray(raw.datasets)
        ? raw.datasets.filter((d): d is string => typeof d === 'string')
        : [];
      const caption = typeof raw.caption === 'string' ? raw.caption : '';
      const candidate = raw.explanations?.name_match?.candidate;
      matches.push({
        entityId: raw.id,
        name: caption,
        matchedName: typeof candidate === 'string' ? candidate : caption,
        score: raw.score,
        dataset: datasets[0] ?? this.dataset,
        datasets,
        schema: typeof raw.schema === 'string' ? raw.schema : schema,
      });
    }
    matches.sort((a, b) => b.score - a.score);

    return {
      screenedAt: new Date().toISOString(),
      provider: 'yente',
      dataset: this.dataset,
      threshold: this.threshold,
      matchFound: matches.length > 0,
      matches,
      topScore,
    };
  }
}

function collectNames(name: string, aliases?: string[]): string[] {
  const trimmed = name.trim();
  if (trimmed === '') {
    throw new TypeError('screening requires a non-empty name');
  }
  const names = [trimmed];
  for (const alias of aliases ?? []) {
    const value = alias.trim();
    if (value !== '' && !names.includes(value)) names.push(value);
  }
  return names;
}
