# astra-exp — smallest Abundance–Astra S/M/A × Ø/R1/R2 experiment (G0–G2)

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
│   └── cli.py        # `astra-exp run|pilot|verify|witness|checks`
├── tests/            # pytest suite (44 tests)
├── results/          # pilot outputs, both confirmations, receipts, sensitivity grids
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

## Limits

- One synthetic SFC economy with hand-set parameters; not calibrated, not a
  forecast, not a policy recommendation.
- Receipts are a hash chain with a synthetic run key derived from the seed; the
  signature is a conformance check, not a security boundary.
- The structural floor is a single-threaded simulator: replay and idempotency
  are checked at the gate, not under real concurrency (S1 concurrency tests
  remain future work).
- No LLM controllers, no external environment, no GPU.
