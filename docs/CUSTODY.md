# Custody

Two independent layers hold the treasury: the **custody policy** (`TwoOfThreeCustody`,
2-of-3 EIP-712 approvals, backed by PostgreSQL since A4.1f) and, on Base, a
**Safe** (v1.4.1, three owners, threshold 2) that owns whatever contract roles
should not sit on a single key.

## The agent is not a custody signer

The agent signs EIP-712 `Payment` authorizations bounded by `AgentWallet`
(chain, payee allowlist, per-payment and daily caps). It never holds a policy
key, so an agent compromise cannot move value outside the caps and cannot change
the policy.

## Deploying the Safe (A5.2)

```bash
SAFE_OWNERS=0xmember,0xthirdParty,0xguardian \
BASE_SEPOLIA_RPC_URL=https://sepolia.base.org \
DEPLOYER_PRIVATE_KEY=0x… \
node --experimental-strip-types scripts/deploy-safe.ts
```

`scripts/deploy-safe.ts` refuses anything but exactly three owners and threshold
2, deploys through `@safe-global/protocol-kit`, waits for the receipt and prints
`{ address, owners, threshold, transactionHash }`.

`tests/contracts/safe.anvil.test.ts` proves the property on an Anvil fork of Base
Sepolia (2/2): the deployed Safe reports the three owners and threshold 2, one
owner's confirmation cannot execute a transfer, and the same transfer executes
once a second owner confirms. The fork is required because a bare Anvil chain has
no Safe v1.4.1 singleton, and `protocol-kit` refuses to guess addresses.

## The hot path runs through Zodiac Roles v2 (A5.3)

The agent key is not a Safe owner and never holds the Safe's signing threshold.
It is a **member** of one role in a Zodiac Roles v2.1.1 module attached to the
Safe (`contracts/zodiac/`, vendored unmodified from the pinned upstream commit;
see `contracts/zodiac/README.md`).

The role grants exactly what a hot-path payment needs and nothing else:

- one target (`AbundanceTreasuryEscrow`) with one permitted selector,
  `settleX402Payment`, and no delegatecall or value send;
- a repeating allowance on the `amount` argument: 300 tUSD8 per UTC day, refilled
  by the module, so a single key cannot spend the day's budget twice even if the
  escrow's own caps are higher;
- membership is a bool on the module's `assignRoles`; only the Safe (Roles owner)
  can call it, so the agent cannot widen its own role or allowance.

Calls arrive as `execTransactionWithRole(to, value, data, operation, roleKey,
shouldRevert)`, execute from the Safe through `execTransactionFromModule`, and
any call outside the role reverts with `ConditionViolation` before the target is
reached — including the A1.3 setters (`setCaps`, `setPayeeAllowlist`,
`setKillSwitch`, `rotateRoles`), any other target (the token included), any other
selector, and delegatecalls.

Proof: `test/ZodiacRoles.t.sol`, 9/9. A real Safe v1.3.0 (2-of-3) is deployed,
two owners execute every permission change, and the tests show the agent
executing a permitted call from the Safe, being refused the four setters and
every other target/selector/operation, being unable to edit its own role, and the
daily allowance exhausting and refilling a day later.

## What the Safe does and does not own yet

The escrow contract (`contracts/AbundanceTreasuryEscrow.sol`) has **no admin
role**. Its control surface is the sponsor/manager EIP-712 signature pair and
`rotateRoles`, and its daily cap is a contract constant. There is therefore no
“escrow admin” for the Safe to become; putting custody behind a Safe for the
escrow needs a contract change (an `owner`/`admin` with an `onlyOwner` setter)
before the Safe can be its authority. This is a gap in the A5.2 card as written,
not something the deploy script can paper over.

The Safe is still the right owner for anything added later that does take an
owner — a Roles module (A5.3), a fee-recipient setter, or a cap registry.

## Not run

- **Base Sepolia deployment:** no funded Base Sepolia key exists in this
  workspace, so no Safe has been deployed to a public testnet and no transaction
  hashes from one are recorded here. The Anvil fork run is the proof available.
