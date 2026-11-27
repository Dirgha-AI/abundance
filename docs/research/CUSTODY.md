# CUSTODY — key custody, threshold signing, account abstraction, signature policy

Research date: **2026-11-27**. Branch `main`, HEAD `59ec850`.
Scope: decisions 1–5 of the custody cluster. Every verdict is KEEP, CHANGE or ADD.

Files read for grounding (all of them, end to end):

| File | Lines | What it actually does |
|---|---|---|
| `src/custody/two-of-three.ts` | 539 | In-memory 2-of-3 policy/proposal engine; EIP-712 `Approval` typed data verified with `verifyTypedData` (bound to chain id, escrow, nonce, deadline) |
| `src/mpc/lit-client.ts` | 216 | In-memory signature counter named "Lit"; no network call in any code path |
| `src/account-abstraction/smart-account.ts` | 232 | Fake UserOperation sender; returns `success: true` with a random tx hash |
| `src/account-abstraction/session-key-store.ts` | 385 | Postgres/in-memory session key table with pre-trade checks |
| `src/account-abstraction/types.ts` | 94 | 4337 v0.6-era `UserOperation` struct (no `paymasterAndData` split, no `factory`/`paymaster` fields) |
| `src/wallet/agent-wallet.ts` | 310 | EIP-712 `Payment` typed data + a verifier |
| `contracts/AbundanceTreasuryEscrow.sol` | 311 | Escrow, 70/20/10, dual-control kill switch — **zero signature verification** |
| `src/bank/auth.ts` | 1092 | Hand-rolled HMAC-SHA256 JWT, scrypt passwords, TOTP MFA |
| `src/identity/oidc-token.ts` | 201 | Real OIDC ID-token verification (jose, JWKS cache, nonce, alg allowlist) |
| `src/identity/webauthn.ts` | 205 | Real WebAuthn via `@simplewebauthn/server`, counter-advance enforced |
| `src/identity/service.ts` | 638 | Passkey registry + OIDC state in memory; `samlProviders: Map<string, any>` |

Method: I read the code first, then checked each design claim against vendor documentation and dated
public sources. Where a claim is mine rather than a source's, it says **inferred**.

---

## Verdicts

| # | Decision | Verdict | One-line reason |
|---|---|---|---|
| 1 | Lit Protocol as the MPC backend (`src/mpc/`) | **CHANGE** | Lit's threshold-MPC network (Naga) was sunset 2026-04-01; Chipotle is a single-enclave TEE with on-chain permissions. Our client describes an architecture that no longer exists, targets a hostname retiring 2026-12-31, and never calls anything. |
| 2 | Bespoke 2-of-3 with EIP-191 vs Safe vs threshold MPC | **CHANGE** | The 2-of-3 gates nothing that moves money; the contract that moves money takes one EOA key. Ship Safe (LGPL, unmodified) as the treasury account and provider-native quorum as the signer control. |
| 3 | Hand-built ERC-4337 session-key module | **CHANGE** | 4337 did not die to 7702 — they merged (EntryPoint v0.8, native `eip7702Auth`). The part we hand-built (session keys, spend limits) is now a shipped primitive in CDP/EIP-7710/ERC-7579. Our `sendUserOperation` is a stub returning `success: true`. |
| 4 | EIP-712 typed data for spend policy | **CHANGE (keep the primitives, fix the model)** | The signature covers the amount but nothing enforces it after the fact: the verifier ignores `nonce`, has no replay registry, and the daily cap is client-side only. |
| 5 | Hand-rolled OIDC/SAML + WebAuthn | **KEEP the verification cores, CHANGE the session/JWT and SAML layer, ADD questionnaire artifacts** | OIDC and WebAuthn verification are genuinely correct. SAML is a placeholder `Map<string, any>`. Something no enterprise accepts: our own JWT format. |

---

## 1. Unattended signing backend: Lit, CDP, Turnkey, Privy, Dfns, Fireblocks, cloud KMS

### What we built (verified)

`src/mpc/lit-client.ts:9-16` states the design rationale: *"Lit Protocol runs a decentralized MPC network
where key shares are held by independent nodes. A threshold of signatures is required to produce a valid
signature."* That was true of Datil and Naga. It is not true of Lit v3.

The implementation never contacts Lit. `init()` (`:64-70`) is an empty body whose comment says the network
connection is "future". `submitSignatureShare` (`:114-148`) puts a string into a `Map`. `executeOperation`
(`:167-190`) flips a status. `litMPCClient` is constructed with `process.env.LIT_API_KEY` and
`LIT_HUB_URL` (`:212-216`) — the second of which does not exist in Lit's v3 API, which is a plain REST
API keyed on `X-Api-Key` against `https://api2.chipotle.litprotocol.com`.

`src/custody/two-of-three.ts:319-327` swallows every MPC error as "non-fatal; local signatures are
authoritative", so the MPC layer is decorative by construction. `executeProposal` (`:365-377`) then
fabricates a transaction hash: `sha256(proposalId + Date.now())` and `success: true`, with no broadcast.
That is worse than a stub: it persists a plausible-looking `txHash` into a proposal record that the audit
log and the UI will both treat as a settlement.

