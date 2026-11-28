# Closing the gaps with existing open source

Date: 2026-11-27. Companion to [`VERDICTS.md`](VERDICTS.md). Licences below were checked against the
npm registry and the GitHub API on this date, not from memory; where GitHub's detector reports nothing
I read the `LICENSE` file directly. Our rule stands: nothing AGPL or GPL embedded in the distributed
product, so the two most tempting repositories are excluded with reasons.

Legend for **Take**: `dep` = install as a dependency, `fork` = copy code in with attribution,
`deploy` = ship their audited bytecode, `speak` = implement their wire format (no code taken).

---

## 1. x402 V2 — gap 3 (highest leverage, least work)

| | |
|---|---|
| Repos / packages | [`coinbase/x402`](https://github.com/coinbase/x402) **Apache-2.0**; V2 SDK is the **scoped** family — `@x402/core@2.32.0`, `@x402/evm@2.32.0`, `@x402/hono@2.32.0`, all **Apache-2.0** |
| Take | `dep` — `@x402/hono` is middleware, and our payment routes are already Hono |
| Replaces | the hand-rolled `X-PAYMENT-REQUIRED` challenge in `src/routes/bank.ts`, the V1 types in `src/payments/x402-facilitator.ts`, and most of `onchain-verifier.ts` |
| What we still write | the settlement → `engine.postPayment()` handoff and `paymentId` idempotency; our own `accepts` list pointing at Base |
| Effort | done — 6 tests added, V1 kept as an adapter |

**Trap worth recording.** The unscoped `x402`, `x402-hono` and `x402-fetch` packages at 1.2.0 are the
**V1** SDK: `node_modules/x402/dist/esm/index.d.mts` declares `x402Version = 1` and the V2
`PAYMENT-SIGNATURE` header appears nowhere in the package. Installing them alongside V2 would ship two
conflicting spec versions. The V2 implementation is `@x402/core` (`PaymentRequired` /
`PaymentRequirements` / `PaymentPayload` types and the base64 header codecs) and `@x402/evm`
(`ExactEvmScheme`, server and facilitator, routing EIP-3009 vs Permit2).

Two behaviours of that SDK that shape the integration: it verifies against
`requirements.extra.{name,version}` rather than reading the EIP-712 domain on chain, and its
`verify()` always simulates the transfer, so a live verification needs a payer that can actually pay.

**Answered:** tUSD8 on Aevum **does** implement EIP-3009, established behaviourally — a garbage
signature returns `ECRecover: invalid signature`, an expired `validBefore` returns
`FiatTokenV2: authorization is expired`, and a genuine `TransferWithAuthorization` signed under domain
`{name:"tUSD8", version:"2", chainId:44005}` reaches `ERC20: transfer amount exceeds balance`, i.e.
past recovery. It lacks `cancelAuthorization`, `authorizationState`, `eip712Domain()` and
`DOMAIN_SEPARATOR()`, which is the FiatTokenV2 subset, not the full EIP-3009 surface.

## 2. 2-of-3 custody that is real — gap 11, and it also gets us deterministic addresses

| | |
|---|---|
| Repos / packages | [`safe-global/safe-smart-account`](https://github.com/safe-global/safe-smart-account) **LGPL-3.0** (deploy their audited bytecode, do not modify); `@safe-global/protocol-kit@8.0.12` **MIT**; `@safe-global/api-kit` **MIT**; `@safe-global/safe-deployments@1.37.67` **MIT**; `@safe-global/safe-modules-deployments@3.0.14` **MIT** |
| Take | `deploy` + `dep`. The deployments package carries the canonical address of every Safe singleton on every chain, which solves gap 6 (deterministic deployment) for the custody layer without a CREATE2 factory at all |
| Replaces | `contracts/AbundanceTreasuryEscrow.sol`'s custody claim, and the bespoke `TwoOfThreeCustody` proposal store in process memory (gap 20) — the Safe Transaction Service holds proposals durably and is self-hostable |
| What we still write | the three roles (sponsor, manager, wind-down beneficiary) as Safe owners, threshold 2, and the policy layer in front; our escrow keeps its job (splits, caps, payee allowlist) and stops pretending to be a multisig |
| Licence note | Safe's contracts are LGPL-3.0: deploying the *unmodified* singleton is fine. If we ever modify them, LGPL obligations attach to that contract, which is why we do not |
| Effort | 5-8 days, mostly tests and migration of the kill switch onto Safe's `execTransaction` |

**Do not** use `safe-global/safe-modules`' Zodiac Roles v3: BUSL-1.1 until 2030-03-01. Zodiac Roles
v2 is LGPL and usable today.

## 3. Deterministic deployment for our own contracts — gap 6

| | |
|---|---|
| Repo | [`Arachnid/deterministic-deployment-proxy`](https://github.com/Arachnid/deterministic-deployment-proxy) **Unlicense** (public domain) |
| Take | `deploy` — it is the canonical CREATE2 deployer, already at the same address on most EVM chains |
| Alternative we cannot use | `pcaversaccio/createx` is **AGPL-3.0**. Excluded, despite being nicer |
| Effort | 1 day: change `script/Deploy.s.sol` to deploy through the proxy with a salt, add a test that the address is identical across two chain ids |

## 4. Policy engine — gap 13 and 14

| | |
|---|---|
| Repos / packages | [`cedar-policy/cedar`](https://github.com/cedar-policy/cedar) **Apache-2.0**; npm `@cedar-policy/cedar-wasm@4.15.0` **Apache-2.0**. Alternatives: `@cerbos/core@0.33.3` **Apache-2.0**, `@openfga/sdk@0.9.8` **Apache-2.0** |
| Take | `dep` — `cedar-wasm` runs the same engine as AWS Verified Permissions, in process, no service to operate |
| Replaces | the hardcoded six checks in `evaluateOutboundPolicy` (`engine.ts:641-700`), keeping them as the default policy set |
| What we write | the entity/context mapping (`Principal` = agent, `Action` = "spend", `Resource` = payee, context = amount, daily total, approver set, entity scope) and the persistence of `policyVersionHash` + `determiningPolicies` beside `policyChecks` |
| Why Cedar over the others | it is the only one of the three with a formally verified core, it embeds without a sidecar, and "forbid unless" maps directly onto our fail-closed stance. Cerbos and OpenFGA both want a service |
| Avoid | `oso` — OSS repo archived 2026-10-22 |
| Effort | 8-10 days including a policy-authoring test corpus |

## 5. Sanctions and wallet screening — gap 15

| | |
|---|---|
| Repos / packages | [`opensanctions/yente`](https://github.com/opensanctions/yente) **MIT** (self-hosted matcher over OpenSanctions data); [`0xB10C/ofac-sanctioned-digital-currency-addresses`](https://github.com/0xB10C/ofac-sanctioned-digital-currency-addresses) **MIT** (daily-refreshed OFAC SDN crypto addresses as JSON) |
| Take | `dep` + `speak` — yente for the name layer, the address list for the wallet layer we do not have at all |
| Replaces | the three literal strings and the mislabelled `screenedBy` in `compliance/service.ts:582-656` |
| Licence caveat that matters | yente's *code* is MIT; OpenSanctions' *data* is not. Free-tier data is CC-BY-NC, so commercial use needs a paid data licence, and that becomes a fourth party in a customer's vendor review. Budget it rather than discover it in procurement |
| What we still write | the fail-closed wrapper (no provider reachable ⇒ refuse), the screening record with provider + list version, and the address layer for counterparties |
| Effort | 3-4 days, of which one is the compose stack for yente + its index |

In flight: the yente integration subagent is already on this — coordinate rather than duplicate.

## 6. Audit trail — gap 17

| | |
|---|---|
| Repos / packages | [`sigstore/rekor`](https://github.com/sigstore/rekor) **Apache-2.0**; `@noble/hashes` **MIT** (already a transitive dep) |
| Take | `speak` Rekor's API for the daily signed head: publish `sha256(head)` as a Rekor entry so the anchor is externally witnessed, and check inclusion proofs back into our verify job |
| Do not use | `codenotary/immudb` — **BUSL-1.1** since the MariaDB relicence. `transparency-dev/trillian` is Apache but unmaintained in practice |
| What we write ourselves | the fix to `audit_chain_integrity` (it must chain across rows via `lag(row_hash)`, not each row's own `prev_hash`), an atomic `seq` (`bigserial` plus a unique constraint, not `MAX(seq)+1`), and a scheduled verify that alerts |
| Effort | 2 days for the chain fix, 2 more for the anchor |

## 7. SAML, at last — gap 22

| | |
|---|---|
| Packages | `node-saml@3.1.2` **MIT**, or `@boxyhq/saml-jackson@26.2.0` **Apache-2.0** if we want the full Jackson service |
| Take | `dep` — `node-saml` if we stay in process; Jackson if an enterprise wants a self-hosted IdP bridge |
| Replaces | `registerSAMLProvider(config: any)` over `Map<string, any>` |
| Effort | 2 days with a real IdP test (Okta dev tenant or `saml-idp` in compose) |

Our OIDC (`jose` **MIT**, JWKS + nonce) and WebAuthn (`@simplewebauthn/server` **MIT**, counter
advance) are already correct — no change, and no reason to replace them with a vendor.

## 8. ERC-8004 — gap 23, and the honest answer is "speak it or drop the claim"

| | |
|---|---|
| Repos | [`erc-8004/erc-8004-contracts`](https://github.com/erc-8004/erc-8004-contracts) — the EIP author's reference, **no licence detected** (so read it, do not copy); [`qntx/erc8004`](https://github.com/qntx/erc8004) **Apache-2.0**, 166 stars |
| Take | `speak` — implement `IdentityRegistry`/`ReputationRegistry`/`ValidationRegistry` interfaces: ERC-721 agent identity, client-signed `giveFeedback`, aggregated `getSummary` |
| Replaces | `contracts/ERC8004ReputationRegistry.sol`, whose functions appear in no ERC-8004 client |
| Better option | delete the reputation score entirely and derive trust from our own signed settlement history, anchored *into* ERC-8004 rather than faking a registry. Sybil cost on the live registries is under three cents, so a score is not evidence |
| Effort | 4 days for a compliant registry; 1 day to delete the fake one and replace the display with real settlement counts |

## 9. Wire formats worth speaking, no code to take

| Gap | Standard | Reference | Licence | Effort |
|---|---|---|---|---|
| 5 | AP2 mandates | [`google-agentic-commerce/AP2`](https://github.com/google-agentic-commerce/AP2) | **Apache-2.0** | 3 days |
| 24 | MCP over HTTP + OAuth 2.1 + RFC 8707 | `@modelcontextprotocol/sdk` (already installed) exposes `StreamableHTTPServerTransport`; we only use `StdioServerTransport` (`src/mcp/server.ts:268`) | MIT | 2 days |
| 7 | ERC-8183 job escrow | the Draft's interface — make our escrow interface-compatible so an outside evaluator can settle a job | — | 2 days |
| 2 | `finalized` block tag | `viem` (`finalized` block tag support) or plain `eth_getBlockByNumber` | MIT | 0.5 day |
| 26 | OTLP traces for `/api/bank/*` | `@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-trace-base@2.3.0`, `@opentelemetry/resources@2.3.0`, `@opentelemetry/exporter-trace-otlp-http@0.209.0` — **Apache-2.0**, no install scripts in the four direct packages, one copy of each after pinning; used by `src/observability/otel.ts` and `src/middleware/tracing.ts`. The SDK's `@opentelemetry/api` peer range is `>=1.3.0 <1.10.0` while the tree already carries 1.10.0 (no 1.9 satisfies the other dependents); 1.10 is a minor bump of a stable API and the tracing suite exercises the real calls, but `npm ls` will keep printing that peer warning until upstream widens the range | **Apache-2.0** | 0.5 day (done) |

## 10. What no repository gives us

Licensing position (custody vs non-custodial), SOC 2, insurance, and a pen test. `docs/research/MARKET_POSITION.md`
§4 has the detail; the short version is that the licensing question is an architecture decision we can
make for free by not holding funds, and the audit is a $15-40k invoice with a lead time.

---

## Suggested order (what to start Monday)

1. **x402 V2 + Base** (§1) — smallest change with the largest commercial effect, and it retires the
   V1 dialect and the hand-rolled facilitator in one pass.
2. **Audit chain fix** (§6, the two-day part) — no dependency, fixes a defect that fails an audit
   immediately.
3. **OFAC address list + fail-closed sanctions** (§5) — depends on the yente agent's branch landing.
4. **Safe custody** (§2) — the biggest reputation win; needs the kill switch migrated.
5. **Cedar** (§4) — the first customer-authored rule is what will force it, and every week it waits
   costs a re-onboarding later.
