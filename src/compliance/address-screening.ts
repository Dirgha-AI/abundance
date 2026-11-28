/**
 * A6.5 — wallet (address-layer) screening.
 *
 * Name screening answers "is this company on a list". It does not answer "is the
 * wallet I am about to pay a sanctioned address", and for a treasury paying
 * worker addresses out of an escrow the second question is the one that carries
 * strict liability — OFAC's 50 Percent Rule blocks an entity that appears on no
 * list at all. This module is the address layer the compliance doc (§2.1.2)
 * says is absent.
 *
 * Design rules, same as `sanctions.ts`:
 *   - **Fail closed.** No configured provider, a timeout, a 5xx, a verdict we do
 *     not recognise: the caller gets `AddressScreeningUnavailableError` and the
 *     payment must not settle. "We could not screen" is never "clear".
 *   - **Never name a provider we did not call.** The provider id comes from the
 *     adapter that actually answered, and `datasetVersion` is whatever that
 *     adapter reported. If the vendor does not return a version, the result says
 *     `unknown` rather than inventing one.
 *   - **Screening is per transfer, not per onboarding.** `screenAddress` is
 *     called before value moves; nothing is cached across payments, because the
 *     lists change under us.
 *
 * Provider choice is configuration, not code: `ADDRESS_SCREENING_URL` +
 * `ADDRESS_SCREENING_API_KEY` + `ADDRESS_SCREENING_PROVIDER` point at whichever
 * of TRM / Chainalysis / Elliptic the buyer licenses. The adapter's contract is
 * documented in `HttpAddressScreeningProvider` below; `unknown` verdicts deny.
 */

export type AddressRisk = 'low' | 'medium' | 'high' | 'severe' | 'unknown';

export interface AddressScreeningRequest {
  address: string;
  chain: string;
  /** Optional context a provider may use (payee name, entity id). */
  counterpartyName?: string;
}

export interface AddressScreeningObservation {
  provider: string;
  datasetVersion: string;
  risk: AddressRisk;
  /** e.g. ['sanctions', 'darknet', 'mixer']. Empty when the provider gave none. */
  categories: string[];
  /** 0-100, only when the provider supplies one. */
  riskScore?: number;
  screenedAt: string;
  latencyMs: number;
}

export type AddressScreeningVerdict = 'clear' | 'blocked' | 'unavailable';

export interface AddressScreeningResult extends AddressScreeningObservation {
  verdict: AddressScreeningVerdict;
  /** Why the verdict is what it is, safe to store in an audit event. */
  detail: string;
  /** True only when the provider answered and the address carries no risk. */
  canSettle: boolean;
}

export class AddressScreeningUnavailableError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = 'AddressScreeningUnavailableError';
    this.reason = reason;
  }
}

export interface AddressScreeningProvider {
  readonly id: string;
  screen(input: AddressScreeningRequest): Promise<Omit<AddressScreeningObservation, 'screenedAt' | 'latencyMs'>>;
}

/** Accepts 0x-prefixed EVM addresses and base58 (Solana/Bitcoin-style) strings. */
export function normalizeAddress(address: string): string {
  const trimmed = address.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) return trimmed.toLowerCase();
  if (/^[1-9A-HJ-NP-Za-km-z]{26,64}$/.test(trimmed)) return trimmed;
  throw new AddressScreeningUnavailableError(
    'address is not a well-formed EVM address or base58 address; refusing to screen it'
  );
}

const RISK_ORDER: AddressRisk[] = ['low', 'medium', 'high', 'severe'];

/**
 * The vendor adapter. Contract (documented for whoever wires a real licence):
 *
 *   POST {ADDRESS_SCREENING_URL}
 *   Authorization: Bearer {ADDRESS_SCREENING_API_KEY}
 *   { "address": "0x…", "chain": "base", "counterparty_name": "…" }
 *
 *   → 200 { "risk": "low|medium|high|severe",
 *           "categories": ["sanctions", …],          (optional)
 *           "risk_score": 0-100,                     (optional)
 *           "dataset_version": "2026-11-28T06:00Z" } (optional)
 *
 * Anything else — a missing body, an unknown risk word, a non-200 — is
 * `AddressScreeningUnavailableError`. The provider id is taken from
 * `ADDRESS_SCREENING_PROVIDER`, so a mislabelled adapter is a config error, not
 * an invented attribution.
 */
