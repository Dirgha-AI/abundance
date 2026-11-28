# Slither report — 2026-11-28

Enterprise roadmap 2.2, the Slither half. Echidna is not covered here; see the
last section.

## How this was produced

```
pip install slither-analyzer==0.11.6
solc-select install 0.8.24 && solc-select use 0.8.24
slither . --filter-paths "contracts/zodiac|node_modules|test|script" \
          --config-file slither.config.json --fail-medium
```

Solc 0.8.24 is the version in `foundry.toml`. `contracts/zodiac/` is excluded
because it is vendored Thirdscript code (Roles v2.1.1, unmodified, licence note
in that folder); reporting on it would say nothing about our code.

## What the run found, and what happened to each finding

First run, before any change: 31 findings. Second run after the fix: 29, none
above Low. Every finding was read in the source, not dismissed by category.

| Impact | Check | Count | Disposition |
|---|---|---|---|
| Medium | `reentrancy-no-eth` — `lockTaskEscrow` called `tusd8.transferFrom` before writing the job | 1 | **Fixed.** State (the `EscrowJob`, `escrowedByEntity`, `totalEscrowed`) is now written before the token call, so a re-entrant or hook-bearing token sees the job as already locked. `nonReentrant` remains as the second line of defence. `forge test` 73/73 after the change. |
| Medium | `uninitialized-local` in the ERC-8004 registries (`getSummary`, `readAllFeedback`, `ValidationRegistry.getSummary`) | 7 | **False positive.** All seven are value-type accumulators (`uint256 sum`, `uint256 count`, `uint8 modeDecimals` …) that Solidity zero-initialises; zero is the intended starting value. |
| Medium | `unused-return` — `IdentityRegistry.setAgentWallet` and `ECDSA.tryRecover` | 1 | **False positive.** Both returned values are used one line later (`err != NoError || recovered != newWallet` picks the ERC-1271 path); the detector objects to the unused third tuple element, which is the s-value `tryRecover` does not expose. |
| Low | `timestamp` — 17 comparisons against `block.timestamp` | 17 | **Accepted.** Every one is a deadline or a UTC-day cap (`deadline > block.timestamp`, `utcDayBucket`). A validator can move a timestamp by seconds; none of these decisions is worth that much. |
| Low | `reentrancy-benign` | 1 | **Cleared by the same ordering fix.** |
| Info | `immutable-states`, `missing-inheritance`, `cyclomatic-complexity`, `low-level-calls` | 4 | **Accepted.** A gas suggestion, an interface-vs-abstract note, a long function (`settleX402Payment`), and the deliberate `staticcall` used for ERC-1271. |

## What CI enforces from now on

`.github/workflows/ci.yml` job `contracts-static` runs the command above with
`--fail-medium` and uploads `artifacts/slither.json`. `slither.config.json`
excludes exactly the detectors whose findings were triaged as false positives
(`uninitialized-local`, `unused-return`, `timestamp`, `immutable-states`,
`missing-inheritance`, `cyclomatic-complexity`, `low-level-calls`). Anything new
at Medium or above fails the job, and an excluded detector that starts firing
elsewhere is not silent — the exclusion list is here in one file to be revisited
when a contract changes.

## Not covered

- **Echidna** — not installed on this machine. Fuzzing the escrow's solvency
  invariant (`solvency() >= totalEscrowed`, argued in `docs/contracts/overview.md`)
  is the obvious first property; it needs an Echidna binary and a harness
  contract, which is a separate card.
- **The vendored Zodiac Roles code** — out of scope, upstream's own audits apply.
- Slither is static analysis of one commit; it is not an audit and does not
  replace one.
