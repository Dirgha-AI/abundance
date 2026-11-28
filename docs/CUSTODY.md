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
