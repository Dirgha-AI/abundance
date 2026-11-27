# SIGNER — which backend signs for the agent, and which for the humans

Research date: **2026-11-27**. Every external claim below was fetched today unless it carries another
date; the access date is 2026-11-27 for all vendor pages. Anything I concluded rather than read is
labelled **inferred**.

Scope: two signing jobs that are not the same job.

- **(a) The agent hot key.** Unattended, machine-driven, bounded by a spend policy, signing every
  x402 payment on QDay Aevum (chain id `44005`). It must sign **EIP-712** (`Payment` typed data,
  `domain.chainId = 44005`) and an occasional settlement transaction.
- **(b) The human authority keys.** Sponsor and manager. They approve policy changes, transfers above
  the agent's cap, the kill switch and the wind-down. They are used rarely, by people, and must
  survive the vendor.

Repo grounding: `src/wallet/agent-wallet.ts:28-31` already defines the interface we need
(`WalletSigner { address; signTypedData }`), so adapter code is cheap in every direction. What is not
cheap is the **address**, because `contracts/AbundanceTreasuryEscrow.sol` binds an entity to two
addresses at `incorporateEntity` (`:137-160`) and never lets either change — no setter exists for
`sponsoringMember` or `managerAgent` (verified: `grep "function set"` returns only `setKillSwitch`
`:163` and `setPayeeAllowlist` `:193`). That fact drives the migration answer in §7.3.

---

## 1. The answer

**Agent hot key: Turnkey.** It is the only vendor that is simultaneously (i) chain-agnostic by
construction, (ii) able to read and enforce limits on **our** EIP-712 typed structure inside the
enclave, and (iii) priced per signature with no floor. It signs for chain `44005` today with no
registration step, and the policy namespace exposes the fields to gate on: `eth.eip_712.domain.chain_id
== 44005`, `eth.eip_712.typed_message['amountMicro'] <= <cap>`, `eth.eip_712.typed_message['payee'] in
[...]`. I have verified the namespace and the field-access syntax in Turnkey's docs; I have not yet
run our exact `Payment` struct through its parser (§7.5).

**Human authority keys: not the same vendor, and not a vendor-held hot key.** They belong in a Safe
3-of-5 on `44005`, with hardware-held owner keys — the on-chain threshold from `CUSTODY.md` §2. Where
an institutional co-signer is needed for operations or recovery, **Dfns** in a *hybrid* deployment is
the right second vendor: the customer operates one MPC signer, so the vendor cannot sign alone, and
its "every contract call needs approval" behaviour — a defect for agents — is exactly the property you
want on the authority path.

The split is deliberate: one vendor outage must not be able to both drain the agent's budget and
block the humans who would stop it. Different trust domain, different vendor, different key type.

**The cheap-and-boring alternative, stated fairly:** AWS KMS `ECC_SECG_P256K1` per agent, with our own
policy engine authorising each signature before the KMS call. It is ~$1/month per key plus $0.15 per
10,000 signatures, chain-agnostic by construction, and no vendor can rug a key that lives in our own
AWS account. It is strictly worse on exactly one axis that matters to a buyer: the spend rule is not
*inside* the signer, so a compromised daemon that can call KMS can sign anything our IAM allows. See
§7.4 for the honest version of that argument and when it wins.

---

## 2. The deciding axis — can it sign for chain 44005?

The distinction that matters is not "EVM or not". It is whether the vendor takes **an opaque payload
whose chain id we chose** or **a network name from a list the vendor maintains**.

