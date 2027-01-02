# On-chain dual control that still lets an agent pay

Date: 2026-11-27. Scope: how to make "2-of-3" true on chain for a non-custodial treasury on
**QDay Aevum (chain id 44005)** while an agent still settles x402 payments unattended inside its caps.

Method, so the reader knows what is measured and what is researched:

- **Measured** items were run from this machine on 2026-11-27: `eth_getCode` against
  `https://rpc-test.qday.info`, and a Foundry gas harness on Safe v1.4.1 (`forge 1.10.0`, solc 0.8.24,
  optimizer 200 runs; verified in a local scratch Foundry project).
- **Researched** items are cited by URL; GitHub facts carry the API's own dates.
- Anything inferred is labelled `INFERRED`.
- **No prices are invented.** Where a vendor or firm does not publish a price, the document says so.

---

## 0. The verdict in five lines

1. **Take option D**, in a specific shape: the *Safe* holds the treasury and owns the escrow's
   policy; the *agent* holds a Zodiac Roles v2 role scoped to the escrow's payment entry point; the *escrow*
   keeps enforcing per-tx and daily caps on chain.
2. **Who is 2-of-3:** sponsor key, manager key (held by the customer's human operator, never by the
   agent process), and an independent guardian. Threshold 2. **We are never an owner** — otherwise
   we become a custodian and the repositioning in `VERDICTS.md` §2.26 collapses.
