## Recorded deployment — QDay Aevum testnet, 2026-11-27

This is the first real deployment of the escrow to a public network. It happened
with zero funding: the deployer address was funded from the QDay faucet, and the
whole deployment cost **0.000000000046 tQDAY** (3,071,296 gas at a base fee of
about 7 wei).

| Contract | Address | Transaction |
|---|---|---|
| `AbundanceTreasuryEscrow` | [`0xbE681B9d70bf6E1cD6623D869714A49845DA3fFa`](https://explorer-test.qday.info/address/0xbE681B9d70bf6E1cD6623D869714A49845DA3fFa) | `0xd48db5d3ac5a132807fdc6881102060605ca7102d39beb891769f92cb7f35722` |
| `ERC8004ReputationRegistry` | [`0xa47f827E4177935C63213361fd91DF3f379a30AC`](https://explorer-test.qday.info/address/0xa47f827E4177935C63213361fd91DF3f379a30AC) | `0x17f11d4baae9e48f2c7bf6078a3b2d02236b57a1000ab5552f684e64d8e58c00` |

Source: `script/Deploy.s.sol` at commit `e9218b0`, deployer
`0x6bE85d122e5A1271D7E06473fad9c41384e4EC39`.

On-chain state read back after deployment:

- `escrow.tusd8()` = `0x456569838f1d43009A91ebA4263147Afd7233483` (the official Aevum tUSD8)
- `escrow.protocolFeeRecipient()` = `0x6bE85d122e5A1271D7E06473fad9c41384e4EC39`
- `escrow.treasuryFeeRecipient()` = `0x6bE85d122e5A1271D7E06473fad9c41384e4EC39`
- `registry.admin()` = `0x6bE85d122e5A1271D7E06473fad9c41384e4EC39`

Both addresses are recorded in `src/config/chains.ts` under `qday-aevum`, so the
engine can resolve the same treasury by chain.

**Caveats an operator must act on before any real value touches this:**

- Both fee recipients are the deployer key, and they are `immutable`. A treasury
  that pays fees to a hot key is not a treasury. Deploy again with real
  multisig addresses — or move the key into custody — before anything of value
  flows through it.
- The contract has had no third-party audit and no formal verification.
- The registry's write authorization is fixed and tested, but the registry is not
  a trust source on a public chain until that fix is reviewed by someone other
  than its author.
