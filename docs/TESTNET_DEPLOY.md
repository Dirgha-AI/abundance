# Testnet Deployment

How to deploy `AbundanceTreasuryEscrow` and `ERC8004ReputationRegistry` to a local anvil chain and to the QDay Aevum testnet.

**This document does not deploy anything to a public network.** Every command below is run by a person. The only deployment this repository has ever executed is the local anvil dry run reproduced in [the dry run section](#the-local-dry-run-actual-output) — no contract is live on QDay Aevum, and there is no recorded testnet address anywhere in this repository yet.

A real testnet deploy needs a **funded `DEPLOYER_PRIVATE_KEY`** holding test QDAY for gas. The faucet is at `https://faucet.qday.info/en`.

## Prerequisites

| Requirement | Notes |
|---|---|
| Foundry | Built and tested with `forge 1.10.0`. On this workstation it is at `D:\programs\foundry\forge.exe`, not on `PATH`. |
| Solidity 0.8.24 | `foundry.toml` pins `solc_version = "0.8.24"`; forge downloads it on first build. |
| forge-std | `lib/` is gitignored. `foundry.lock` pins forge-std `v1.17.0` (`f3dae6e`). If `lib/forge-std` is empty, run `forge install foundry-rs/forge-std --no-commit` or clone that revision into `lib/forge-std`. |
| tUSD8 on the target chain | QDay Aevum testnet: `0x456569838f1d43009A91ebA4263147Afd7233483`, 6 decimals. This is the only address the deploy script defaults, and only on chain id 44005. |
| A signer with test QDAY | Gas only. The contract takes no ETH and moves no funds at deploy time. |

Baseline the script assumes (all verified on this branch):

```bash
forge test                                      # 9/9 escrow tests + 5 deploy-script tests
forge script script/Deploy.s.sol --help         # compiles
```

## Environment variables

`script/Deploy.s.sol` reads these. Only the first is required outside chain 44005.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DEPLOYER_PRIVATE_KEY` | no | — | Key the script signs with. Omit it when you pass `--private-key`, `--keystore`, or `--ledger` to forge instead. |
| `QDAY_AEVUM_RPC_URL` | no | `https://rpc-test.qday.info` | RPC endpoint. The script does not read it; forge does, through `--rpc-url`. |
| `TUSD8_ADDRESS` | outside chain 44005 | the Aevum testnet tUSD8 above | Token the escrow settles in. |
| `PROTOCOL_FEE_RECIPIENT` | no | the deployer address | Receives the 20% protocol share. |
| `TREASURY_FEE_RECIPIENT` | no | the deployer address | Receives the 10% treasury share. |
| `DEPLOY_REPUTATION_REGISTRY` | no | `true` | Set `false` to deploy the escrow only. |
| `DEPLOY_ALLOW_ANY_CHAIN` | no | `false` | The script refuses any chain other than 44005 (Aevum testnet) and 31337 (anvil) unless this is `true`. |
| `ABUNDANCE_ESCROW_ADDRESS` | — | — | **Output**, not input: the address the script prints for you to record. |
| `ERC8004_REGISTRY_ADDRESS` | — | — | **Output**, not input: same. |

Put secrets in `.env.local` (gitignored through the `.env.*` rule) or your shell. Never commit a key.

## Deterministic deployment (same address on every chain)

`run()` uses `CREATE` from the deployer's nonce, so its address depends on the
deployer's transaction count and on nothing else. `runDeterministic()` uses the
canonical Arachnid proxy (`0x4e59b44847b379578588920cA78FbF26c0B4956C`) instead:
the address is fixed by the salt, the proxy and the init code, and is printed
before any transaction is sent.

```bash
forge script script/Deploy.s.sol --sig "runDeterministic()" \
  --rpc-url "$QDAY_AEVUM_RPC_URL" --broadcast
```

Salt: `keccak256("<ContractName>@0.1.0")` — name and `DeterministicDeployer.CONTRACT_VERSION`,
not an operator-supplied value, so two runs cannot disagree about the address.
The predicted addresses on this branch (computed by `planDeterministic`, not
observed on a live chain):

| Contract | Constructor arguments | Predicted address |
|---|---|---|
| `ERC8004ReputationRegistry` | none | `0xb74Ff1f89D9161f4A69fe0D327dF79677B28c049` |
| `AbundanceTreasuryEscrow` | tUSD8 `0x4565…3483`, fee recipients `0xf39F…2266` (the Aevum testnet config) | `0x63C5398aCE33BCd0441AC77D29D9B417566c55Ab` |
| `AbundanceTreasuryEscrow` | Base USDC `0x8335…2913`, same recipients | `0x0F9Dd1Fb61C34a81ca409D34620Bf119D0D59c09` |

The registry's address is the same on every chain because it has no constructor
arguments. The escrow's is not: the token and recipients are part of the init
code, so a chain that settles in a different asset gets a different address. One
address across chains requires the same token address on both.

Behaviour that matters on a real chain:

- **No proxy, no deploy.** The script checks `PROXY.code.length` before broadcast
  and reverts with `ProxyMissing(0x4e59…956C)`. The proxy is not confirmed on QDay
  Aevum (chain id 44005); deploy it there first, or use `run()` — do not assume.
- **Re-running is a no-op.** Code already at the predicted address is left alone
  and printed; the script does not try to overwrite it.
- **It is still verified.** The same `_verify` read-back runs afterwards: token
  and recipients match the configuration, the registry's `nextTokenId` reads.
- **The existing Aevum escrow is not at the predicted address.**
  `0xbE681B9d70bf6E1cD6623D869714A49845DA3fFa` came from `CREATE` in an earlier
  dry run. A deterministic deploy would land at `0x63C5…55Ab` alongside it, so
  pick one path per chain and record it in `CHAINS[<chain>].escrow`; do not point
  the engine at both.

The tests (`test/DeterministicDeploy.t.sol`) run against the proxy Forge puts in
its default test state: the prediction is compared with a real `CREATE2` result,
and the same config is planned under chain id 8453 and 44005 to prove the address
does not depend on the chain.

## The local dry run (actual output)

This is a real run performed on this branch, on 2026-11-26, against a fresh anvil with chain id 31337. It is the proof that the script deploys and that the deployed instance behaves.

```bash
anvil --port 8555 --chain-id 31337 &
cast block-number --rpc-url http://127.0.0.1:8555      # 0
cast chain-id     --rpc-url http://127.0.0.1:8555      # 31337

# Anvil dev key #0. Public, unfunded on any real network, never use it for value.
DEPLOYER_PRIVATE_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 \
TUSD8_ADDRESS=0x456569838f1d43009A91ebA4263147Afd7233483 \
QDAY_AEVUM_RPC_URL=http://127.0.0.1:8555 \
forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8555 --broadcast
```

`PROTOCOL_FEE_RECIPIENT` and `TREASURY_FEE_RECIPIENT` were deliberately left unset, which exercises the `vm.envOr` fallback to the deployer:

```
== Logs ==
  chain id: 31337
  deployer: 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
  tUSD8: 0x456569838f1d43009A91ebA4263147Afd7233483
  protocol fee recipient: 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
  treasury fee recipient: 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
  deploy reputation registry: true
  === deployment recap ===
  chain id: 31337
  deployer: 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
  AbundanceTreasuryEscrow: 0x5FbDB2315678afecb367f032d93F642f64180aa3
  ERC8004ReputationRegistry: 0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512
  --- copy into .env.local ---
  ABUNDANCE_ESCROW_ADDRESS=0x5FbDB2315678afecb367f032d93F642f64180aa3
  ERC8004_REGISTRY_ADDRESS=0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512

ONCHAIN EXECUTION COMPLETE & SUCCESSFUL.

Deployed contracts (chain 31337):
  AbundanceTreasuryEscrow    0x5FbDB2315678afecb367f032d93F642f64180aa3
  ERC8004ReputationRegistry  0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512
```

### Post-deploy checks against that instance

Constructor arguments read back from chain state:

```console
$ cast call 0x5FbDB2315678afecb367f032d93F642f64180aa3 "tusd8()(address)" --rpc-url http://127.0.0.1:8555
0x456569838f1d43009A91ebA4263147Afd7233483
$ cast call 0x5FbDB2315678afecb367f032d93F642f64180aa3 "protocolFeeRecipient()(address)" --rpc-url http://127.0.0.1:8555
0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
$ cast call 0x5FbDB2315678afecb367f032d93F642f64180aa3 "treasuryFeeRecipient()(address)" --rpc-url http://127.0.0.1:8555
0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
```

Dual control, on the live deployment: an entity was incorporated with sponsor `0xf39F…2266` (anvil key #0) and manager `0x7099…79C8` (key #1), then the sponsor alone tried to raise the kill switch. Both transactions succeeded, and the switch stayed off until the manager approved:

```console
$ cast send <escrow> "setKillSwitch(bytes32,bool)" <entityId> true --private-key <key#0>   # status 1
$ cast call <escrow> "entities(bytes32)(address,address,address,uint256,uint256,uint256,uint256,bool,bool)" <entityId>
0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
0x70997970C51812dc3A010C7d01b50e0d17dc79C8
0x000000000000000000000000000000000000D00d
1000000000 [1e9]
3000000000 [3e9]
0
20783 [2.078e4]
false          <- killSwitchActive, after one approval only
true
$ cast send <escrow> "setKillSwitch(bytes32,bool)" <entityId> true --private-key <key#1>   # status 1
$ cast call <escrow> "entities(bytes32)(address,address,address,uint256,uint256,uint256,uint256,bool,bool)" <entityId>
...
true           <- killSwitchActive, after the second, independent approval
true
```

One party alone cannot toggle the kill switch on a freshly deployed contract. `test/DeployScript.t.sol` asserts the same thing in CI against the script's own output.

### Warning: the reputation registry has no access control

`ERC8004ReputationRegistry.updateReputation` is guarded by an empty `onlySponsorOrManager` modifier, so **any address can rewrite any agent's score**. Proven on the same anvil instance: an unrelated key moved a registered agent's score from 10 to 99 in one transaction.

```console
$ cast send <registry> "registerAgent(bytes32,uint256)" <agentId> 10 --private-key <key#0>   # status 1
$ cast send <registry> "updateReputation(bytes32,uint256)" <agentId> 99 --private-key <key#1>   # status 1
$ cast call <registry> "reputationOf(bytes32)(uint256,uint256)" <agentId>
99
```

The escrow reads no reputation today, so this does not weaken the escrow. But do not present the registry output as a trust signal on a public network until that modifier is implemented. That fix is outside this document's scope.

## Deploying to QDay Aevum testnet

Same script, real RPC, a real funded key:

```bash
export QDAY_AEVUM_RPC_URL=https://rpc-test.qday.info
export DEPLOYER_PRIVATE_KEY=...            # funded with test QDAY; prefer --ledger / --keystore
export TUSD8_ADDRESS=0x456569838f1d43009A91ebA4263147Afd7233483   # the chain-44005 default, set explicitly
export PROTOCOL_FEE_RECIPIENT=0x...        # defaults to the deployer if unset
export TREASURY_FEE_RECIPIENT=0x...

cast chain-id --rpc-url "$QDAY_AEVUM_RPC_URL"        # must print 44005
cast balance --ether "$(cast wallet address --private-key "$DEPLOYER_PRIVATE_KEY")" --rpc-url "$QDAY_AEVUM_RPC_URL"

forge script script/Deploy.s.sol --rpc-url "$QDAY_AEVUM_RPC_URL" --broadcast
```

The script refuses to run on any other chain id unless `DEPLOY_ALLOW_ANY_CHAIN=true`, so a mistyped RPC URL fails instead of deploying somewhere unexpected.

Costs on the local dry run: `Estimated total gas used for script: 2853193`, about 0.0057 ETH-equivalent at the anvil base fee of 1 gwei. Fund generously; QDay gas is cheap, and a failed deploy still costs its gas.

Optional source verification (untested here — the explorer at `https://explorer-test.qday.info` is live and has a contract-verification page, but this branch has not run a verification against it):

```bash
forge verify-contract <address> contracts/AbundanceTreasuryEscrow.sol:AbundanceTreasuryEscrow \
  --chain 44005 --verifier blockscout --verifier-url https://explorer-test.qday.info/api
```

## Verifying a deployment

Any time after the fact:

```bash
E=0x...   # escrow address from the recap
cast code $E --rpc-url "$QDAY_AEVUM_RPC_URL"                              # must not be 0x
cast call $E "tusd8()(address)"               --rpc-url "$QDAY_AEVUM_RPC_URL"   # must be the token you passed
cast call $E "protocolFeeRecipient()(address)" --rpc-url "$QDAY_AEVUM_RPC_URL"
cast call $E "treasuryFeeRecipient()(address)" --rpc-url "$QDAY_AEVUM_RPC_URL"
cast call $E "WORKER_BPS()(uint256)"          --rpc-url "$QDAY_AEVUM_RPC_URL"   # 7000
```

The script performs the same reads itself after broadcasting and reverts with `POST_DEPLOY_*_MISMATCH` if any constructor argument landed wrong, so a successful recap is already a verified wiring.

Explorer: `https://explorer-test.qday.info/address/<address>`. The explorer was reachable when this document was written and shows the tUSD8 contract at the address above; the per-address URL layout is the standard Blockscout one and was not opened for a deployed contract, since nothing is deployed yet.

## Recording addresses

1. Copy the `--- copy into .env.local ---` block from the script output.
2. Paste into `.env.local` (gitignored). Never into `.env.example`, never into a commit.
3. Record the chain id, block number, and transaction hashes from `broadcast/Deploy.s.sol/44005/run-latest.json`. That directory is build output; decide deliberately whether your team wants the deploy receipt committed (it is not gitignored today) — it contains no secrets, only addresses and calldata.
4. Re-running the script deploys a **new** instance. There is no idempotency and no deterministic (CREATE2) address, so check the existing `.env.local` before running it again.

## Handing addresses to the daemon

Today the daemon reads `QDAY_AEVUM_RPC_URL` for RPC access (`src/payments/onchain-verifier.ts`, `src/account-abstraction/smart-account.ts`) and the tUSD8 address from `AEVUM_NETWORK` in `src/bank/types.ts`. **It does not read `ABUNDANCE_ESCROW_ADDRESS` or `ERC8004_REGISTRY_ADDRESS` yet** — no code in `src/` consumes them. Recording them in `.env.local` is a handoff for the integration work, not a switch that changes daemon behavior.

Handoff checklist:

- [ ] Escrow and registry addresses recorded in `.env.local` and in the team's address book.
- [ ] `TUSD8_ADDRESS` matches the token the daemon believes in (`AEVUM_NETWORK.tusd8Contract`).
- [ ] Fee recipients are the intended multisig/treasury addresses, not a hot deployer key.
- [ ] The registry caveat above is understood by whoever wires reputation checks.
- [ ] Daemon integration work adds the env reads before anything points at these contracts.

## Contract-specific notes

- The escrow constructor requires three non-zero addresses (`ZERO_TOKEN`, `ZERO_PROTOCOL`, `ZERO_TREASURY`), so placeholders must be real addresses.
- `incorporateEntity` is permissionless: the caller becomes the sponsor. On a public chain, an entity id is first-come-first-served, so claim production ids deliberately.
- Fee recipients are `immutable`. Changing them means deploying a new escrow.