### What the market is (verified)

**Lit v3 "Chipotle" is not threshold MPC.** The whitepaper (v1.0, October 2026) says the earlier mainnets
*"split control of each key across independent node operators … two-thirds of the network had to
cooperate to sign"*, and that Chipotle *"rebuild[ds] the network around one idea: a key's authority is
on-chain state, and an attested trusted execution environment (TEE) enforces that authority by reading the
chain"* — *"each request runs in a single enclave instead of coordinating a threshold of nodes"*
(https://www.litprotocol.com/whitepaper, Oct 2026). Chipotle went GA 2026-03-31; Naga stopped 2026-03-25
and was fully sunset 2026-04-01 (https://spark.litprotocol.com/lit-v3-is-live-confidential-compute-and-key-management-in-one-api/, 1 Apr 2026).

Consequences for us, all verified in Lit's own docs:

- The trust model is **one AMD SEV-SNP enclave on Phala Cloud**, keys gated by contracts on **Base**
  (https://developer.litprotocol.com/architecture/verification). That is a vendor-hosted HSM-with-attestation,
  not a distributed-threshold guarantee. Our README-grade claim "no single node can unilaterally sign" is
  now false; the honest claim is "no single *operator* can extract the key, and release approval is a
  multisig on Base".
- `api.chipotle.litprotocol.com` is retired **2026-12-31**; the replacement is `api2.chipotle.litprotocol.com`
  and attestation endpoints change with it
  (https://spark.litprotocol.com/action-required-move-to-the-new-lit-api-hostname-by-december-31-2026/, 23 Nov 2026).
  That is 34 days from today — any integration written against the name in the blog post is already on a
  deadline.
- Billing is `$0.01` per second of Lit Action execution, minimum 1 second, prepaid credits from `$5`, no
  subscription; a token (`$LITKEY`) is planned but not yet the billing unit
  (https://spark.litprotocol.com/lit-v3-is-live-confidential-compute-and-key-management-in-one-api/, 1 Apr 2026).
  Our own signing is one ECDSA per approval — under a second, so ~1 cent per signature, competitive.
- Permissions can be owned by a Safe, so the *policy* can be 2-of-3 even though the *key* is not
  (https://developer.litprotocol.com/architecture/chain-secured). That is the shape I'd use if we stay:
  `ChainSecured` mode, Safe-owned account contract, `Lit Action` CID pinned in the group.

**The realistic 2027 enterprise shortlist.** Prices are list prices, checked today, and they move:

| Vendor | Key model | Policy expressiveness | Price (list) | Custom-chain fit | Audit posture |
|---|---|---|---|---|---|
| **Turnkey** | Full key reconstructed inside AWS Nitro Enclave, verifiable attestation | Best in class: a typed expression language with `&&/\|\|`, comparisons, list `all/any/filter`, `Timestamp()`, `CronSpan()`, EIP-712 payload decoding, approval/consensus flows (https://docs.turnkey.com/features/policies/language) | `$0.10`/signature PAYG, 25 free/month; Pro ~`$0.05` with a low monthly minimum (https://www.turnkey.com/pricing) | **Any EVM chain** — "Turnkey supports any EVM-compatible chain for address derivation, transaction signing, and policies" (https://docs.turnkey.com/features/networks/ethereum) | SOC 2 Type II, published Nitro attestation (https://www.turnkey.com/security-by-turnkey) |
| **Coinbase CDP server wallets (v2)** | MPC shares in AWS Nitro Enclave | Coarse per-operation rules: `ethValue`, `evmAddress`, network; no time windows, no rate limiting, no calldata-schema rules beyond typed criteria (https://docs.cdp.coinbase.com/wallets/security-and-policies/policy-engine/overview) | `$0.005`/wallet-op, first 5,000/month free; send = 2 ops, 7702 delegation = 2 ops, policy eval = 1 op (https://docs.cdp.coinbase.com/wallets/pricing) | **Fixed network enum**: base, ethereum, avalanche, polygon, optimism, arbitrum, world (+testnets), solana, aptos (https://docs.cdp.coinbase.com/api-reference/v2/rest-api/evm-accounts/send-transaction) — **Aevum 44005 is not supported** | Coinbase-operated; SOC 2 via Coinbase; KYT blocking in-line |
| **Fireblocks** | MPC-CMP, shares in Intel SGX enclaves | 18+ rule parameters, admin quorum up to six-eyes, policy enforced *inside* the enclave before signing, SAML 2.0 + OIDC + SCIM (https://www.fireblocks.com/report/compare-transaction-policy-engine) | Essentials `$999`/month (https://www.fireblocks.com/pricing) | 50+ EVM networks | CCSS Level 3; the one a bank's vendor-risk team has already reviewed |
| **Dfns** | MPC (non-custodial), policy engine | Policy engine comparable to Turnkey's, aimed at banks/fintechs | `$800`/yr Starter, `$8,000`/yr Basic, `$35,000`/yr Pro (https://dfns.co/pricing) | Broad EVM | EU-hosted story; wins EU procurement |
| **Privy** | Shamir shares (enclave share + auth share) | "Fixed policy controls" — thinner than Turnkey's (https://www.turnkey.com/vs/privy) | Free <500 MAU, `$299`–`$499`/mo, PAYG above (https://www.privy.io/pricing) | Broad EVM | Now Stripe-owned; consumer-grade posture |
| **AWS KMS** | secp256k1 key never leaves KMS HSM (`ECC_SECG_P256K1`, `MessageType: DIGEST` for a 32-byte Ethereum digest) (https://docs.aws.amazon.com/kms/latest/developerguide/symm-asymm-choose-key-spec.html) | **None.** IAM/Grants only; no transaction semantics, no allowlists, no amount rules | Per-key + per-request, negligible | Any (raw digest signing) | The strongest primitive, the weakest policy. Also the honest fallback: no vendor can rug a key you control through your own cloud account |
| **Google Cloud KMS** | secp256k1/Ethereum signing GA-ish; a separate bank-oriented MPC custody service is in **private preview**, announced 2026-10-28, commercial availability "early 2027", pricing unannounced (https://www.onebullex.com/news/articles/google-previews-multi-party-computation-custody-for-banks-amid-quantum-threat-and-sec-rule) | n/a for the KMS path | Unknown | Any | Alphabet-scale; not yet a product you can contract |

### Verdict — **CHANGE**

Delete the "Lit threshold MPC" story. Two defensible targets, and we should pick one now because it decides
the shape of `src/custody`:

**(a) Turnkey as the default signer, Fireblocks as the enterprise upgrade.** A `WaasSigner` interface with
`signTypedData`/`signTransaction` (we already have exactly this shape at `src/wallet/agent-wallet.ts:28-31`),
two adapters, and provider policy as the outer guard. Turnkey wins on our specific constraint: it signs for
*any* EVM chain, so Aevum 44005 works on day one, and its policy language can express "this agent may spend
up to X per day to these payees" in the signer itself, which is the control our entire SDN depends on.
Fireblocks is what their vendor-risk team will ask for after the first `$5M` of AUM; have the adapter, don't
lead with it.

**(b) Lit Chipotle in `ChainSecured` mode with a Safe as the account owner**, if the selling point we want
is "the policy is public, on-chain, and the customer holds the owner key". That's a genuinely differentiated
story for a *transparency* product. It costs an extra dependency on dstack/Phala and an attestation-verification
client we must run (`verifyAttestation`, `createPinnedFetch`).

Do not pick CDP unless we commit to base/ethereum/arbitrum for settlement. Our chain registry
(`src/config/chains.ts`) is multi-chain with a custom L2 at its centre; CDP's network enum cannot express
Aevum, and its policy engine cannot express a daily cap.

**Cost of being wrong, this build:** the audit already has a false `txHash` (`two-of-three.ts:371`) and a
module named after a protocol whose architecture we describe incorrectly. `docs/architecture/` and the
`SWOT_ANALYSIS.md`/`CRITICAL_RED_ANALYSIS.md` set will be read by whoever does diligence, and "describes a
sunset network and fabricates hashes" is a finding that taints every other claim in the repo. Fix the
fabrication first — it is one function — then the story.

**Cost next build:** every enterprise procurement asks "who holds the key, what is the key model, show me
the attestation". A bespoke in-process `Map` is not an answer, and a customer who discovers the substitution
after signing loses all confidence in the controls that *are* real.

---

## 2. Bespoke 2-of-3 vs Safe vs threshold MPC

### What we built (verified)

`TwoOfThreeCustody` is a real, careful *approval workflow*: three roles, distinct-address and distinct-id
checks (`:129-146`), EIP-712 verification against the signer's registered address (`verifyTypedData`,
bound to chain id, escrow, nonce and deadline — A0.4), double-sign prevention, a hard approval deadline,
and typed data that binds chain, escrow, entity, action, nonce and deadline. That is better than most
prototypes.

Three structural facts undo it:

1. **It protects nothing that moves money.** `contracts/AbundanceTreasuryEscrow.sol` has no signature
   verification at all — `grep -nE "ecrecover|ECDSA|isValidSignature" contracts/*.sol` returns nothing.
   Fund movement is `settleX402Payment`, guarded by `onlySponsorOrManager` (`:222`): **one** EOA key.
   `lockTaskEscrow` likewise (`:236`). So the honest description of the treasury is "single-key hot wallet
   with an on-chain per-tx and daily cap", not "2-of-3 custody".
2. **One of the three protected actions does not exist.** `protectedActions` includes
   `wind_down_beneficiary_change` (`:159`), and the contract has no setter for `windDownBeneficiary` or
   `managerAgent` after `incorporateEntity`. `session_key_rotate` is also off-chain. Only
   `kill_switch_toggle` maps to a real function (`setKillSwitch`, `:163-191`, which *is* correctly
   dual-controlled).
3. **Nothing consumes the approval.** `executeProposal` marks the proposal `executed` and returns a
   fabricated hash; no engine call applies `payload`. The 2-of-3 is an auditable *record* of intent with no
   path to effect.

### What the market is (verified)

**Safe is the enterprise default, and it is a dependency, not a rewrite.** Safe reported **$57.64B in
assets across its smart accounts at end of Q3 2026**, with $12.4B of that deployed into DeFi
(https://cryptonews.net/news/defi/33714615/); it counts ~61M accounts (https://www.spark.money/tools/crypto-smart-contract-wallet-comparison).
`safe-smart-account` is **LGPL-3.0** (LICENSE in https://github.com/safe-global/safe-smart-account) — deploying
the unmodified singleton is fine and imposes nothing on our Apache-2.0 code; the obligation only bites if we
*modify* the library.

The module ecosystem carries a licence trap worth knowing before anyone reaches for it:

- **Zodiac Roles v2** (the production version, mastercopy `0xF2964CE6161ce0e75964Fe7927cE114cb0B283D5`) is
  **LGPL-3.0-only** — usable as a dependency (https://docs.zodiac.eco/developers/roles).
- **Zodiac Roles v3** is **BUSL-1.1**, converting to LGPL-3.0-or-later on **2030-03-01** (SPDX header in
  `packages/evm/contracts/Roles.sol`, https://github.com/gnosisguild/zodiac-modifier-roles/blob/main/packages/evm/contracts/Roles.sol).
  A Business Source Licence in a commercial treasury product is a non-starter today. Roles v3 is also still
  marked "not yet released for production" in that repo's README.
- **`eth-infinitism/account-abstraction` is GPL-3.0** (LICENSE in that repo). Importing `EntryPoint.sol` or
  `BaseAccount.sol` into our tree would force GPL on the whole distribution. Calling a *deployed* EntryPoint
  through an interface we write ourselves is not linking — that distinction must be written down or someone
  will `npm i @account-abstraction/contracts` and quietly poison the repo. It is not currently in
  `node_modules` (checked); keep it that way.
- Zodiac modules have had a real vulnerability disclosure (third-party modules, not Safe core:
  https://help.safe.global/articles/3569845223-zodiac-module-vulnerability) — which is the argument for
  putting spend policy in *provider* policy or in a narrow audited module, not in a growing pile of modules.

**Threshold MPC without an on-chain multisig is what the institutions actually use now.** Fireblocks ships
MPC-CMP with shares in SGX and its policy engine inside the enclave; Dfns and Turnkey do the equivalent in
Nitro (sources in §1). None of them require a multisig contract, and none of them can be described by a
"2-of-3" that a customer could verify on-chain. The trade is explicit: **provider quorum = operational
maturity and insurance; on-chain multisig = verifiability and exit rights.** A treasury that cannot be
exited from without the vendor's cooperation is a custody risk a CFO will eventually price.

### Verdict — **CHANGE**

1. **Move the money path onto a Safe** (Safe v1.4.1 singleton deployed unmodified at a per-entity address,
   Safe Transaction Service for proposal collection) and make the 2-of-3 the Safe threshold: sponsor,
   trusted third party, backup guardian — our three roles map exactly. This converts an in-memory approval
   into an on-chain control the contract cannot ignore, and gives us an audited, LGPL, already-reviewed base
   instead of 311 lines of bespoke escrow holding customer funds.
2. **Keep the *policy* on-chain, keep the *keys* with a provider.** Signer keys live in Turnkey/Lit; they are
   Safe owners. Then "no single party can move funds" is true at the contract level regardless of which
   vendor holds which share.
3. **Delete the MPC fiction.** Either wire `WaasSigner` to Turnkey and drop `lit-client.ts`, or rewrite it
   against `@lit-protocol/core-sdk` with attestation pinning and rename its docs to TEE-with-on-chain-permissions.
   Never leave a comment asserting a distributed threshold that no longer exists.
4. **Fix the three defects even if we keep the class for the approval UX**: remove the fabricated `txHash`;
   apply `payload` on execution or refuse to call it "executed"; make the id collision-proof (`proposal-<hash>-<Date.now()>`
   collides for two proposals for the same entity in the same millisecond and silently overwrites a `Map` entry).
5. **Add an on-chain setter for beneficiary and manager, gated by the same 2-of-3**, or remove
   `wind_down_beneficiary_change` from `protectedActions`. Today we advertise protecting an action that
   cannot be performed, which is the kind of gap an auditor writes up as "control does not operate".

**Cost of being wrong, this build:** the escrow holds customer funds behind a single key while the docs and
`docs/WALLET.md` describe 2-of-3 custody. That is a misrepresentation in a security product, and it is
discoverable in ten minutes by anyone who reads `onlySponsorOrManager`. `managerAgent` and
`windDownBeneficiary` being immutable is worse at scale: a customer whose trusted third party (a registered
agent, a law firm) changes cannot update the entity, and the contract is non-upgradeable with no pause.

**Cost next build:** no enterprise treasury board signs off on a bespoke custody contract with no audit and
no recovery path. Safe has both. The cost of *not* migrating compounds: the longer the escrow holds escrows
in flight, the harder the migration.

---

## 3. ERC-4337 session keys vs EIP-7702

### What we built (verified)

`sendUserOperation` (`src/account-abstraction/smart-account.ts:121-161`) never sends anything. It fabricates
`0x + 32 random bytes` as the hash, sets `success: true`, and returns a receipt whose `blockNumber` is
`BigInt(Date.now())` (`:145-148`). `executeTusd8Transfer` then records the spend against the daily limit on
that basis (`:213-218`), so an agent can "pay" indefinitely and the ledger believes it happened.

`types.ts:73-85` defines a **v0.6-era** UserOperation: `initCode`, `paymasterAndData`. v0.7 (March 2024)
split those into `factory`/`factoryData` and `paymaster`/`paymasterData`; v0.8 (2025-03-26) added native
EIP-7702. So the struct we hand-rolled does not match any EntryPoint currently deployed — including v0.8 at
`0x4337084d9e255ff0702461cf8895ce9e3b5ff108`
(https://github.com/eth-infinitism/account-abstraction/releases/tag/v0.8.0).

The session-key *policy* itself is fine in shape: per-tx cap, daily cap, expiry, target allowlist,
`validateSessionKey` returning a per-rule breakdown (`session-key-store.ts:190-291`). The bug is that it is
the only enforcement, and it is server-side only:
`recordSpend` swallows failures as non-fatal (`:316-317`), the read-then-write on `dailySpentMicro`
(`:264` vs `:308`) is a TOCTOU race that N concurrent payments all pass, and the singleton store is
constructed with `null as any` as its ledger (`:381-385`), so any code path reaching it before
re-initialisation throws on `dbLedger['usePostgres']`.

### What the market is (verified)

**"4337 was replaced by 7702" is the wrong reading, and the data says so.** On Base, EntryPoint calls ran at
~3.1% of transactions versus 0.26% for type-4 set-code transactions
(https://cryptoinsider.media/ethereums-pectra-account-abstraction-and-eip-7702-on-base/). What actually
happened is convergence: **EntryPoint v0.8 accepts an `eip7702Auth` field**, so a 7702-delegated EOA can be
driven through the 4337 bundler/paymaster rails, and Pimlico's bundler supports "the first sponsored user
operation … set the delegation and execute the user's calls in the same transaction"
(https://docs.pimlico.io/guides/eip7702/erc4337-vs-eip7702). Cumulative scale: **247.2M authorizations in
104.1M set-code transactions, ~8.8M wallets holding a live delegation** (BundleBear, via
https://eco.com/support/en/articles/14797813-eip-7702-vs-erc-4337-two-smart-wallet-paths, 16 Sep 2026).

**The piece we hand-built now ships as a product primitive.** CDP's *Spend Permissions* are an on-chain
allowance contract (deployed on Base and others) with `spender`, `token`, `allowance`, `period`/`start`/`end`,
`salt` — explicitly marketed for "agentic payments: control your agent's spending limits for autonomous
operations" (https://docs.cdp.coinbase.com/wallets/using-wallets/spend-permissions). Turnkey expresses the
same policy in its policy language instead of a contract. MetaMask's Smart Accounts Kit implements
ERC-7710 delegations, and its docs call out the x402 case directly: a delegated account can authorize a
facilitator to redeem a signed delegation at settlement "instead of signing a fresh token approval for every
request" (https://metamask.com/en-GB/news/what-is-x402). ERC-7710 is still **Draft** (last changed
2025-06-10) with ERC-7715 at Draft too, per a dated status table
(https://atlas.merces.ai/orbit/erc-7715-7710/) — so 7710 is where standards energy is going but not a
foundation to bet settlement on.

Modularity standardised meanwhile: **ERC-7579** is the module interface the ecosystem converged on
(ZeroDev Kernel, Biconomy Nexus, Rhinestone; Safe via an adapter) —
https://eips.ethereum.org/EIPS/eip-7579, https://www.zerodev.app/blogs/why-we-are-building-kernel-on-erc-7579-and-not-erc-6900.

### Verdict — **CHANGE**

Do not ship a hand-rolled 4337 module. Rebuild the agent payment path as:

1. **A 7702-delegated account per agent (or per entity) using an audited delegate** — either CDP's smart
   account with spend permissions (only if settlement moves to a supported network) or a 7579 account with
   a vetted spending-limit validator. Our delegate should be a thin wiring layer, not policy logic.
2. **The spend limit enforced on-chain.** Today it is a database row. On-chain enforcement is what makes the
   thesis ("the rules are a program, not a policy document") true for the agent wallet, and it survives a
   compromised daemon — which is the entire threat model of a zero-human treasury.
3. **Keep our `SessionKeyStore` as the *mirror*, never the authority**: same limits, reconciled from chain
   events, so the engine can show a human what happened and the two disagree loudly when they differ.
4. **Delete `sendUserOperation` in its current form.** If a bundler is unavailable the correct behaviour is a
   hard error, because a fake success is a silent money bug. `success: true` on an unsent transaction is the
   single most dangerous line in this cluster.

**Cost of being wrong, this build:** an agent payment can "succeed" with no on-chain effect and consume the
daily budget; a compromised daemon can move funds because the cap lives in the daemon; and the 253-test suite
is green on top of it, which is exactly the "no-op assertion" failure mode `AGENTS.md` warns about. The
Aevum testnet deployment (`c9424e9`, `docs/DEPLOYED_TESTNET.md`) is not exercising the agent path at all.

**Cost next build:** rebuilding this later means re-issuing every agent credential and migrating live
session keys. Doing it before the first customer costs a week.

---

## 4. Signature policy: where a hand-rolled cap model breaks

### What we built (verified)

`src/wallet/agent-wallet.ts` is the best code in the cluster and still leaves three holes open.

It binds `payer, payee, token, amountMicro, chainId, nonce, deadline, purposeHash` into EIP-712 typed data
(`:83-98`), signs, and increments a local counter. `verifyPaymentAuthorization` (`:250-300`) then checks
chain id, token, deadline and an optional cap, and verifies the signature. Good domain separation, good
deadline clamping (`:206`).

The holes:

- **`nonce` is never checked on the verify side.** `verifyPaymentAuthorization` has no replay registry and
  does not take the nonce (`:250-300`). A signed authorization is a bearer token valid until `deadline`
  (default 300s, `:134`) and can be replayed within that window any number of times.
- **The daily total is client-side only.** `spentTodayMicro` lives in the `AgentWallet` instance (`:128`).
  A restarted wallet resets it; a second wallet instance for the same key starts at zero. The verifier
  accepts a `maxPerPaymentMicro` but has no notion of a daily aggregate (`:256-258`).
- **~~`TwoOfThreeCustody` verifies EIP-191 over a string, not EIP-712.~~ Fixed in A0.4.** Proposals
  now carry a typed `Approval` `{chainId, escrow, entityId, action, nonce, deadline}` under the domain
  `{name: 'Abundance 2-of-3 Custody', version: '1', chainId, verifyingContract: escrow}` and are
  verified with `verifyTypedData`; an approval signed for another chain id, another escrow, or after
  its `deadline` is rejected (`tests/security/security.test.ts`, "binds approvals to the custody chain
  and escrow"). Still open: the nonce is server-side only and nothing binds it on chain, so replay
  *within* one deployment remains possible until `deadline`; the on-chain nonce belongs to A1.2.

### Where this model breaks first, in order

1. **Replay** — already broken (above). First thing an auditor tests on a payment authorization.
2. **Concurrency** — `validateSessionKey` then `recordSpend` is not atomic (`session-key-store.ts:264`,
   `:308`). Ten parallel payments of the daily cap all pass. Needs a single `INSERT … ON CONFLICT`-style
   reservation or an on-chain counter.
3. **Rate limiting across chains** — `SpendLimits.chainId` is a single chain (`:35`), and the escrow's daily
   cap is per-contract-instance (`_enforcePolicyAndTrackSpend`, `:202-215`). An entity settling on Aevum and
   on a second chain has two independent daily budgets that never sum. Our chain registry
   (`src/config/chains.ts`, `docs/CROSSCHAIN.md`) makes that a certainty, not a hypothetical.
4. **Asset pricing / oracle** — every cap is denominated in micro-tUSD8, so a limit on a volatile asset is
   meaningless, and there is no oracle anywhere in the path. Safe's Zodiac Roles models this as *allowances*
   with a "same-oracle" constraint; our model has no concept of it.
5. **Delegation revocation** — there is no revocation, only `active = false` on a database row
   (`revokeSessionKey`, `:165-184`) which does not touch the chain or any already-signed authorization in
   flight. Turnkey and CDP both make revocation a first-class signed operation.

### What the market expresses (verified)

- **Zodiac Roles v2**: per-target, per-selector permissions with parameter conditions and allowance tracking
  (https://docs.zodiac.eco/developers/roles) — the reference for "express a spend policy against calldata,
  not just an amount".
- **Turnkey policy language**: typed expressions with `CronSpan('0 9 * * 1-5','8h','America/New_York')` for
  business-hours windows, EIP-712 payload decoding, and consensus/approval rules
  (https://docs.turnkey.com/features/policies/language). Nothing in our model can say "weekdays only, under
  $5k, to these three vendors, paid from this account".
- **CDP policy engine**: per-operation accept/reject with value/address/network criteria, reject-wins
  precedence, project-scope overrides account-scope
  (https://docs.cdp.coinbase.com/wallets/security-and-policies/policy-engine/overview). Sufficient for
  allowlists, structurally unable to express a rolling daily cap.
- **EIP-7710 / ERC-7715**: capability delegation and permission *requests*, Draft status
  (https://eips.ethereum.org/EIPS/eip-7710). Watch, don't build on.

### Verdict — **CHANGE**, keeping the EIP-712 design

1. **~~Promote EIP-712 to the approval signature too~~ — done in A0.4.** Proposals now carry a typed
   `Approval` struct for kill switch and wind-down, with `chainId`, verifying contract (the escrow) and a
   per-entity nonce, and the `AGENTS.md` invariant says EIP-712. The server-side nonce registry below is
   still open.
2. **Server-side nonce registry, mandatory.** A `used_authorizations(payer, nonce)` unique constraint is a
   two-hour change and closes the replay hole completely.
3. **Make the daily aggregate a server-side reservation, not a client counter.** Same table, one atomic
   statement, `recordSpend` inside the same transaction as the acceptance decision — and stop treating a
   failed spend write as non-fatal.
4. **Sum caps across chains in the engine**, keyed on `(entityId, token, UTC day)`, not per contract.
5. **Where a limit must survive a compromised daemon, put it on-chain** (§3) or in the signer's policy
   (§1). Keep the EIP-712 authorization as the *evidence* and the on-chain/provider rule as the *enforcement*.

**Cost of being wrong, this build:** a replayed authorization drains an agent's budget in seconds and the
ledger shows one payment. In a product whose pitch is "spend caps enforced by code", that is the demo-killer.

**Cost next build:** a mutable-off-chain cap is the first thing a security reviewer rejects for a
"zero-human treasury", because the human-free part is precisely what an attacker targets.

---

## 5. Auth: passkeys, OIDC, SAML

### What we built (verified)

- **OIDC ID-token verification is genuinely good** (`src/identity/oidc-token.ts`): `jose` with a local JWKS,
  algorithm allowlist (`:132-136`), kid-driven refetch (`:139-147`), issuer and audience checks, `exp`/`iat`
  with skew, `nonce` compared in constant time (`:171`), mandatory `sub/exp/iat` (`:155`). This is the
  correct shape and I would not rewrite it.
- **WebAuthn is correct too** (`src/identity/webauthn.ts`): delegating attestation and assertion to
  `@simplewebauthn/server`, `requireUserVerification: true` (`:141`, `:179`), origin/RP-ID/challenge from the
  relying party, and a strict counter-advance check that refuses a non-advancing counter as a cloned
  authenticator (`:192-198`) — including the subtlety that counters are meaningless on some platforms
  (`countersSupported`, `:193`).
- **SAML does not exist.** `samlProviders = new Map<string, any>()` (`service.ts:76`),
  `registerSAMLProvider(config: any)` (`:523-526`), and `SAMLProviderConfig` is a "placeholder structure"
  (`types.ts:155-156`). The class docstring says "OIDC/SAML SSO".
- **Our JWT is hand-rolled.** `auth.ts:1` imports `createHmac`; `:732` signs with HMAC-SHA256 over our own
  claim set. It is not a JWS: no `alg`/`typ` header, no `kid`, no key rotation, no `jose` verification
  path. Refresh-token families with theft detection are implemented (`:906-907`), which is more than most
  prototypes do — but the token format is ours alone.
- **State is in memory**: passkeys (`service.ts:44-48`), OIDC PKCE state (`:60`), enterprise sessions
  (`:71`), and the `TwoOfThreeCustody` policies/proposals. Multi-instance deployment breaks every one of them.

### What the market is (verified)

Enterprise SSO is bought as a per-connection managed service, and the pricing is public:
**WorkOS bills `$125` per connection for 1–15 (SSO and Directory Sync each), `$100` above that**
(https://workos.com/blog/auth0-enterprise-connect-vs-workos); Descope undercuts at `$60`/connection with a
free-forever tier (https://www.scalekit.com/blog/workos-alternatives); Auth0's differentiation is per-MAU
and "included on Free and Enterprise" SCIM (https://workos.com/blog/workos-vs-auth0-vs-frontegg).
The reason to buy rather than build is not the protocol — it is the **200 IdP quirks** (AAD's `groups`
overage claim, Okta's signed-assertion variations, SCIM's inconsistent PATCH dialects) and the audit
evidence that comes with a vendor who has already passed someone else's review.

What a security questionnaire actually asks, verified from a digital-asset-specific due-diligence
questionnaire: every answer needs "a document, a date and an owner", and the sections go to whoever holds
keys first (https://guardian.security/blog/digital-asset-vendor-due-diligence-questionnaire/). Concretely
and repeatedly: SOC 2 Type II (with auditor name and expiry, not "we are working on it"), ISO 27001/27701,
a current sub-processor list with change notification
(https://www.liminalcustody.com/buyers-guide/), SAML **and** SCIM provisioning
(https://synergetic.solutions/resources/templates/security-questionnaire-full/), key-ceremony and
deployment-topology diagrams, HSM vendor compatibility, and pen-test reports.

### Verdict

**KEEP** — `oidc-token.ts` and `webauthn.ts` as they are. Do not replace verified verification code with an
SDK; it is small, correct, and testable.

**CHANGE** — three things:

1. **Replace the hand-rolled JWT with `jose`** (already a dependency at `^6.2.18`): real JWS, `alg`/`kid`
   headers, asymmetric keys (EdDSA/ES256) with rotation, and verification through the same library that
   already validates OIDC tokens. HMAC with a process secret means every service that verifies a token can
   also mint one, and a leaked `signingSecret` (`auth.ts:126`) silently forges every session in the estate.
2. **Buy SAML, don't build it.** WorkOS ($125/connection) or Descope ($60/connection) as the enterprise-SSO
   broker, with our `EnterpriseIdentityService` consuming one verified assertion shape instead of N IdP
   dialects. If a customer's IdP speaks OIDC we already handle it; SAML is the 80% case in banks and law
   firms and we have literally zero lines of it.
3. **Persist identity state.** Passkeys, PKCE state, sessions, multisig policies and proposals all move to
   Postgres with TTL. An in-memory PKCE map means a second replica breaks login; an in-memory multisig map
   means a restart loses an in-flight kill-switch approval — that is a safety control failing open.

**ADD** — the procurement layer, which no amount of code substitutes for:
SOC 2 Type II + ISO 27001 evidence pack; a sub-processor register (every signer vendor in §1 is a
sub-processor and must be listed); key-ceremony documentation for the 2-of-3 (who generated which key, where,
under what dual control); a data-retention and residency statement; and a written, dated pen-test report.
`SECURITY.md` and `docs/security/` are a start; a questionnaire will ask for a certification, not a markdown
file.

**Cost of being wrong, this build:** a bank's vendor-risk team stops at "SAML — not implemented" and the
deal does not restart for two quarters. Meanwhile the HMAC JWT means a single leaked env var forges
`sponsoring_admin` sessions across every entity — a total-authorisation failure reachable from a
misconfigured log line.

**Cost next build:** every new enterprise customer adds an IdP integration we must write and test by hand,
at roughly the $125/connection the market already charges — while also owning the bugs.

---

## Target architecture, stated once

For the 2027 build, the shape that survives an audit:

| Layer | Choice | Why |
|---|---|---|
| Treasury account | **Safe** (LGPL, unmodified) per entity, threshold 2-of-3 | Verifiable on-chain, audited, exit rights, maps to our three roles |
| Signer keys | **Turnkey** default, **Fireblocks** for enterprise tier | Any EVM chain (Aevum works), best policy language, attestation, SOC 2 |
| Agent wallets | **EIP-7702** delegation to an audited 7579 account with an on-chain spending-limit validator, driven through EntryPoint v0.8 | Spend cap survives a compromised daemon; bundler unification means one path, not two |
| Authorization evidence | **EIP-712** typed data, server-side nonce registry, atomic daily reservation | Replay-proof, human-readable in hardware wallets |
| Cross-chain caps | Summed in the engine per `(entity, token, UTC day)`; mirrored from chain events | Our registry is multi-chain by design |
| SSO | OIDC verified by `jose` (keep), **SAML via WorkOS/Descope**, JWS instead of HMAC, SCIM for provisioning | IdP quirks are the product, not the protocol |
| Additions to `docs/` | SOC 2 evidence, sub-processor register, key ceremony, pen test | The questionnaire |

## What I verified vs inferred

**Verified** (read in code or fetched today): every line reference above; every URL and date cited; the
licences of `safe-smart-account` (LGPL-3.0), `eth-infinitism/account-abstraction` (GPL-3.0), Zodiac Roles v2
(LGPL-3.0-only) and v3 (BUSL-1.1 → LGPL 2030-03-01); Lit's Naga sunset and Chipotle's TEE architecture;
EntryPoint v0.8's native 7702 support; CDP's network enum and per-operation pricing; Turnkey's any-EVM-chain
statement and policy grammar; Dfns/Privy/Fireblocks list pricing; WorkOS/Descope per-connection pricing.

**Inferred** (my judgement, labelled as such): that enterprise treasuries will accept provider-hosted TEE
signing over self-hosted threshold MPC in 2027 — the procurement evidence (CCSS Level 3, SOC 2, insurance)
points that way, but no source states it; that Safe will remain the enterprise default through 2027; the
48-hour/one-week effort estimates; and that a replayed authorization is the first thing an auditor tests,
which follows from the replay hole being trivially demonstrable rather than from a published checklist.

**Not verified:** whether Turnkey's policy engine can decode our specific escrow calldata on a custom chain
(it can decode EVM calldata and is marketed as such for "Tier 4" chains like Robinhood Chain —
https://www.turnkey.com/blog/robinhood-chain-support — but Aevum has not been tested); whether Lit's
Chipotle can sign for chain 44005 end-to-end; and any current Google Cloud crypto-custody pricing.