export class HttpAddressScreeningProvider implements AddressScreeningProvider {
  readonly id: string;
  private readonly url: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(input: {
    id: string;
    url: string;
    apiKey: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  }) {
    this.id = input.id;
    this.url = input.url;
    this.apiKey = input.apiKey;
    this.timeoutMs = input.timeoutMs ?? 2_500;
    this.fetchImpl = input.fetchImpl ?? fetch;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): HttpAddressScreeningProvider | null {
    const url = env.ADDRESS_SCREENING_URL;
    const apiKey = env.ADDRESS_SCREENING_API_KEY;
    const provider = env.ADDRESS_SCREENING_PROVIDER ?? 'address-screening';
    if (!url || !apiKey) return null;
    return new HttpAddressScreeningProvider({ id: provider, url, apiKey });
  }

  async screen(
    input: AddressScreeningRequest
  ): Promise<Omit<AddressScreeningObservation, 'screenedAt' | 'latencyMs'>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          address: input.address,
          chain: input.chain,
          counterparty_name: input.counterpartyName,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new AddressScreeningUnavailableError(`${this.id} answered HTTP ${res.status}`);
      }
      const body = (await res.json()) as Record<string, unknown>;
      const risk = body.risk;
      if (typeof risk !== 'string' || !RISK_ORDER.includes(risk as AddressRisk)) {
        throw new AddressScreeningUnavailableError(
          `${this.id} returned a verdict this build does not understand (risk=${String(risk)})`
        );
      }
      const categories = Array.isArray(body.categories)
        ? body.categories.filter((c): c is string => typeof c === 'string')
        : [];
      const riskScore = typeof body.risk_score === 'number' ? body.risk_score : undefined;
      const datasetVersion =
        typeof body.dataset_version === 'string' && body.dataset_version.length > 0
          ? body.dataset_version
          : 'unknown';
      const observation: Omit<AddressScreeningObservation, 'screenedAt' | 'latencyMs'> = {
        provider: this.id,
        datasetVersion,
        risk: risk as AddressRisk,
        categories,
      };
      if (riskScore !== undefined) observation.riskScore = riskScore;
      return observation;
    } catch (err) {
      if (err instanceof AddressScreeningUnavailableError) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      throw new AddressScreeningUnavailableError(`${this.id} could not answer: ${reason}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface AddressScreeningServiceConfig {
  provider?: AddressScreeningProvider | null;
  now?: () => number;
}

export class AddressScreeningService {
  private readonly provider: AddressScreeningProvider | null;
  private readonly now: () => number;

  constructor(config: AddressScreeningServiceConfig = {}) {
    this.provider = config.provider === undefined ? HttpAddressScreeningProvider.fromEnv() : config.provider;
    this.now = config.now ?? Date.now;
  }

  get configured(): boolean {
    return this.provider !== null;
  }

  /**
   * Screen one counterparty address. Throws
   * `AddressScreeningUnavailableError` when no provider is configured or the
   * provider cannot answer — callers must not settle on that path.
   */
  async screenAddress(input: AddressScreeningRequest): Promise<AddressScreeningResult> {
    if (!this.provider) {
      throw new AddressScreeningUnavailableError(
        'no address-screening provider configured (ADDRESS_SCREENING_URL / ADDRESS_SCREENING_API_KEY)'
      );
    }
    const address = normalizeAddress(input.address);
    const started = this.now();
    const observation = await this.provider.screen({ ...input, address });
    const latencyMs = this.now() - started;
    const screenedAt = new Date(started).toISOString();

    const canSettle = observation.risk === 'low';
    const verdict: AddressScreeningVerdict = canSettle ? 'clear' : 'blocked';
    const detail = canSettle
      ? `${observation.provider}: ${address} on ${input.chain} is ${observation.risk} risk (dataset ${observation.datasetVersion})`
      : `${observation.provider}: ${address} on ${input.chain} is ${observation.risk} risk` +
        (observation.categories.length > 0 ? ` (${observation.categories.join(', ')})` : '') +
        ` — blocked before value moves`;

    return { ...observation, screenedAt, latencyMs, verdict, canSettle, detail };
  }
}
