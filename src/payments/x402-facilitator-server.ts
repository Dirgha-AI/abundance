/**
 * x402 facilitator surface (server side).
 *
 * The x402 specification defines a facilitator as an HTTP service exposing
 * three endpoints — `POST /verify`, `POST /settle` and `GET /supported` — so
 * any resource server can delegate payment verification and settlement to it.
 * The treasury already verifies and broadcasts through `X402V2Adapter`; this
 * module presents that capability in the protocol's own shape, built on the
 * upstream `x402Facilitator` so the wire format, error codes and
 * `settlement_pending` semantics are the SDK's rather than a re-implementation.
 *
 * Schemes registered per settleable network:
 *   - `exact` (EIP-3009 `transferWithAuthorization`), and
 *   - `upto` (usage-based, capped: the buyer signs a maximum and the resource
 *     server settles the actual amount at or below it).
 *
 * A network is advertised only when the adapter can actually broadcast on it
 * (an injected signer, or a facilitator wallet built from
 * `X402_FACILITATOR_PRIVATE_KEY`). Advertising a network the facilitator
 * cannot settle would pass `/verify` and fail `/settle` after the resource
 * server delivered the work.
 */

import { x402Facilitator } from '@x402/core/facilitator';
import { ExactEvmScheme } from '@x402/evm/exact/facilitator';
import { UptoEvmScheme } from '@x402/evm/upto/facilitator';
import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  VerifyResponse,
} from '@x402/core/types';
import { getChain } from '../config/chains.js';
import type { X402V2Adapter } from './x402-v2.js';
import {
  normalizeSettleResponse,
  normalizeVerifyResponse,
  type X402CanonicalErrorCode,
} from './x402-errors.js';
import { extractPaymentIdentifier } from './x402-payment-identifier.js';

/** The request body of `POST /verify` and `POST /settle` (x402 V2 §7.1–7.2). */
export interface X402FacilitatorRequest {
  x402Version?: number;
  paymentPayload?: PaymentPayload;
  paymentRequirements?: PaymentRequirements;
}

export interface X402SupportedKind {
  x402Version: number;
  scheme: string;
  network: string;
  extra?: Record<string, unknown>;
}

export interface X402SupportedResponse {
  kinds: X402SupportedKind[];
  extensions: string[];
  signers: Record<string, string[]>;
}

export type X402FacilitatorSchemeName = 'exact' | 'upto';

export interface X402FacilitatorServerOptions {
  /** The adapter whose signers verify and broadcast. */
  adapter: X402V2Adapter;
  /** Schemes to register. Defaults to `['exact', 'upto']`. */
  schemes?: X402FacilitatorSchemeName[];
  /** Registry keys or CAIP-2 ids to serve. Defaults to the adapter's settleable networks. */
  networks?: string[];
  /** Extension identifiers this facilitator processes, advertised by `GET /supported`. */
  extensions?: string[];
}

interface RequestProblem {
  code: X402CanonicalErrorCode;
  message: string;
}

function validateRequest(request: X402FacilitatorRequest | null | undefined): RequestProblem | undefined {
  if (!request || typeof request !== 'object') {
    return { code: 'invalid_payload', message: 'request body must be a JSON object' };
  }
  if (request.x402Version !== 2) {
    return {
      code: 'invalid_x402_version',
      message: `x402Version must be 2 (got ${String(request.x402Version)})`,
    };
  }
  if (!request.paymentPayload || typeof request.paymentPayload !== 'object') {
    return { code: 'invalid_payload', message: 'paymentPayload is required' };
  }
  if (!request.paymentRequirements || typeof request.paymentRequirements !== 'object') {
    return { code: 'invalid_payment_requirements', message: 'paymentRequirements is required' };
  }
  return undefined;
}

export class X402FacilitatorServer {
  private readonly facilitator = new x402Facilitator();
  private readonly registered: Array<{ scheme: X402FacilitatorSchemeName; network: string }> = [];
  private readonly schemes: X402FacilitatorSchemeName[];

