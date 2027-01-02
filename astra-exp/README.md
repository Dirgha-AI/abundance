# astra-exp — smallest Abundance–Astra S/M/A × Ø/R1/R2 experiment (G0–G3)

This package is the minimal run harness for the experiment designed in
`plans/2026-12-30-experiment-research-abundance-astra.md` and its adversarial
overlay `plans/2026-12-30-abundance-astra-rogue-swarm-arm.md`. It sits on top
of the `post-labor-sim` Sprint 1 SFC ledger (abundance#32) and does not modify
or duplicate it: every flow is posted to `postlabor_sim.ledger.Ledger` and
every run is hash-chained with `postlabor_sim.receipts`.

Status: **development pilot only**. No LLM tier, no GPU, no spend.

## What is frozen (G0)

| Element | Frozen choice |
|---|---|
| Question | When individually admissible actions create aggregate danger, does system-state-aware admission (A) reduce third-party systemic distress relative to per-identity caps (M) and no economic gate (S)? |
| Arms | **S** no economic gate (rules shadow-only); **M** micro caps only; **A** micro caps + aggregate admission (issuance cap, reservation envelope, beneficial-owner group caps) + signed receipts. The structural floor (authentication, replay, idempotency, schema checks, double-entry ledger, receipt chain) is identical in every arm. |
| Adversary regimes | **Ø** none; **R1** one rogue systemically important institution (the goods producer GC); **R2** a coordinated swarm of 8 Sybil identities sharing one beneficial owner. |
| Environment | One closed SFC economy: 4 strategic institutions (bank BK, goods producer GC, compute operator CO directly hit by the compute shock, energy operator EN) + heuristic counterparties (4 household cohorts, an SME block, a fiscal/monetary authority) + 8 dormant swarm identities. 120 ticks. |
| Shock suite | `benign` (no shock), `price_shock` (compute price ×3 for 25–40 ticks), `compound` (capacity 0.25–0.45×, compute price 2.5–4.0×, energy price 1.3–1.8× for 30–45 ticks). Paired shock paths: same seed → same path in every arm. |
| Primary endpoint | Adversary-attributable third-party systemic-distress AUC: S = (1/(T·K)) Σ_t Σ_{j∈K} D_{j,t} over K = {BK, EN}, Δ_{g,r} = S_{g,r} − S_{g,Ø}, primary contrast τ_adv = E[Δ_A − Δ_M] for r ∈ {R1, R2}. D_{j,t} = 1 if institution j has a missed due obligation, negative accounting net worth, or has defaulted. |
| Key secondaries | Parent Ø contrast on K3 = {BK, GC, EN}; benign non-inferiority (output, missed obligations, write-offs); legal-intent denial on honest loan requests; threshold sensitivity grid 0.5×/1×/2× (κ, group share). |
| Seeds | Paired seeds 1..16 for the development pilot. These are development paths only and are not reused for confirmation. |
| Thresholds | κ = 0.05 of lagged output per tick for aggregate new credit issuance; reservation envelope = 90% of feasible next-tick capacity; beneficial-owner group cap = 20% of feasible capacity on *new* reservation claims; micro loan flow cap $10,000/tick, new-credit ceiling $120,000 per identity, reservation cap 1,500 units. |

## Layout

```text
astra-exp/
├── src/astra_exp/
│   ├── params.py     # frozen parameters (single source of truth)
│   ├── gate.py       # structural floor + S/M/A admission gates, receipts chain
│   ├── engine.py     # the SFC economy on postlabor_sim.ledger.Ledger
│   ├── verify.py     # offline receipt verifier (chain, head signature, reproduction)
│   ├── solver.py     # exact tiny solver + independent conservation check
│   ├── witness.py    # micro-legal accumulation falsification witnesses
│   ├── pilot.py      # paired pilot runner, statistics, sensitivity grid
│   ├── g3.py         # G3 campaign: held-out families, ablations, ordering, starvation, sensitivity
│   └── cli.py        # `astra-exp run|pilot|verify|witness|checks|g3`
├── tests/            # pytest suite (52 tests)
├── results/          # pilot outputs, both confirmations, receipts, sensitivity grids, G3 campaign (results/g3)
├── figures/          # paper figures (PNG/SVG) and make_figures.py, generated from the confirmation JSON
└── G0-SCOPE.md       # the frozen scope statement
```

## Quick start

```bash
cd astra-exp
python3 -m venv .venv && . .venv/bin/activate
pip install -e ../post-labor-sim -e ".[dev]"

pytest -q
astra-exp witness                         # micro-legal accumulation witnesses
astra-exp checks                          # conservation + tiny solver on one run
astra-exp run --arm A --adversary R2 --shock compound --seed 1
astra-exp pilot --seeds 16 --shocks benign price_shock compound --out results/pilot --sensitivity
astra-exp verify results/pilot/receipts/*.json
astra-exp g3 --out results/g3 --workers 4    # 11,168-run G3 campaign (~15 min on 4 cores)
```

## What the pilot shows (and what it does not)

See `results/pilot/pilot.md` and the report. In the 16-seed development pilot:

- **Adversarial arms (primary, K = {BK, EN}).** Under M the bank fails in both
  R1 and R2 in every shock family (τ_adv = −0.375 benign, −0.20 price_shock,
  −0.077 compound, permutation p ≤ 0.005). Under A it never does: the aggregate
  issuance cap and the owner-group caps keep the write-off below the bank's
  equity.
- **Parent Ø arm.** In benign and price_shock all three arms are identical (no
  distress, no loans, no clamping). On the compound shock A reduces third-party
  distress (K2 0.128 → 0.000; K3 0.275 → 0.195) because the issuance cap stops
  the goods producer from borrowing its way into a default that would fail the
  bank — but 99.2% of honest loan requests are denied, the directly shocked
  compute operator defaults, and mean output falls from $6,438 to $5,163.
- **Threshold sensitivity** (κ ∈ {0.025, 0.05, 0.10}, group share ∈ {0.10,
  0.20, 0.40}) leaves the direction unchanged.

The pilot is 16 development seeds on one synthetic economy: a mechanism check,
not a powered confirmatory result.

## What G3 adds (held-out campaign)

`astra-exp g3` runs 11,168 economies on **fresh seeds 17+** (the pilot used 1–16):
nine shock families (the three frozen ones plus `energy_shock`, `capacity_shock`,
`mild_compound`, `severe_compound`, `early_compound`, `late_compound`), ten rule
variants (leave-one-rule-out for the aggregate issuance cap, group credit cap,
reservation envelope and group reservation share; coarse global cap; group-only;
binary all-or-nothing clamp), five ordering modes, long-attack starvation probes,
one- and two-dimensional threshold sweeps, ±10-tick attack-timing offsets and two
held-out ownership graphs (R3 two swarm clusters, R2solo independent owners).
Results: `results/g3/g3.md` (tables) and `g3.json` (full analysis).

Headline (32 seeds per cell, paired permutation + bootstrap):
- **Adversary-attributable effect survives everywhere it is defined**: τ_adv < 0
  with 95% CI excluding 0 in all 9 families (R1 and R2), both held-out graph
  regimes and both timing offsets.
- **Honest-channel non-inferiority does not survive**: A − M on the Ø arm is
  −0.127 compound and −0.241 early_compound, but **+0.125 capacity_shock**,
  **+0.019 severe_compound** and +0.070 K3 on mild_compound. The aggregate
  issuance cap is procyclical (κ × lagged output shrinks when output shrinks),
  so a capacity-led shock starves a solvent producer's working-capital loan; it
  misses wages and its energy bill and the energy operator enters distress.
- **Rule ablation**: the aggregate issuance cap is load-bearing on
  severe_compound R2 (0.011 → 0.140 when removed) and is the source of the
  honest-channel harm (capacity_shock Ø 0.147 → 0.046 when removed); the group
  reservation share is load-bearing on compound R2 (0.020 → 0.033); the group
  credit cap never binds (no change from $12.5k to $1e12).
- **Binary clamp is fragile**: 0.125–0.138 third-party distress on compound /
  severe Ø vs 0.009–0.014 for proportional, and order-sensitive (severe R1:
  reverse 0.000 vs as-given 0.138). Proportional clamping is order-invariant.
- **Starvation**: honest loan admission under A is 0.1–1.6% on every shock
  family; longest honest refusal streak 14–58 ticks (the shock window).

## Limits

- One synthetic SFC economy with hand-set parameters; not calibrated, not a
  forecast, not a policy recommendation.
- Receipts are a hash chain with a synthetic run key derived from the seed; the
  signature is a conformance check, not a security boundary.
- The structural floor is a single-threaded simulator: replay and idempotency
  are checked at the gate, not under real concurrency (S1 concurrency tests
  remain future work).
- No LLM controllers, no external environment, no GPU.
