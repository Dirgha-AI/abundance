# post-labor-sim — deterministic SFC ledger (Sprint 1, v0.1.0-alpha)

A small, deterministic, stock-flow-consistent (SFC) double-entry ledger and a
five-regime policy scaffold run on a synthetic 12-household population. This is
the Sprint 1 accounting floor for the post-labor simulation work: the piece that
every later experiment is measured against.

This directory is an isolated Python package inside the abundance repository.
It does not import, modify or depend on the Dirgha Pay code.

## What it does

- **Double-entry SFC ledger.** Every flow is a balanced posting over asset and
  liability accounts in four sectors — households (`H`), a goods firm (`F1`), an
  AI/compute firm (`F2`), and a consolidated government/central bank (`GCB`) —
  and three instruments (`money`, `bonds`, `equity`). Amounts are integer
  cents, so a balanced posting is exactly balanced.
- **Invariants enforced by the ledger on every posting and checked after every
  tick:**
  1. a transaction balances (its postings sum to zero);
  2. every instrument balances across sectors within the transaction — no
     unbacked creation: an instrument issued to one sector is the liability of
     another sector in the same transaction;
  3. asset accounts never go negative and liability accounts never go positive
     (the ledger refuses an overdraft);
  4. each instrument's stock sums to zero across sectors (stock consistency);
  5. the balance-sheet sectors sum to zero, and each tick's transaction-flow
     matrix rows sum to zero;
  6. the accounting residual is the worst of transaction, balance, instrument,
     sign, flow and TFM residuals, and is asserted `< 1e-9` after every tick.
     It is reported as `0.0` because the arithmetic is exact integer cents.
- **Five policy regimes** on the same kernel: Status Quo, UBI, UHI, NIT, and a
  Zero-Rake Decentralised Labour Market. Each regime is a fixed tax/transfer
  rule plus a labour-platform rake rate. A linear automation path displaces
  households mechanically by their exposure score.
- **BLAKE3 run receipt per run.** A salted-chain hash over every tick's state,
  metrics and residual in canonical JSON, plus a top-level `receipt_hash`. An
  offline verifier recomputes the chain and re-runs the simulation from the
  manifest to confirm the recorded run reproduces.
- **CLI report** in Markdown and JSON: the five-regime comparison table and the
  accounting residual.
- **Tests**: 53 tests including property-based (Hypothesis) and mutation tests
  that corrupt a balance or receipt by one cent and check the failure is caught.

## What it does not show

- **Not calibrated.** Every parameter (wages, tax rates, transfers, automation
  path) is hand-set. No ACS, O*NET, BEA or other empirical data is loaded. The
  12 households are drawn from a seeded RNG and are not a sample of any real
  population.
- **Not a behavioural model.** Households and firms follow fixed arithmetic
  rules; there are no LLM or strategic agents. The regime comparison is the
  mechanical consequence of those rules, not evidence that any policy produces
  the stated result in a real economy.
- **Not a forecast, causal result or policy recommendation.** The numbers are
  synthetic units. In particular nothing here supports a claim about UBI, UHI,
  NIT or labour-market design.
- **No prices, inflation, capital accumulation, inventories, investment, bank
  credit or migration.** Output is final-demand output (consumption plus
  government purchases), not a full GDP measure. Equity is a fixed claim with
  no revaluation.
- **Not formally verified.** The invariants are enforced in code and tested;
  there is no Lean or other proof of the Python implementation.
- **Receipts are hash-chained content, not verified truth.** The chain proves
  that the recorded bytes are internally consistent and reproduce from the
  recorded manifest under the stated code version. Without an externally
  anchored signed head, a whole-file rewrite is not detectable.

## Quick start

```bash
cd post-labor-sim
python3 -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]"

pytest -q                                        # 53 tests
postlabor-sim run --out results                  # 5 regimes, reports + receipts
postlabor-sim verify results/receipts/*.json     # chain + reproducibility check
```

Options: `--regime <key|all>`, `--seed`, `--ticks`, `--population`, `--out`.

## Invariants in one page

| Layer | Rule | Where |
|---|---|---|
| Transaction | postings sum to zero; each instrument sums to zero | `ledger.Ledger.post` |
| Balance | asset ≥ 0, liability ≤ 0 | `ledger.Ledger.post` |
| Stock | `sum_sector balance(instrument) == 0` | `Ledger.accounting_residual` |
| Flow | TFM row (per tick, per kind) sums to zero | `Ledger.accounting_residual` |
| Budget | government balance = change in its liabilities | tested in `tests/test_engine.py` |

## Policy regimes

| Key | Income tax | Transfer | Compute tax | Rake |
|---|---|---|---|---|
| `status_quo` | 20% above $400 | unemployment benefit $1,200 | 0% | 10% |
| `ubi` | 25% | $700 per household, unconditional | 8% | 10% |
| `uhi` | 30% | $2,000 per household, unconditional | 35% | 10% |
| `nit` | 15% | floor $900, 45% phase-out on labour income | 0% | 10% |
| `zero_rake` | 20% above $400 | unemployment benefit $1,200 | 5% | 0% |

All regimes share the same population, automation path, consumption propensity,
government purchases and bond rules.

## Layout

```text
post-labor-sim/
├── src/postlabor_sim/
│   ├── ledger.py      # double-entry SFC ledger, invariants, residual
│   ├── regimes.py     # the five policy parameter sets
│   ├── population.py  # seeded synthetic households
│   ├── engine.py      # tick loop: flows -> postings -> metrics -> receipt chain
│   ├── receipts.py    # canonical JSON + BLAKE3 chain
│   ├── verify.py      # offline receipt verifier
│   ├── report.py      # Markdown/JSON comparison table
│   └── cli.py         # `postlabor-sim run|verify`
├── tests/             # 53 unit, property and mutation tests
└── results/           # reference run (60 ticks, 12 households, 5 regimes)
```

## Licence

Apache-2.0, same as the repository root.