| Vendor | 44005 today | Mechanism, and what you pass |
|---|---|---|
| **Turnkey** | **Yes, no registration** | "Turnkey supports any EVM-compatible chain for address derivation, transaction signing, and policies… the chain ID is part of the signed transaction, so Turnkey does not need to add a chain before you can use it" (https://docs.turnkey.com/features/networks/ethereum). You pass the RLP-encoded unsigned tx (chain id inside) to `SIGN_TRANSACTION_V2`, or EIP-712 typed data to `sign_raw_payload` with `encoding: PAYLOAD_ENCODING_EIP712, hashFunction: HASH_FUNCTION_NO_OP` (https://docs.turnkey.com/api-reference/activities/sign-raw-payload). The enclave returns signed RLP; **we** broadcast to `rpc-test.qday.info`. |
| **Dfns** | **Yes, after a registration step** | "Bring Your Own Chain": "For an EVM network, registration asks only for… its name, chain ID and JSON-RPC endpoint" and "On DFNS-hosted environments, our operations team registers networks on request" (https://dfns.co/article/bring-your-own-chain, undated, read 2026-11-27). Signing itself takes a hex-encoded unsigned tx, chain id inside the RLP (https://docs.dfns.co/api-reference/sign/evm). So: a support ticket, not a code change. |
| **Fireblocks** | **Yes, via raw signing** | For an asset it does not know: `"operation": "RAW"`, `"algorithm": "MPC_ECDSA_SECP256K1"` plus a `derivationPath` under `extraParameters.rawMessageData` (https://developers.fireblocks.com/transactions/raw-signing). Caveat: "Policies reject all raw transactions by default" and must be explicitly enabled per vault and derivation path (https://developers.fireblocks.com/docs/raw-signing). |
| **Privy** | **Yes** | `eth_signTransaction` carries `chainId` as a parameter ("The chain ID as an integer or hexadecimal string. Defaults to mainnet (0x1) if omitted", https://docs.privy.io/wallets/using-wallets/ethereum/sign-a-transaction), and Privy documents itself as "compatible with any EVM-compatible chain" (https://docs.privy.io/basics/react/advanced/configuring-evm-networks). **Inferred:** server-side signing for an unlisted chain needs no dashboard entry, because the chain id is request data. |
| **Coinbase CDP** | **No — with one escape hatch that does not help** | `sendEvmTransaction` / `signEvmTransaction` take a `network` enum (`base, base-sepolia, ethereum, ethereum-sepolia, avalanche, polygon, optimism, arbitrum, arbitrum-sepolia, world, world-sepolia`) compared against the policy criterion `evmNetwork` (https://docs.cdp.coinbase.com/api-reference/v2/rest-api/policy-engine/policy-engine). There **is** `signEvmHash` — "for signing an arbitrary 32 byte hash" — so CDP could technically produce a valid 44005 signature by signing a precomputed sighash. But at that point the policy engine cannot see value, destination or calldata; you have bought a KMS with worse audit rights. |
| **Circle** | **No on testnet, yes on mainnet** | "For mainnet `EVM` wallets, you can sign on any EVM-compatible blockchain using its standard chain ID"; but `EVM-TESTNET` wallets are limited to a fixed list of chain ids, and **`44005` is not in it** (verified by searching the fetched list — it runs 9, 16, 18 … 168587773) (https://developers.circle.com/wallets/sign-tx-chain-id). So Circle works for Aevum **mainnet** ("Q1 2027" per our own `VERDICTS.md`), not for the testnet we deploy to. |
| **Crossmint** | **Unverified, probably not** | Signing takes a `chain` label (`"chain": "base-sepolia"`) from a fixed table, with an "Other EVM chains" row marked available-but-not-self-serve (https://docs.crossmint.com/introduction/supported-chains). Smart wallets also need on-chain deployment before typed-data signing works. **Inferred:** not usable on 44005 without a bespoke deployment. |
| **AWS / GCP KMS** | **Yes by construction** | You sign a 32-byte digest; the chain is our problem. AWS: `ECC_SECG_P256K1` with `ECDSA_SHA_256`, and the `Sign` API distinguishes `MessageType` full-message vs digest (https://docs.aws.amazon.com/kms/latest/developerguide/symm-asymm-choose-key-spec.html, https://docs.aws.amazon.com/kms/latest/APIReference/API_Sign.html). GCP: `EC_SIGN_SECP256K1_SHA256`, "This curve is only supported for HSM protection level" (https://docs.cloud.google.com/kms/docs/reference/rest/v1/CryptoKeyVersionAlgorithm). |
| **Anchorage / Coinbase Prime** | n/a for us | Custodians. Funds move to them, which contradicts the product's first load-bearing claim (`AGENTS.md`: "It is not a custodian"). Anchorage's model is vault membership with "a minimum quorum of 2 approvers" (https://docs.anchorage.com/knowledge-base/platform/users/security) — a good answer to question (b) if we were a custodian, which we are not. |

**Turnkey has already onboarded chains of exactly our shape.** It shipped "Robinhood Chain support"
on 2026-07-01 (https://www.turnkey.com/blog/robinhood-chain-support) — an EVM chain that no network
enum listed when it launched — and the docs list a dozen such chains "not exhaustive". **Inferred:**
44005 needs no announcement; it is the same code path.

---

## 3. Policy expressiveness, capability by capability

The five things a spend policy must express: per-transaction cap, rolling 24h cumulative cap,
destination allowlist, time window, second approver above a threshold.

| Capability | Turnkey | Dfns | Fireblocks | Privy | CDP | Circle agent wallets | AWS/GCP KMS |
|---|---|---|---|---|---|---|---|
| Per-tx cap | **Yes** — `eth.tx.value > X` or `eth.eip_712.typed_message['amount'] <= X` | **Yes** — `TransactionAmountLimit` (USD) / `TransactionAmountLimitNominal` (asset units) | **Yes** — `amountScope: SINGLE_TX` | **Yes** — conditions on tx `value` | **Yes** — `ethValue` criterion | **Yes** — `--per-tx` | No |
| Rolling 24h cumulative | **No** — see below | **Partial** — `TransactionAmountVelocity`, but USD-priced only and fails closed on a token with no market price | **Yes** — `amountScope: TIMEFRAME` + `periodSec`, accumulates | No | No | **Yes** — `--daily/--weekly/--monthly` | No |
| Destination allowlist | **Yes** — `eth.tx.to == '0x…'` / list `in` | **Yes** — `TransactionRecipientWhitelist` | **Yes** — source/destination whitelists | **Yes** — `to` field rules | **Yes** — `evmAddress` | **Yes** — `--rule-type contract-allowlist`, address rules | No |
| Time window | **Yes** — top-level `time` with `Timestamp()` / `CronSpan('0 9 * * 1-5','8h','America/New_York')` | **Inferred yes** — velocity windows imply periods; the policy reference is access-gated (§9) | **Yes** — `periodSec`; admin time windows via rule conditions | **Yes** — `current_unix_timestamp` lt/gte rules | No | No published window rule | No |
| 2nd approver above threshold | **Yes** — `consensus` with two `approvers.any(…)` conjuncts; activity waits in `ACTIVITY_STATUS_CONSENSUS_NEEDED` for 24h | **Yes** — `RequestApproval` + approval groups + quorum ("2 out of 5 admins") | **Yes** — action `2-TIER` | **No** — ALLOW/DENY only | **No** — accept/reject only | No published approval flow | No (IAM only) |

Sources: Turnkey grammar and operators (https://docs.turnkey.com/features/policies/language); Turnkey
consensus/condition structure and default-deny evaluation (https://docs.turnkey.com/features/policies/overview);
Turnkey's own worked examples of allowlist, per-tx cap and dual approval
(https://docs.turnkey.com/solutions/company-wallets/agentic-wallets); Turnkey time gating
(https://docs.turnkey.com/features/policies/time-based-policies); Dfns rule table and the
"fail closed" warning (https://docs.dfns.co/core-concepts/policies.md); Fireblocks rule structure,
`amountScope`/`periodSec`/`2-TIER` (https://developers.fireblocks.com/reference/configure-transaction-authorization-policy);
Privy policy overview and Ethereum examples (https://docs.privy.io/controls/policies/overview,
https://docs.privy.io/controls/policies/example-policies/ethereum); CDP criteria
(https://docs.cdp.coinbase.com/api-reference/v2/rest-api/policy-engine/policy-engine); Circle agent
wallet policies (https://developers.circle.com/agent-stack/agent-wallets/wallet-operations/custom-policies).

### 3.1 The one gap that matters, stated honestly

**Turnkey's policy language is stateless.** The grammar has logical operators, comparisons, `in`,
list functions (`all/any/filter/count`), `Timestamp()` and `CronSpan()`; the keywords are all
request-scoped (`activity`, `eth.tx`, `eth.eip_712`, `wallet`, `approvers`, `credentials`)
(https://docs.turnkey.com/features/policies/language). Nothing in it can reference a *previous*
activity, so it cannot sum. A per-tx cap multiplied by an unbounded number of tx is not a daily cap.
Turnkey's marketing calls these "spending-cap policies … over a defined timeframe"; the language it
publishes expresses the *timeframe*, not the *sum* (**inferred** from the grammar — I could not find a
counter or aggregation keyword anywhere in it).

That is not a reason to reject Turnkey. It is a reason to be clear about where the cumulative cap
lives:

1. **On chain, in the escrow** — `_enforcePolicyAndTrackSpend` (`contracts/AbundanceTreasuryEscrow.sol:202-215`)
   already enforces `perTxCap` and `dailyCap` per entity and is the authority for money that moves
   through `settleX402Payment`. Note it resets on `block.timestamp / 1 days`, which is a **UTC-day
   bucket, not a rolling 24h** — a policy that says "rolling 24h" is not what the contract does.
2. **In the engine, as a reservation** — atomic, per `(entity, token, 24h window)`, refusing the
   signature request before it reaches Turnkey at all.
3. **In Turnkey, as the outer blast radius** — per-tx value cap, payee allowlist, chain id, key
   expiry, and a second approver above a threshold. This is the layer that survives a compromised
   daemon: the daemon can only ask for what the enclave will grant.

Dfns's cumulative rule is closer in intent but worse in our case: "The only cumulative amount limit,
`TransactionAmountVelocity`, is in USD, so it needs a market price and **fails closed for a token
without one**" (same page). tUSD8 has no price feed. So on Dfns, capping cumulative spend for our
token is not possible at all — only transaction *count*.

### 3.2 Dfns cannot police our agent's signatures

This is the finding that decides Dfns's placement. From the same page:

> "`TransactionAmountLimit`, `TransactionAmountLimitNominal`, and `TransactionRecipientWhitelist` only
> evaluate plain value transfers. When the recipient or amount cannot be inferred from the activity (a
> raw signature request, a swap, a contract call, or a 0-value transaction), these rules **fail closed
> and trigger**."

Every agent payment we make is a raw signature request (EIP-712 authorization) or a contract call. On
Dfns, each one either blocks or requires a human approval. It is unusable for unattended agents and
excellent for the human path — which is precisely how §1 assigns it.

---

## 4. Key model, where the shard lives, what happens in an outage

| Vendor | Model | Where the secret is | Vendor outage | Exit |
|---|---|---|---|---|
| **Turnkey** | Full key reconstructed only inside an AWS Nitro Enclave; verifiable remote attestation, reproducible builds, QuorumOS source public (https://www.turnkey.com/security-by-turnkey) | AWS, three regions listed for subprocessors (us-east-1, eu-central-1, ap-southeast-1) | Signing stops. Turnkey's status page showed all systems operational on 2026-11-27; the recent entries visible were dashboard verification-email delivery on 2026-11-18/19 (https://www.turnkey-status.com/) | **Yes** — `EXPORT_WALLET` reveals the BIP-39 seed, decrypted in the browser; "Turnkey never sees the seed phrase"; export is policy-gated and permanently recorded (https://docs.turnkey.com/support/dashboard/export-wallet) |
| **Dfns** | Threshold MPC across independent signers; no single signer holds the key; can run in Nitro (https://docs.dfns.co/core-concepts/dfns-security-model) | Cloud (all shares at Dfns), **hybrid** (customer runs one signer → cryptographic veto), or on-prem (https://docs.dfns.co/advanced/deployment-models/mpc) | Cloud: signing stops. Hybrid: you still hold a share but below threshold → signing stops too | No seed to export by design; exit is "customer-operated shares survive, vendor shares don't" |
| **Fireblocks** | MPC-CMP in Intel SGX; policy enforced inside the enclave | Fireblocks + customer recovery (KeyLink / backup) | Signing stops | No key export from MPC vaults (**inferred**: MPC shares are not a seed) |
| **Privy** | "Distributed key sharding" — entropy split into encrypted shares "stored across separate security boundaries"; the full key exists only during reconstruction inside an AWS Nitro Enclave, which has "no persistent storage, no interactive access, and no network connectivity" (https://docs.privy.io/security/wallet-infrastructure/architecture) | Privy enclave + customer authorization context | Signing stops | Export exists for user wallets; **not verified today** for server wallets |
| **CDP** | MPC shares in AWS Nitro, Coinbase-operated (per `CUSTODY.md` §1, sourced to CDP docs) | Coinbase | Signing stops | Export available via CDP API for EVM accounts (**not verified today**) |
| **AWS KMS** | HSM-backed asymmetric key, FIPS-validated hardware; key never leaves | Our AWS account, our IAM | Signing stops for that region; multi-Region keys allow a replica that can sign (**inferred** from AWS multi-Region key feature) | **Yes, fully** — the key is ours; no vendor relationship to exit |
| **GCP KMS** | Same shape, secp256k1 HSM-only | Our GCP project | Same | Yes |

The honest sentence for a security questionnaire: *with any of the first five, a regional AWS or
vendor-API outage means the agent stops paying — which is the correct failure mode for a spend
authority, as long as the human kill switch and wind-down do not share the same dependency.* That is
the second reason the authority keys live in a Safe rather than in Turnkey.

---

## 5. Pricing, published only

| Vendor | Free tier | Unit price | Floor / commitment |
|---|---|---|---|
| **Turnkey** | 1,000 wallets, 25 signatures/month | PAYG **$0.10/signature**; Pro **$0.05**; Enterprise "as low as **$0.0015**" (https://www.turnkey.com/pricing) | Pro **$99/month**; Enterprise custom |
| **Dfns** | 30-day sandbox trial, testnets only | No per-transaction fee; per-year plans | **$800/yr** Starter (1 chain, 10 wallets, 100 signatures/mo), **$8,000/yr** Basic (3 chains, 10k wallets, 1,000 sigs), **$35,000/yr** Pro (all chains, 50k wallets, 10,000 sigs), 100,000 sigs Enterprise (https://dfns.co/pricing) |
| **Fireblocks** | none published | Not published per signature | **$999/month** Essentials, up to 6 months, $1M quarterly outbound; custom "starting at $36,000 per year" (https://www.fireblocks.com/pricing) |
| **Privy** | Free to 499 MAU with "50K signatures and $1M transaction volume … every month" | **$299/mo** (500–2,499 MAU), **$499/mo** (2,500–9,999); enterprise "as low as $0.001/signature" (https://www.privy.io/pricing) | none self-serve |
| **CDP** | 5,000 wallet operations/month | **$0.005 per wallet operation**; send = 2 ops, 7702 delegation = 2, policy eval = 1 (https://docs.cdp.coinbase.com/wallets/pricing) | none |
| **Circle** | Not published as a free tier — "free to launch" marketing, then volume tiers | **$0.038 → $0.012 per wallet/month**, by volume (https://www.circle.com/wallets) | none |
| **AWS KMS** | 20,000 requests/month, **asymmetric excluded** | **$1/key/month**; **$0.15 per 10,000 asymmetric requests** (https://aws.amazon.com/kms/pricing/) | none |
| **GCP KMS** | — | **Not quoted here** — Google publishes per-key-version and per-operation rates by region; I did not fetch a figure today, so I will not state one | none |

Do the arithmetic on our volume before anything else. At **10,000 payments/day** with two signatures
each (authorization + settlement), that is **20,000 signatures/day**:

- Turnkey Pro: **$1,000/day ≈ $30,000/month**.
- Turnkey Enterprise at $0.0015: **$30/day ≈ $900/month**.
- CDP-equivalent ops: 40,000 ops/day = $200/day ≈ $6,000/month.
- AWS KMS: $1/key + 600,000 asymmetric signatures/month at $0.15 per 10k ≈ **$10/month**.

The list-price gap between Turnkey PAYG and Turnkey Enterprise is a 66× difference on the same
product, which tells you the enterprise number is a negotiation, not a rate card. Budget the
conversation, not the number.

---

## 6. Audit posture

| Vendor | Certification | Third-party testing | Note for a reviewer |
|---|---|---|---|
| **Turnkey** | SOC 2 Type II, GDPR (https://docs.turnkey.com/security/trust-center) | Cure53, Trail of Bits, Zellic audits; reproducible builds + attestation published (https://www.turnkey.com/security-by-turnkey) | Publishes a subprocessor list; 21 subprocessors as summarised on 2026-11-03, including AWS and — oddly — Anthropic and OpenAI (**third-party aggregation**, https://stratadb.io/subprocessors/turnkey.com — verify on the Trust Center itself before quoting it to a customer) |
| **Dfns** | SOC 2 Type II, ISO 27001 (https://docs.dfns.co/core-concepts/dfns-security-model) | "continuous third-party audits"; EU-hosted regional API (`api.dfns.io`, `api.uae.dfns.io`) | The EU/UAE residency option is the reason Dfns wins European procurement |
| **Fireblocks** | SOC 2 Type II "with zero material findings", ISO 27001/27017/27018/22301, **C4 CCSS QSP Level 3** — first in the world (https://www.fireblocks.com/platforms/security) | "Regular penetration testing by world-class providers and NCC-audited cryptographic libraries" (same page) | This is the vendor a bank's vendor-risk team has already approved. CCSS L3 certification announced 2022-12-16 (https://www.fireblocks.com/blog/fireblocks-achieves-first-ever-ccss-qsp-level-3-certification) |
| **Privy** | SOC 2 Type II, renewed report covering 2025-11-01 → 2026-02-01 (https://www.privy.io/security) | Cure53 (2023-02), Zellic (2023-06), SwordBytes (2023-12), Doyensec (2024-02) | Stripe-owned since the 2025-06-11 acquisition announcement; a reviewer will ask which entity's SOC 2 covers the product and what happens on change of control |
| **CDP** | Inherits Coinbase compliance; SOC 2 and KYT in-line per `CUSTODY.md` §1 | Coinbase security programme | The most conservative *legal* answer and the least capable *technical* one for our chain |
| **Circle** | A regulated payments company (I did not verify which entity or which licences cover the wallet product today) | — | Regulatory weight is Circle's selling point; the testnet chain allowlist is its limit for us |
| **AWS / GCP KMS** | FIPS-validated HSMs, ISO 27001/27017/27018, SOC 1/2/3 reports available under NDA | Continuous by AWS/Google | The strongest primitive and the weakest policy. Nothing to review but IAM |

Incidents: no signing-affecting incident on Turnkey's public status page in the recent window; recent
entries are dashboard email delivery on 2026-11-18/19 (https://www.turnkey-status.com/, read
2026-11-27). I did not find and will not claim a clean multi-year uptime record for any vendor — that
is a question for the contract's SLA, not the docs.

---

## 7. Direct answers

### 7.1 Which vendor where

**Turnkey for the agent hot key.** Not because it is best overall — Fireblocks is — but because it is
the only vendor that satisfies both hard constraints at once: it signs a chain nobody has heard of
*and* it can evaluate our typed spend authorization. One Turnkey **sub-organization per customer
entity**, one non-root user per agent, root quorum held by us (never by the agent — Turnkey's own
guide warns "Never create agents as root users. Root users bypass the policy engine entirely").

**Safe 3-of-5 on 44005 for the human authority keys**, with hardware wallets for the humans. If a
vendor-held authority key is required for operations, use **Dfns hybrid** — never Turnkey, never the
same org as the agent key. The reason is blast radius, not capability: Turnkey could host both, and
then one compromised Turnkey credential or one vendor compromise is the whole authority structure.

An uncomfortable direct answer: **today the code has no authority keys at all.** The money path is
`onlySponsorOrManager` against a single EOA (`contracts/AbundanceTreasuryEscrow.sol:114-118, 217-228`),
and `settleX402Payment` pulls funds with `transferFrom(msg.sender)`. No signing backend fixes that.
Choosing a vendor before fixing it would be choosing who holds a key that already has too much power.

### 7.2 What breaks first at 10k payments/day

**Cost, before throughput.** 20,000 signatures/day is $30k/month on Turnkey's published Pro rate and
about $900/month at the published enterprise floor. The rate card, not the architecture, is the first
wall — and it is the argument for opening the enterprise conversation in month one rather than after
the pilot.

Throughput second: Turnkey publishes **1 RPS on Free and Pay-as-you-go, 3 RPS on Pro, up to 60 RPS on
Enterprise, with a default 10 RPS per-sub-organization cap across all plans**, enforced as per-minute
buckets (https://docs.turnkey.com/reference/rate-limits). Ten thousand payments spread over a day is
0.23 RPS — comfortable. A burst of 100 payments arriving in a 10-second window is 20 RPS and fails.
Since sub-organizations are per entity, a single busy customer hits the 10 RPS sub-org ceiling while
the parent org is idle. **Inferred:** the design consequence is a queue with backpressure and
`429`-aware retry in front of the signer, plus a custom sub-org limit for large entities.

Third, and this one is ours: **one EOA per entity on one chain means sequential nonces**. A single
stuck or underpriced transaction stalls that entity's entire payment pipeline until it is replaced.
At 10k/day you need a nonce manager that can bump-and-replace, or per-entity parallelism above one
signer. None of that is the vendor's fault; all of it surfaces at the same time.

### 7.3 Migration cost to the enterprise tier

The adapter is a day: `WalletSigner` already exists, Turnkey and Fireblocks both expose
sign-typed-data and sign-transaction.

The expensive part is the address, and whether you can keep it:

- **Turnkey export preserves the address.** `EXPORT_WALLET` gives the BIP-39 seed, policy-gated and
  recorded at https://docs.turnkey.com/support/dashboard/export-wallet. *If* the destination will
  import a secp256k1 key (a contract negotiation, and not something Fireblocks' MPC vault is designed
  for — **inferred**), migration is a config change and a re-attestation.
- **If it will not, the address changes — and today that is a one-way door.** `incorporateEntity`
  writes `sponsoringMember` and `managerAgent` and no setter exists for either
  (`contracts/AbundanceTreasuryEscrow.sol:137-160`). A new agent address cannot become the entity's
  manager. Funds cannot be swept either: every exit path (`settleX402Payment`, `settleTaskEscrow`,
  `refundEscrow`) is gated on one of those two addresses, and there is no wind-down payout function
  despite `windDownBeneficiary` being stored (`:31`, never paid). In-flight escrows at the old address
  can be settled by the sponsor but never by the new agent.

So the real migration cost is **re-incorporating every entity, re-allowlisting every payee, and
draining in-flight escrows by hand through the sponsor key** — days of operator work per customer,
and a customer-visible event. The mitigation is one function: a `setManagerAgent` (and
`setSponsoringMember`) gated by the same 2-of-3 that governs the kill switch. Ship that **before**
choosing a vendor, or the vendor choice becomes permanent.

### 7.4 The boring answer: KMS plus our own policy engine

Take it seriously, because it is the only option here where the key is unambiguously ours and the
counterparty risk is a company that has never lost an HSM key.

What it costs: **$1/month per key, $0.15 per 10,000 asymmetric signatures**, and the free tier
explicitly excludes asymmetric requests (https://aws.amazon.com/kms/pricing/). Signing is a
`Sign` call with `ECC_SECG_P256K1` and `MessageType: DIGEST` over our keccak hash
(https://docs.aws.amazon.com/kms/latest/APIReference/API_Sign.html) — chain id irrelevant, EIP-712
digest irrelevant. Two engineering details, both known and small: normalise `s` to the lower half of
the curve (EIP-2) and recover the `v` byte by trying both and checking against the derived address.

What it buys: an agent key whose misuse requires compromising our AWS account, not a vendor's API. No
per-signature unit economics at all. No chain-support question, ever.

What it costs you in the sales cycle, and this is the whole argument: **the rule stops being part of
the signer.** With KMS, "the agent can spend at most X/day to these payees" is a sentence about *our*
daemon. A compromised daemon with a valid IAM role signs anything. Every claim in `AGENTS.md`
("the rules are a program, not a policy document… enforced by code the governed entity cannot edit at
runtime") gets weaker, because the enforcement lives in the same process the agent can influence.

**When KMS wins outright:** if the buyer is a single enterprise deploying into their own cloud, KMS
is the better product — their key, their IAM, our policy engine as software they can audit. **When
Turnkey wins:** the multi-tenant, self-serve case, where the value proposition is precisely that an
attacker who owns our daemon still cannot exceed the policy. Run both behind `WalletSigner`: KMS as the
sovereign/self-hosted tier, Turnkey as the managed tier. That is 200 lines of adapter, not a rewrite,
and it turns an architectural bet into a deployment option.

### 7.5 Confirm or refute: does the recommendation sign for 44005 today, and what do we pass?

**Confirmed, for Turnkey, with no registration step** — per its own statement that any EVM chain is
supported for "address derivation, transaction signing, and policies" because "the chain ID is part of
the signed transaction". Two payloads, depending on what we are signing:

**An EIP-712 spend authorization** (the x402 path, `src/wallet/agent-wallet.ts:222-227`):

```json
{
  "type": "ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2",
  "organizationId": "<agent-sub-org>",
  "timestampMs": "<now>",
  "parameters": {
    "signWith": "<agent wallet address>",
    "payload": "<hex of the EIP-712 encoded Payment struct>",
    "encoding": "PAYLOAD_ENCODING_EIP712",
    "hashFunction": "HASH_FUNCTION_NO_OP"
  }
}
```

The enclave parses the payload, so a policy may reference
`eth.eip_712.domain.chain_id == 44005`, `eth.eip_712.primary_type == 'Payment'`,
`eth.eip_712.typed_message['payee']` and `eth.eip_712.typed_message['amountMicro']` — the exact
shape from Turnkey's own example (`eth.eip_712.typed_message['amount'] <= 100000000000000000000`,
https://docs.turnkey.com/features/policies/language).

**A settlement transaction:** `ACTIVITY_TYPE_SIGN_TRANSACTION_V2` with the RLP-encoded unsigned
transaction (chain id 44005 inside it), returning signed RLP that we broadcast to
`rpc-test.qday.info`. Do **not** use Turnkey's
Transaction Management (`ethSendTransaction`) path: it is documented as available on "a specific set
of networks", and 44005 is not one of them.

What I have **not** verified: that a Turnkey policy written against our `Payment` type with seven
fields and a nested `EIP712Domain` evaluates correctly end to end. Privy documents a real trap in this
area — "an `ethereum_typed_data_message` condition only evaluates when the `types` map declared in the
policy matches the `types` map in the signing request exactly… the fields within each type must appear
in the same order"
(https://docs.privy.io/controls/policies/example-policies/ethereum) — and Turnkey's parser is a
different implementation but the same class of risk. **The first engineering task is a test
organization on 44005 that signs one real `Payment` authorization and proves the policy denies an
over-cap amount and an off-allowlist payee.** One afternoon, and it is the only claim in this memo
that a reviewer cannot check from a browser.

---

## 8. What to do first, in order

1. **`setManagerAgent` / `setSponsoringMember`, gated by the 2-of-3.** Until this exists, every
   vendor decision is permanent per customer. This is a contract change and a Foundry test.
2. **Turnkey test organization on 44005**, one real typed-data signature, policy denying over-cap and
   off-list payee. If the policy cannot read our struct, the recommendation reverts to KMS (§7.4).
3. **Turnkey sub-org per entity**, agent as non-root user, root quorum held outside the product, key
   expiry bound to the entity's policy, per-tx cap and payee allowlist only where the escrow also
   enforces them.
4. **Rolling-24h cap in the engine as a reservation**, because Turnkey cannot sum and the contract
   resets on a UTC-day boundary, not a rolling window.
5. **Safe 3-of-5 as the authority path**, before the first customer with real money. The current
   single-EOA money path is the finding that will end a procurement, not the signer choice.

---

## 9. Verified vs inferred vs not verified

**Verified today** (fetched, quoted above): Turnkey's any-EVM-chain statement, policy grammar, time
gating, consensus/dual-approval examples, rate limits, list pricing, SOC 2 and audit list, idempotency
and 24-hour approval window, wallet export mechanics, status page; Dfns's rule table, the "fail closed
on raw signature / contract call" warning, the USD-only cumulative limit, BYOC registration path,
pricing tiers, SOC 2 + ISO 27001, MPC deployment models; Fireblocks raw signing for unsupported assets,
default-deny on raw transactions, `amountScope`/`periodSec`/`2-TIER`, pricing, certifications; Privy
chain-id and typed-data policy fields, pricing, SOC 2 window; CDP's network enum, `signEvmHash`,
$0.005/op pricing; Circle's any-chain-id mainnet signing, the testnet allowlist **without 44005**, the
agent-wallet per-tx/daily/weekly/monthly policy CLI and its mainnet-only prerequisite, wallet pricing;
AWS KMS key spec, `MessageType`, $1/key + $0.15/10k asymmetric; GCP's HSM-only secp256k1.

**Inferred** (my judgement): that Turnkey's policy language cannot express a rolling sum (read from
the grammar, no counter keyword — not stated by Turnkey as a limitation); that Privy server signing
needs no per-chain registration; that Fireblocks MPC vaults will not import an exported secp256k1 key;
that a single-address agent key needs a nonce manager at 10k/day; the effort sizes.

**Not verified, and named so nobody repeats it as fact:** whether Turnkey's EIP-712 parser accepts our
exact `Payment` type layout (§7.5); any Google Cloud KMS price; Crossmint's behaviour on a chain it has
never seen; whether Circle will add 44005 to the testnet allowlist on request; Turnkey's contractual
SLA and its behaviour during the 2026-11-15 AWS us-east-1 disruption (the status page lists AWS as a
dependency; it did not record a signing outage, which is not the same as proof).