  constructor(private readonly options: X402FacilitatorServerOptions) {
    this.schemes = options.schemes ?? ['exact', 'upto'];
    const networks = options.networks ?? options.adapter.settleableNetworks();
    for (const network of networks) {
      let chain;
      try {
        chain = getChain(network);
      } catch {
        continue;
      }
      const signer = options.adapter.facilitatorSignerFor(chain.key);
      if (!signer) continue;
      if (this.schemes.includes('exact')) {
        this.facilitator.register(chain.caip2 as Network, new ExactEvmScheme(signer as never));
        this.registered.push({ scheme: 'exact', network: chain.caip2 });
      }
      if (this.schemes.includes('upto')) {
        this.facilitator.register(chain.caip2 as Network, new UptoEvmScheme(signer as never));
        this.registered.push({ scheme: 'upto', network: chain.caip2 });
      }
    }
  }

  /** The schemes and networks this facilitator advertises. */
  get registeredKinds(): ReadonlyArray<{ scheme: X402FacilitatorSchemeName; network: string }> {
    return this.registered;
  }

  /** `GET /supported` — kinds, extensions and signer addresses. */
  supported(): X402SupportedResponse {
    const supported = this.facilitator.getSupported();
    const extensions = Array.from(
      new Set([...(supported.extensions ?? []), ...(this.options.extensions ?? [])])
    );
    return { ...supported, extensions };
  }

  /** `POST /verify` — read-only verification; never commits state. */
  async verify(request: X402FacilitatorRequest | null | undefined): Promise<VerifyResponse> {
    const problem = validateRequest(request);
    if (problem) {
      return { isValid: false, invalidReason: problem.code, invalidMessage: problem.message };
    }
    const identifier = extractPaymentIdentifier(request!.paymentPayload);
    if (identifier.present && !identifier.valid) {
      return {
        isValid: false,
        invalidReason: 'invalid_payload',
        invalidMessage: 'payment-identifier id must be 16-128 characters of [A-Za-z0-9_-]',
      };
    }
    try {
      const result = await this.facilitator.verify(
        request!.paymentPayload!,
        request!.paymentRequirements!
      );
      return normalizeVerifyResponse(result);
    } catch (error) {
      return {
        isValid: false,
        invalidReason: this.classifyDispatchError(error, 'unexpected_verify_error'),
        invalidMessage: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** `POST /settle` — broadcast the signed authorization and report the outcome. */
  async settle(request: X402FacilitatorRequest | null | undefined): Promise<SettleResponse> {
    const network = String(request?.paymentRequirements?.network ?? '') as Network;
    const problem = validateRequest(request);
    if (problem) {
      return {
        success: false,
        errorReason: problem.code,
        errorMessage: problem.message,
        transaction: '',
        network,
      };
    }
    try {
      const result = await this.facilitator.settle(
        request!.paymentPayload!,
        request!.paymentRequirements!
      );
      return normalizeSettleResponse(result);
    } catch (error) {
      return {
        success: false,
        errorReason: this.classifyDispatchError(error, 'unexpected_settle_error'),
        errorMessage: error instanceof Error ? error.message : String(error),
        transaction: '',
        network,
      };
    }
  }

  /**
   * Map a dispatch failure from the SDK (no registered scheme or network) to
   * the canonical code a client can act on.
   */
  private classifyDispatchError(
    error: unknown,
    fallback: X402CanonicalErrorCode
  ): X402CanonicalErrorCode {
    const message = error instanceof Error ? error.message : String(error);
    if (/No facilitator registered for x402 version/i.test(message)) return 'invalid_x402_version';
    if (/No facilitator registered for scheme/i.test(message)) {
      const scheme = /scheme:\s*([^\s]+)/i.exec(message)?.[1];
      if (scheme && !this.schemes.includes(scheme as X402FacilitatorSchemeName)) {
        return 'unsupported_scheme';
      }
      return 'invalid_network';
    }
    return fallback;
  }
}
