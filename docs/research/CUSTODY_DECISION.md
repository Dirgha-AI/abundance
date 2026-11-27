# Custody decision — the recommendation

2026-11-27. This is the decision memo. The evidence behind it is in
[`SIGNER_DECISION.md`](SIGNER_DECISION.md) (signing backends, 54 sources) and
[`SAFE_DECISION.md`](SAFE_DECISION.md) (on-chain dual control). Read those for the citations; this
file is the call, the reasoning in one pass, and the order of work.

## The decision in one paragraph

**Two separate things were being treated as one.** The agent's hot key and the humans' authority keys
are different problems with different failure modes, and the approval threshold belongs to *authority*,
not to *payments*. So: **Turnkey signs the agent's unattended payments under a per-transaction cap and
payee allowlist, a Safe owned 2-of-3 holds the treasury and grants the agent a bounded role, and the
escrow keeps the caps it already enforces.** The agent can spend inside its envelope with no human
present; a human is required only to change the envelope, move funds outside it, or stop the machine.

The sentence we can defend afterwards is not "2-of-3 is enforced on chain for payments" — that would
mean two signatures per payment, which is the product's negation. It is: **every payment is executed by
an account owned 2-of-3, under a permission 2-of-3 granted, inside caps the contract enforces.**

## Decision 1 — signer: Turnkey for the agent, nobody for the humans (yet)

**Turnkey** for the agent hot key. It is the only vendor that is both chain-agnostic and able to read
our authorization inside the signer:

- Its docs state that "the chain ID is part of the signed transaction, so Turnkey does not need to add
  a chain before you can use it" — the exact constraint that eliminated CDP. No registration for 44005.
- The policy namespace exposes `eth.eip_712.domain.chain_id`, `eth.eip_712.primary_type` and
  `eth.eip_712.typed_message[...]`, so a per-transaction cap and payee allowlist on our `Payment`
  struct are expressible in the signer itself, not only in our engine.

**The caveat that shapes everything else:** Turnkey's policy language is **stateless** — logical and
comparison operators, `in`, list functions, `Timestamp`, `CronSpan`, request-scoped keywords only. No
counter, no sum. A rolling 24-hour cumulative cap cannot live there, whatever the marketing implies.
It has to live in our engine as a reservation and in the escrow as an on-chain counter.

That exposes a real inconsistency we should fix while we are in here: the escrow's `dailyCap` resets on
`block.timestamp / 1 days`, which is a UTC-day bucket, not a rolling window. The product says rolling.
Pick one — I would keep the UTC-day bucket on chain (cheap, unambiguous) and state it as such.

**For the human authority keys: no SaaS, yet.** Their keys are the ones that authorise cap changes and
the kill switch, so they should be hardware-held, not held by a vendor whose outage becomes our
outage. Hardware wallets as Safe owners cost nothing and are the strongest story in a security review.
Dfns or Fireblocks become the answer only when a customer demands institutional custody of those keys,
and that is the enterprise tier, not this build.

Keeping the agent's signer and the humans' keys in different places is deliberate: one Turnkey outage
must not be able to both drain the agent's budget and block the humans who would stop it.

## Decision 2 — custody: yes to Safe, with two conditions

Safe is the right authority layer — audited, recognised, and the thing a treasury reviewer already
trusts. But two facts change how we adopt it.

**Condition one: Safe does not exist on our chain.** I probed `rpc-test.qday.info` directly.
`eth_getCode` returns `0x` at every canonical address: the singleton factory `0x914d…43d7`, Safe
v1.4.1 `0x4167…461a`, SafeL2 `0x29fc…C762`, the proxy factory `0x4e1D…ec67`, Safe v1.5.0, EntryPoint
v0.8 and Zodiac Roles v2.1.1. Nothing. On Aevum, adopting Safe means *we* deploy and vouch for it,
which is a trust story we would have to tell to every auditor. On Base it is already canonical
everywhere.

That reinforces the audit's existing P1: **make Base the default chain.** Deploy Safe on Aevum only
for the testnet demo and label it as such; do not put a customer's authority on a self-deployed Safe
unless they ask for it and understand who deployed the singleton.

**Condition two: a Safe threshold on payments would kill the product.** If every payment needs two
signatures, autonomy is gone and we have built a multisig with extra steps. So the threshold guards
authority, and a permission guards the hot path:

| Actor | Can do unattended | Needs the 2-of-3 |
|---|---|---|
| Agent (Zodiac Roles v2.1.1 member, LGPL) | Pull from the Safe to allowlisted payees up to `perTxCap`, until the role's repeating allowance is exhausted, into the escrow's settlement entry point only | nothing else — no selector that changes its own envelope is in the role |
| Sponsor + manager (+ independent guardian) | — | cap changes, allowlist changes, module install, owner set, wind-down, out-of-policy transfers, kill switch |
| Us | nothing | nothing — we are never an owner; that would make us a custodian |

Roles **v2.1.1** specifically: Zodiac Roles v3 is BUSL-1.1 until 2030-03-01 and cannot ship. v2 is
LGPL-3.0.

## The smallest honest change, and the full one

The 2-day change that makes the sentence true: move `setPayeeAllowlist` and a new `setCaps` off
`managerAgent` and onto the Safe, so the envelope cannot be widened by the party it constrains. That
alone converts "one EOA signs" into "one EOA signs inside an envelope it cannot widen", which is the
claim that matters.

The full path is ≈15 dev-days: deploy Safe (Base canonical, Aevum via our own deterministic deploy),
make the Safe the escrow's admin, install Zodiac Roles v2.1.1 with a repeating allowance, migrate the
kill switch onto `execTransaction`, and add the tests that fail if an agent can widen its own envelope.

Deferred, deliberately: ERC-4337 and EIP-7702 (no bundler and no verified chain capability on 44005),
self-hosted Safe Transaction Service, Roles v3, and per-period signed budget certificates.

## What this means for the two questions I asked you

You asked whether to pick a signer and whether to start on Safe. The answer to both is yes, and they
are one piece of work rather than two, because they solve different halves of the same problem:

1. **Turnkey** for the agent key — decision made, cost is a free tier plus usage, and no chain
   registration is needed. The integration is a signer behind our existing `AgentWallet` interface.
2. **Safe + Zodiac Roles v2** for authority — decision made, ~15 dev-days, gated on Base becoming the
   default chain so we are not the ones vouching for the singleton.
3. **Hardware-held owner keys** — no vendor, no subscription, and the strongest answer in a security
   review.
4. **Rolling caps stay ours** — in the engine as a reservation, in the escrow as a counter. Do not
   expect a vendor policy engine to hold state, and do not describe a UTC-day bucket as a rolling
   window.

If you want one thing to start on Monday: the 2-day envelope change, because it is the difference
between a false claim and a true one, and it does not depend on a vendor account, a chain migration or
a new deployment.