3. **Where human approval sits:** per **policy change** (cap, allowlist, module install, owner set)
   and per **budget period** (the role's repeating allowance). Never per payment. With no human
   present the agent can pay any allowlisted payee up to the per-tx cap until the daily counter is
   exhausted, and can do nothing else.
4. **The sentence "2-of-3 is enforced on chain for payments" is false under any design that keeps
   unattended payments**, including ours. Replace it with: *"Every payment is executed by an account
   whose authority is 2-of-3, through a spend permission that 2-of-3 granted, inside caps the
   contract enforces."* The smallest change that makes **that** sentence true is not a multisig — it
   is moving cap and allowlist authority off `managerAgent`.
5. **≈15 dev-days.** Defer 4337/7702, self-hosted Safe Transaction Service, and per-period signed
   budget certificates.

---

## 1. What is actually enforced today (verified, this repository)

| Surface | Reality | Evidence |
|---|---|---|
| `settleX402Payment` | One EOA — sponsor **or** manager — can make the escrow pull tUSD8 from *its own* balance (`transferFrom(msg.sender, …)`) to any allowlisted payee up to `perTxCap`, until `dailyCap` is reached. No signature is checked. | `contracts/AbundanceTreasuryEscrow.sol:217-228`, modifier at `:114-122` |
| Allowlist (`setPayeeAllowlist`) | Sponsor **or** manager, one signature. The agent can widen its own payee set. | `:193-200` |
| Caps (`perTxCap`, `dailyCap`) | Set once in `incorporateEntity`, no setter anywhere. Changing a cap requires a redeploy. | `:137-161` |
| Kill switch | Genuinely dual-controlled: two distinct signers, action must match, 24h expiry. | `:163-191` |
| `managerAgent`, `windDownBeneficiary` | Immutable after incorporation; no rotation. | `:139-160` (no setter) |
| 2-of-3 request/approval engine | TypeScript, EIP-712 `Approval` typed data (chain id, escrow, nonce, deadline), consulted only for kill-switch and wind-down. Nothing consumes an executed proposal. | `src/custody/two-of-three.ts`; `docs/research/CUSTODY.md` §2 |

So the treasury is, precisely, a **single-key hot wallet with on-chain caps and a payee list the
same key can edit**. Two properties follow that matter for every option below: caps are frozen
forever (a bug in them is a redeploy), and the agent can enlarge the set of places it may send money.

One deployment datum to anchor cost comparisons: the escrow itself cost **3,071,296 gas** at ~7 wei
base fee (`docs/DEPLOYED_TESTNET.md`).

---

## 2. Option A — Safe (safe-smart-account v1.4.1, LGPL-3.0)

### 2.1 Can it be deployed on an arbitrary chain? Yes. Not by accident, and not for free of process.

Safe's contracts are chain-agnostic; what is chain-specific is the address, which is fixed by a
CREATE2 deployment from a factory that must already exist at a canonical address. The factory address
is `0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7` on every bytecode-compatible EVM network, produced by
the one-time deployer `0xE1CB04A0fA36DdD16a06ea828007E35e1a3cBC37`
(https://github.com/safe-global/safe-singleton-factory, accessed 2026-11-27). Because the deploy
transaction carries a chain id, someone must sign it for 44005, and that key is held by the Safe team.

Safe's documented procedure for a new chain is therefore four steps
(https://docs.safe.global/core-api/safe-contracts-deployment, last updated 2026-11-27):

1. Get the chain onto chainlist / `ethereum-lists/chains`. **Already done for us** —
   `eip155-44005.json` exists and declares `"name": "QDAY Aevum Testnet"`, chainId 44005, features
   `EIP155` and `EIP1559`, RPC `https://rpc-test.qday.info`
   (https://github.com/ethereum-lists/chains/blob/master/_data/chains/eip155-44005.json, fetched 2026-11-27).
2. Open a `safe-singleton-factory` issue; a bot returns the deployer address and the amount of native
   token required; fund it; the team signs and deploys. **Review cadence is two weeks.**
3. Run `npm run deploy-all 44005` from `safe-smart-account` to place the nine singletons.
4. Register the addresses in `safe-deployments`.

**Measured now, on 44005 (2026-11-27, `eth_getCode` at `latest`), all `0x` — no code:**

| Contract | Canonical address | Version | Present on 44005 |
|---|---|---|---|
| Safe singleton factory | `0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7` | — | no |
| Safe (L1) singleton | `0x41675C099F32341bf84BFc5382aF534df5C7461a` | v1.4.1 | no |
| SafeL2 singleton | `0x29fcB43b46531BcA003ddC8FCB67FFE91900C762` | v1.4.1 | no |
| SafeProxyFactory | `0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67` | v1.4.1 | no |
| Safe (L1) singleton | `0xFf51A5898e281Db6DfC7855790607438dF2ca44b` | v1.5.0 | no |
| EntryPoint | `0x4337084d9e255ff0702461cf8895ce9e3b5ff108` | v0.8 | no |
| Roles v2.1.1 mastercopy | `0xF2964CE6161ce0e75964Fe7927cE114cb0B283D5` | v2.1.1 | no |
| Zodiac CREATE2 factory | `0xce0042b868300000d44a59004da54a005ffdcf9f` | — | no |

Addresses for v1.4.1 and v1.5.0 from
https://github.com/safe-global/safe-deployments/blob/main/src/assets/v1.4.1/safe.json and
`.../v1.5.0/safe.json` (fetched 2026-11-27); EntryPoint from the v0.8.0 README
(https://github.com/eth-infinitism/account-abstraction/blob/v0.8.0/README.md, "always deployed at
address `0x4337084d9e255ff0702461cf8895ce9e3b5ff108`"); Roles mastercopy from
`packages/evm/mastercopies.json` on the `v2` branch, where 2.1.1 is the entry at that address.

**Two escape hatches, and their cost.** (a) We can broadcast the Safe-signed factory transaction
ourselves if the team publishes one for 44005 — they will not, because the tx is signed per chain.
(b) We can deploy the *same bytecode* through our own CREATE2 factory and accept **different**
addresses: reproducible for us, verifiable by code hash, but not `0x4167…`, so nothing downstream
that assumes the canonical address (the Safe SDK's default, the Transaction Service's master-copy
registry, the web UI) works out of the box. `INFERRED` from the factory README's framing: canonical
addresses are the product; per-chain self-deployment forfeits them.

**`safe-deployments` does not cover unknown chains.** The package ships a static
`networkAddresses` map — v1.4.1 lists 415 chain ids, v1.5.0 lists 143 — and 44005 is in
neither (checked programmatically against the two JSON files above, 2026-11-27). So
`getSafeSingletonDeployment({ network: "44005" })` returns nothing and the Safe SDK cannot wire a
deployment for us; step 3 above (deploy, then add ourselves to the registry, or point the SDK at
explicit addresses) is the work.

**Version choice.** v1.5.0 exists (published 2025-07-03,
https://api.github.com/repos/safe-global/safe-smart-account/releases): it adds the Extensible Fallback
Handler, fixes the EIP-1271 function signature in the validation path, deprecates zkSync EraVM, and
drops `createProxyWithCallback`. v1.4.1's last patch is `v1.4.1-3` (published 2024-10-02). The task
names v1.4.1, and it is the right default: it is the version Zodiac Roles v2 is exercised against and
the one every tool assumes. v1.5.0 is a deliberate later migration, and since Safe proxies are not
upgradeable in place, a migration is "new Safe, move assets".

**Gas, measured not quoted** (local Foundry harness, Safe v1.4.1 `Safe` singleton, 3 owners,
threshold 2, 2026-11-27):

| Operation | Gas |
|---|---|
| `createProxyFactory.createProxyWithNonce` + `setup` (3 owners, 2-of-3) | **281,894** |
| `execTransaction` with 2 owner signatures, cold | **103,347** |
| second `execTransaction`, warm storage | **69,136** |
| (reference) today's `AbundanceTreasuryEscrow` constructor | 3,071,296 |

`INFERRED` gas→money: at the 7 wei base fee the escrow deploy actually paid, 281,894 gas is
`≈1.97e6 wei ≈ 0.00000000197 tQDAY`. On a chain with a real fee market the number that matters is
the gas, and it is chain-determined.

**What breaks with no Safe Transaction Service.** The Transaction Service is the off-chain ledger of
*pending* Safe transactions: it collects owner signatures, assigns nonces, and indexes history
(https://github.com/safe-global/safe-transaction-service, README fetched 2026-11-27). Without it:
no shared proposal queue, no "sign here" links, no history API, and `Safe{Wallet}` web cannot show the
chain at all — the Config Service must list the chain *and* point at a Transaction Service per chain
(https://docs.safe.global/config-service-configuration/add-or-edit-chain). Self-hosting is
documented, including the custom-network path of registering master copies and proxy factories in the
admin panel (https://docs.safe.global/core-api/safe-infrastructure-deployment); event-indexing mode
works without a tracing node if we deploy the **SafeL2** singleton, since only v1.3.0+ L2 events are
indexed. Our answer: **do not self-host it for the pilot.** We collect signatures ourselves — EIP-712
hash, two signatures, one `execTransaction` — which is what the service does anyway, minus the UI.

### 2.2 Which module gives a scoped hot path?

**Allowance Module (`safe-modules`, LGPL-3.0, v1.0.0).** Maintained and freshly audited: the repo's
own commit log shows "Nethermind Allowances v1.0.0 audit" added 2026-09-02
(https://github.com/safe-fndn/safe-modules/commits/main, fetched 2026-11-27). Semantics from the
README and source: a *delegate* may move a token out of the Safe, to **any** address, up to a periodic
allowance; the module instructs the Safe to call `transfer` on the token
(https://github.com/safe-fndn/safe-modules/blob/main/modules/allowances/README.md). That is a
**transfer allowance, not a policy**: it cannot express our payee allowlist, cannot scope calldata,
and gives the delegate a token-drain channel to an arbitrary address. It is a fine second line of
defence behind something that already scopes the target, and the wrong primary control.

**Zodiac Roles v2** is the scoped hot path. A role is a set of `(target, function)` entries with
conditions on parameters, granted to a member address; the member calls
`execTransactionWithRole(target, value, data, operation, roleKey, shouldRevert)` and the module checks
the call against the role before forwarding it to the Safe's `execTransactionFromModule`. Licence
**LGPL-3.0**: the `v2` branch `LICENSE` is the LGPL text (fetched 2026-11-27). Mastercopy for
**v2.1.1** is `0xF2964CE6161ce0e75964Fe7927cE114cb0B283D5`, per `mastercopies.json` on the `v2` branch.

**Is v2 maintained? Yes, actively — and the last patch was a security fix.** v2.1.1 (2026-06-08,
commit `218a516`) fixed three real defects: `SignatureChecker` regression, **`Array.Some` evaluating
only the first payload element** (a scoping bypass), and `Bitmask` treating padding as data
(https://github.com/zodiaceco/zodiac-modifier-roles/commits/v2, fetched 2026-11-27). v2 has since
moved to its own repository, `zodiaceco/zodiac-modifier-roles-v2`, with commits on **2026-11-25**
(feature work on nested-calldata conditions; SDK 4.2.0), and the v3 README states plainly that v2 is
"the version in production today" (https://github.com/zodiaceco/zodiac-modifier-roles/blob/main/README.md).
Practical consequence: **pin 2.1.1 or later**; anything earlier carries the `Array.Some` bypass.
Audit status: one report by G0 Group dated Jan 2022 sits in the repo (`packages/evm/docs`), which by
its date does not cover the 2026 security fixes — `INFERRED`, and a reason to keep the escrow's own
caps underneath rather than trusting role conditions alone.

**Roles v3 is not an option today.** SPDX header verified in source: `BUSL-1.1`, "Copyright (c) 2026
GG DAO LLC", **"Converts to LGPL-3.0-or-later on 2030-03-01"**
(https://github.com/zodiaceco/zodiac-modifier-roles/blob/main/packages/evm/contracts/Roles.sol, fetched
2026-11-27). The README says it "is not yet released for production" and is deployed nowhere. So the
answer to "BUSL until when, exactly" is **2030-03-01**, and the practical answer is "not usable in a
commercial product before then".

### 2.3 What an auditor and a buyer say

- **Auditor:** the Safe bytecode is a known quantity with published audits and a bug bounty; the
  *assembly* is now ours. Findings will land on (i) "a module bypasses the threshold by design" —
  mitigated only by who can install one, (ii) role permissions that are broader than documented —
  e.g. a role that can call any function on the token, (iii) absence of a module guard, and (iv) the
  guard itself as a DoS surface: Safe's own docs warn a guard "has full power to block" and a broken
  one locks funds (https://docs.safe.global/advanced/smart-account-guards, fetched 2026-11-27).
- **Buyer:** recognises the account, can verify owners and threshold on a block explorer, and can
  exit to their own Safe without us. This is the strongest procurement answer of the four options.

### 2.4 Failure modes

| Failure | Effect | Mitigation |
|---|---|---|
| Module compromised | Module calls execute arbitrary transfers; threshold irrelevant | Install only via 2-of-3; module guard `checkModuleTransaction`; escrow caps still bound loss to one day's cap |
| Guard bug | Payments revert; funds frozen until a 2-of-3 tx removes the guard | Keep the guard's logic trivial and tested; document the removal path |
| One owner key lost | 2-of-3 still works | — |
| Two owner keys lost | Funds frozen (no recovery) | Guardian is a distinct party; `drainTo` needs 2-of-3 so it does not help here — this is the honest cost of immutability |
| Roles mastercopy mis-scoped | Agent can pay outside the allowlist | Escrow enforces allowlist and caps independently; role is the outer bound, not the only one |
| No Transaction Service | No proposal UI; we run our own signing flow | Signature collection in our own service, idempotent by Safe nonce |

### 2.5 Migration cost from today

Deploy factory + nine singletons + Roles mastercopy per chain (one-off, scripted); deploy one Safe per
entity with the three owners; install Roles as a module (a 2-of-3 Safe transaction); move escrow
authority from `managerAgent` to the Safe and add a spender role. The escrow's own logic barely
changes — see §5.

---

## 3. Option B — bespoke 2-of-2 EIP-712 inside our own escrow

Design: sponsor and manager sign an EIP-712 struct over `{chainId, verifyingContract, entityId,
nonce, deadline, action, amount, payee}`; the escrow checks both, then executes. Fast path: one
signature plus an on-chain rolling counter, valid while `spent + amount <= periodBudget`.

What an auditor will demand, all of it standard and all of it ours to get right:

1. **Domain separation** per EIP-712 including `chainId` and `verifyingContract`
   (https://eips.ethereum.org/EIPS/eip-712) — otherwise a signature from the testnet replays on
   mainnet, or from one escrow into another.
2. **Nonce discipline**: monotonic per entity *and* per signer, consumed before external calls,
   immutable on failure, and safe under two signers submitting the same action concurrently.
3. **Deadline** checked against `block.timestamp`, with a short window, or a signed approval becomes a
   standing licence.
4. **Malleability**: reject `s > secp256k1n/2` (EIP-2), or two signatures verify for one approval.
5. **ERC-1271** if either role ever becomes a contract — which it will, the moment a sponsor is a Safe.
6. **The budget certificate is itself an authorization.** The single-signature fast path is only safe
   if the *period budget and its bounds* were signed by both parties, and if the counter cannot be
   reset by the spender. Get that wrong and "2-of-2 per period" degrades to "1-of-1 plus a number".

- **Auditor verdict `INFERRED`:** this is auditable in a week or two of review, but every subsequent
  change re-opens the audit, and there is no exit right, no tooling, no explorer UI, and no
  independent party who has read it. The finding that will hurt is not a bug — it is "the control is
  bespoke, thus unverified by anyone but you".
- **Buyer verdict:** "who audited this, and can I see the signers?" — the second question is
  answerable, the first is a recurring cost. No CFO recognises the account; there is nothing to point
  a block explorer at that a treasury reviewer has seen before.
- **Failure modes:** a lost sponsor key **froze the treasury today** and still does unless the
  approval path includes a recovery action; a bug in the fast-path counter mints budget; a domain bug
  is a cross-chain replay. Each is silent until it is fatal.
- **Migration cost:** smallest of the four — add `ECDSA`/EIP-712 to one contract, two roles, ~6-8 days
  including tests. It keeps the immutable escrow and the sponsor+manager `drainTo` shape the audit
  recommended (`VERDICTS.md` §2.9).

---

## 4. Option C — session keys under ERC-4337, or EIP-7702 delegated EOAs

Facts that decide this on Aevum before any design discussion:

- EIP-7702 is **Final** (https://eips.ethereum.org/EIPS/eip-7702, fetched 2026-11-27) and merged into
  ERC-4337: EntryPoint **v0.8** accepts an `eip7702Auth` field and is always at
  `0x4337084d9e255ff0702461cf8895ce9e3b5ff108`
  (https://github.com/eth-infinitism/account-abstraction/blob/v0.8.0/README.md).
- **44005 has no EntryPoint** (measured above, `0x`). Nothing in the chain's own metadata claims
  Pectra: `eip155-44005.json` declares only `EIP155` and `EIP1559`. Whether the chain accepts
  type-`0x04` set-code transactions is **unverified** — I did not send one, and no documentation
  surfaced that says either way. A 7702 path therefore starts with an unknown that can only be
  resolved by testing on the testnet.
- A validator is a *new critical contract we write*. The dual control moves from "Safe owners" into
  "whoever the validator says may spend", which is exactly the bespoke-audit exposure of option B,
  plus bundler infrastructure that does not exist on this chain.

- **Auditor:** the validator is the whole security boundary; it must resist signature replay, must
  not be upgradeable by the session key, and must enforce caps with the same care as an escrow.
  ERC-7579 exists as the modular interface the ecosystem converged on but is a standard, not an
  implementation we inherit.
- **Buyer:** nothing to inspect. No Safe, no threshold, no explorer-recognisable account.
- **Failure modes:** bundler down = no payments (liveness now depends on one relayer); delegation
  changed by the EOA's key = silent authority swap; validator bug = unbounded spend.
- **Migration cost:** highest of the four, and it depends on an unverified chain capability.

**Verdict: defer.** It is the right long-term shape for *agent wallets* and the wrong first move on a
chain where the infrastructure does not exist.

---

## 5. Option D — recommended: Safe owns authority, a role pays, the escrow enforces

```
        sponsor key ─┐
      manager key ──┼──► Safe (2-of-3, per entity) ──owns──► AbundanceTreasuryEscrow
     guardian key ──┘         │  owner-only: setCaps, setAllowlist, setAgent, drainTo,
                              │              kill-switch arm, upgrade-of-policy
                              └── module installed by 2-of-3: Zodiac Roles v2.1.1
                                        │  role "payer": target = escrow only,
                                        │  function = settleX402Payment only,
                                        │  param condition = amount,
                                        │  repeating allowance = daily budget
                                        ▼
                                  agent key (hot, in the daemon)
```

Read it as three layers, each of which fails safely into the next:

1. **Authority (2-of-3).** Owner set is sponsor, manager, guardian; threshold 2. Every function that
   changes what the agent may do is `onlyOwner` on the escrow (i.e. `msg.sender == safe`) or a Safe
   transaction (module install, guard change, owner/threshold change). The agent cannot reach any of
   them: it is a Roles member, not an owner.
2. **Envelope (2-of-3, once per period).** The role grant is the budget: target and function pinned,
   amount condition, repeating allowance equal to the daily cap and reset on a fixed boundary. Set by
   a Safe transaction, so granting or widening a budget is a 2-of-3 event that is visible on chain and
   auditable as an approval.
3. **Contract caps (no signature).** `settleX402Payment` still enforces `perTxCap`, the daily counter,
   the payee allowlist and the kill switch. If the role is misconfigured or the module is compromised,
   the loss is bounded by what the escrow allows — which is the reason not to replace the escrow with
   generic Safe transfers.

One mechanical detail makes that third layer real: `settleX402Payment` pulls funds from **`msg.sender`**,
not from the contract (`tusd8.transferFrom(msg.sender, payee, amount)`, `:226`), so the payer is
whoever calls it. In the hybrid the caller is the Safe, so the Safe must hold a tUSD8 allowance
granted to the escrow — and that allowance is a fourth, independent bound, set by a 2-of-3 transaction
and never by the agent. It also means x402 settlement never moves customer funds into our contract;
only locked task escrows do (`lockTaskEscrow`, `:243`). Any redesign must keep the funds on the
customer's side of the boundary or it stops being non-custodial.

**Keep the immutable escrow, and keep the audit's recommendation.** Replace `onlySponsorOrManager` with
`onlyPolicyAuthority` (`msg.sender == safe`) on the policy functions, and gate payments on the same
`msg.sender == safe`, then add `drainTo(address)` gated by the Safe for wind-down. Note what that does
and does not buy: the escrow can no longer tell an owner transaction from a module-forwarded one,
because in both cases the caller *is* the Safe. Escalation resistance therefore lives in the **role's
selector allowlist**, not in the escrow — a member cannot call `setPayeeAllowlist` because Roles denies
any function outside the role before the Safe ever executes. Two independent locks, in two places, and
the honest description places each where it belongs. Immutability plus a
2-of-3 `drainTo` is the story `VERDICTS.md` §2.9 argues for, and it survives the "no upgrade path"
critique because the escape hatch is a governed transfer, not a proxy admin.

**One honest gap.** A compromised agent key can still spend one day's cap to allowlisted payees. That
is the product: unattended payment means a hot key with a bounded loss. What 2-of-3 buys is that the
bound cannot be raised, the payee set cannot be widened, the module cannot be swapped, and the
treasury cannot be emptied — by the agent or by one human.

---

## 6. The four questions, answered

### 1. Which option, and what are the owner roles and threshold?

**D.** Safe v1.4.1 (SafeL2 singleton) per entity, unmodified, LGPL-3.0. Three owners, **threshold 2**:
the sponsoring member's key, the manager's key (held by the customer's human operator, *not* by the
agent process), and an independent guardian. The agent is not an owner; it is a member of one Zodiac
Roles v2.1.1 role whose only permitted action is calling `settleX402Payment` on that entity's escrow.
We are never an owner — see `AGENTS.md` ("not a custodian") and `VERDICTS.md` §2.26.

### 2. Where does human approval sit?

- **Per policy change:** owner set, threshold, module install/removal, guard, caps, allowlist, agent
  identity, wind-down. Always 2-of-3, always a Safe transaction.
- **Per budget period:** the role's repeating allowance is the period budget, granted by 2-of-3 and
  effective until changed. Daily is the natural period because the contract's counter is daily.
- **Per payment:** never. With no human present the agent can call `settleX402Payment` for any
  allowlisted payee, any amount up to `perTxCap`, until the daily counter is exhausted, and nothing
  else — no allowlist edit, no cap edit, no module change, no transfer out of the Safe.
- **Out of policy, immediately:** nothing works until a human is present. Refunds stop as well: `refundEscrow` is reachable by the payer or the sponsor today (`:294-310`) and must become `onlyOwner`.

### 3. What must be true before the sentence is honest?

The literal sentence — *"2-of-3 is enforced on chain for payments"* — implies two signatures per
payment. That is incompatible with the product, so the sentence must change, not the contract. The
honest sentence is: *"Every payment is executed by an account owned 2-of-3, under a spend permission
2-of-3 granted, within caps the contract enforces."*

Three facts make **that** true, and each needs a test that fails when broken:

1. **The agent cannot change its own envelope.** `setPayeeAllowlist` must be `onlyOwner`; caps must be
   settable by the Safe (today they are immutable with no setter at all). *Test:* a call from the
   agent key reverts.
2. **The spender is distinct from the approvers, and cannot escalate.** The agent's member address
   appears in no owner slot, and the role's selector allowlist contains exactly
   `settleX402Payment`. *Test (forge, against the module):* the member, calling through the module,
   succeeds on `settleX402Payment` inside caps and reverts on `setPayeeAllowlist`, `setCaps` and
   `transfer` — and the member address is asserted absent from `getOwners()`.
3. **The envelope is on chain and 2-of-3.** The role grant and the caps are readable state set by a
   2-of-3 transaction. *Test:* a forge test that attempts the payment from the agent succeeds inside
   caps and reverts outside, with the Safe as the only address able to move the boundary.

**The smallest change that makes it true** is item 1 alone: move allowlist (and new cap) authority from
`managerAgent` to a 2-of-3 holder. That is roughly two days of work and it removes the failure mode the
whole thesis is about — an agent that can widen its own limits. Everything else in option D makes the
answer *verifiable* (a standard account, an explorer-visible threshold), not *true*.

### 4. Effort, and what we defer

`INFERRED` estimates, dev-days, one engineer:

| Work | Days |
|---|---|
| Deploy path: singleton factory request + nine singletons + Roles mastercopy + registry entry on 44005 | 2 |
| Escrow changes: `onlyPolicyAuthority` on policy, payment gate on the Safe, `setCaps`, `drainTo`, payee setter, kill-switch arming; forge tests incl. "member cannot escalate through the module" | 3 |
| Safe deployment per entity + Roles role definition (SDK) + install script | 3 |
| TS side: signature collection for Safe transactions (EIP-712, nonce, idempotency), agent path via `execTransactionWithRole`, receipt reconciliation, replacing the fabricated 4337 `success: true` | 4 |
| Tests: forge suite + vitest integration against a local anvil with Safe + Roles | 2 |
| Docs: `CHANGELOG.md`, `docs/WALLET.md`, `VERDICTS.md` §2.11 status flip, runbook for "guard broke / owner lost" | 1 |
| **Total** | **≈15** |

Deferred, deliberately: ERC-4337/7702 agent accounts (needs a chain capability we have not verified and
a bundler that does not exist on 44005); self-hosted Safe Transaction Service (our own signing flow
covers the pilot); Zodiac Roles v3 (BUSL until 2030-03-01); per-period signed budget certificates in the
AP2 mandate shape (`VERDICTS.md` §2.5) — valuable, but an evidence artifact that sits *behind* a working
envelope; and a second-chain rollout, which is where the canonical-address procedure gets exercised for
real.

---

## 7. Sources

Fetched 2026-11-27 unless a page states its own update date.

- Safe singleton factory and canonical addresses: https://github.com/safe-global/safe-singleton-factory
- Safe v1.4.1 / v1.5.0 deployments: https://github.com/safe-global/safe-deployments/blob/main/src/assets/v1.4.1/safe.json, `.../v1.4.1/safe_l2.json`, `.../v1.4.1/safe_proxy_factory.json`, `.../v1.5.0/safe.json`
- Safe release dates: https://api.github.com/repos/safe-global/safe-smart-account/releases
- Install Safe on your chain: https://docs.safe.global/core-api/safe-installation-overview (updated 2026-11-27)
- Safe contracts deployment procedure: https://docs.safe.global/core-api/safe-contracts-deployment (updated 2026-11-27)
- Safe Guards (and the DoS warning): https://docs.safe.global/advanced/smart-account-guards
- Safe infrastructure / Transaction Service and Config Service: https://docs.safe.global/core-api/safe-infrastructure-deployment, https://docs.safe.global/config-service-configuration/add-or-edit-chain, https://github.com/safe-global/safe-transaction-service
- Safe Allowance Module (LGPL-3.0, v1.0.0): https://github.com/safe-fndn/safe-modules/blob/main/modules/allowances/README.md; audits added 2026-09-02 per https://github.com/safe-fndn/safe-modules/commits/main
- Zodiac Roles v2 licence and mastercopy: https://github.com/zodiaceco/zodiac-modifier-roles/blob/v2/LICENSE, `.../v2/packages/evm/mastercopies.json`; v2.1.1 commit 2026-06-08: https://github.com/zodiaceco/zodiac-modifier-roles/commits/v2; v2 home: https://github.com/zodiaceco/zodiac-modifier-roles-v2 (commits 2026-11-25)
- Zodiac Roles v3 licence and status: https://github.com/zodiaceco/zodiac-modifier-roles/blob/main/packages/evm/contracts/Roles.sol, https://github.com/zodiaceco/zodiac-modifier-roles/blob/main/README.md
- EntryPoint v0.8 address: https://github.com/eth-infinitism/account-abstraction/blob/v0.8.0/README.md
- EIP-7702 (Final): https://eips.ethereum.org/EIPS/eip-7702
- EIP-712: https://eips.ethereum.org/EIPS/eip-712
- Chain 44005 metadata: https://github.com/ethereum-lists/chains/blob/master/_data/chains/eip155-44005.json

Not published, and therefore absent above: any audit price, any Safe hosting price, any Zodiac support
price, and any tQDAY or QDAY market price (the token is a testnet token; no price exists to quote).
