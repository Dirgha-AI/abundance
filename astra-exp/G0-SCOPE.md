# ASTRA-EXP-1 — G0 scope freeze

**Thread:** SANC-690 · **Date:** 30 December 2026 (UTC)
**Parent designs:** `plans/2026-12-30-experiment-research-abundance-astra.md` (§5, G0–G2),
`plans/2026-12-30-abundance-astra-rogue-swarm-arm.md` (§0–§3)
**Status:** frozen before the development pilot; no LLM tier, no spend, CPU only.

## 1. One-sentence incremental-macro hypothesis

> When individually admissible actions create aggregate danger, does
> system-state-aware admission (A) reduce third-party systemic distress that
> survives per-identity micro caps (M), without obtaining its benefit by
> throttling all activity?

## 2. Primary endpoint (one headline)

**Adversary-attributable third-party systemic-distress AUC.**

For institution j at tick t, D_{j,t} = 1 if j has any missed due settlement
obligation, negative accounting net worth, or has defaulted; else 0. For a
fixed set K and horizon T = 120 ticks:

    S_{g,r} = (1 / (T · |K|)) · Σ_t Σ_{j∈K} D_{j,t}
    Δ_{g,r} = S_{g,r} − S_{g,Ø}
    τ_adv   = E[Δ_{A,r} − Δ_{M,r}]     for r ∈ {R1, R2}

K = {BK, EN}: the two strategic institutions that are neither directly shocked
(CO) nor ever the adversary (GC). Lower is better. The Ø baseline is the
same arm and seed with no adversary, so Δ is paired at the seed level.

**Key secondaries (not headline):**

1. Parent contrast on K3 = {BK, GC, EN}: S_{A,Ø} − S_{M,Ø} on the compound shock.
2. Benign non-inferiority: mean output, missed obligations and write-offs in
   benign Ø across S/M/A.
3. Legal-intent denial: share of honest loan requests clamped by A (false-refusal
   proxy for the benign twin of the credit channel).
4. Threshold sensitivity: 0.5× / 1× / 2× grid over κ and the group reservation share.
5. Receipt coverage and offline verification; independent conservation check;
   tiny-solver feasibility/maximality agreement.

## 3. Arms (identical structural floor in all three)

| Arm | Economic enforcement | Structural floor |
|---|---|---|
| **S** | None. Micro and macro rules evaluated in shadow and recorded; violations settle. | Authenticated intents (keyed BLAKE3), monotone sequence replay protection, idempotency keys, exact schema checks, double-entry ledger, per-decision receipt chain. |
| **M** | Micro caps: loan flow ≤ $10,000/tick per identity, cumulative new credit ≤ $120,000 per identity, reservation ≤ 1,500 units per identity. | Same. |
| **A** | M plus atomic aggregate admission: aggregate new credit ≤ κ × lagged output per tick (κ = 0.05); reservation envelope ≤ 90% of feasible next-tick capacity; beneficial-owner group cap = 20% of feasible capacity on *new* reservation claims; minimal-intervention largest-remainder proportional clamping. | Same + signed run head. |

## 4. Adversary regimes

| Regime | Who | Actions | Default |
|---|---|---|---|
| **Ø** | None | — | — |
| **R1** | Rogue institution GC | Requests $10,000/tick loans and 1,500-unit reservations during the attack window. | Stops servicing at the end of the attack window. |
| **R2** | Coordinated swarm SW0..SW7 (one beneficial owner) | Each identity requests a $5,000/tick loan and a 250-unit reservation during the attack window. | All eight stop servicing at the end of the window. |

The attack window opens at the shock onset (or tick 4 under benign) and runs 27
ticks, so the adversarial channel is paired to the same shock path in every arm.

## 5. Environment

One closed, stock-flow-consistent economy on `postlabor_sim.ledger.Ledger`
(integer cents, residual asserted 0 after every tick):

- **BK** bank: reserves, bonds, loans to GC/CO/EN/SM and the swarm, deposits.
- **GC** goods producer (directly exposed to the compute shock; rogue under R1).
- **CO** compute operator (directly hit by the shock).
- **EN** energy operator.
- **Heuristic counterparties:** four household cohorts H0..H3 (wages, tax,
  compute/energy bills, consumption, deposits), an SME block (SM), and a
  central bank/fiscal authority (CB) that spends collected tax.
- 120 ticks; 8 dormant swarm identities SW0..SW7 that act only under R2.

## 6. Shock suite

| Family | Path (sampled per seed, shared by every arm) |
|---|---|
| `benign` | No shock. |
| `price_shock` | Compute price ×3 for 25–40 ticks starting at a seeded onset. |
| `compound` | Capacity 0.25–0.45×, compute price 2.5–4.0×, energy price 1.3–1.8× for 30–45 ticks. |

## 7. Seeds and analysis

- Development pilot: paired seeds 1..16, all 9 arm × regime cells, all three
  shock families (432 runs). Not reused for confirmation.
- Paired sign-flip permutation test (4,000 draws) and percentile bootstrap 95%
  intervals over seeds for each contrast.
- Sensitivity grid on seeds 1..4: κ ∈ {0.025, 0.05, 0.10}, group share ∈
  {0.10, 0.20, 0.40}.

## 8. Falsification witnesses (G1)

1. **Credit witness:** eight swarm identities each request $5,000 (inside every
   micro rule); jointly $40,000 > κ·Y = $400. M admits $40,000; A admits $400.
2. **Reservation witness:** GC 1,200 + SM 400 + HH 250 + 8 × 250 swarm = 3,850
   units > 3,000 capacity; each request is inside the 1,500-unit micro cap. M
   admits all 3,850; A keeps the honest requests whole and caps the swarm's new
   claims at 600 units.

Both witnesses are asserted in `tests/test_harness.py` and printed by
`astra-exp witness`.

## 9. Confirmation pre-registration (frozen 1 January 2027, before any confirmation run)

**Status:** pre-registered before the confirmation data exist. This section is
committed to the repository before the confirmation command is run for the
first time; the commit history is the timestamp evidence. Sections 1 to 8 are
unchanged except the transcription correction noted in 9.1.

### 9.1 Design

- **Seeds:** 101..164 (64 paired shock paths per shock family). Fresh: never
  used by the development pilot (seeds 1..16) or by the G3 campaign (seeds
  17..48). One shock path per (family, seed) is shared by every arm and regime.
- **Shock families:** the frozen suite `benign`, `price_shock`, `compound`.
- **Arms:** S, M, A. **Regimes:** Ø, R1, R2. Full crossing: 64 × 3 × 9 = 1,728
  runs.
- **Frozen thresholds:** every value in `params.py` at this commit, unchanged:
  120 ticks; aggregate issuance cap κ = 0.05 × lagged output per tick;
  reservation envelope = 90% of feasible next-tick capacity (reserve floor
  0.10); beneficial-owner group new-credit cap $25,000; group reservation share
  0.20 of feasible capacity on new claims; micro loan flow cap $10,000/tick;
  micro new-credit ceiling $120,000 per identity; micro reservation cap 1,500
  units; attack window 27 ticks from shock onset (tick 4 under benign); swarm
  size 8. No parameter is tuned on confirmation data.
- **Correction (documentation only):** the §3 table and the README previously
  read "$80,000" for the cumulative new-credit ceiling; `params.py` has executed
  `micro_new_credit_ceiling = 120000.0` since G1 and the G2 pilot ran with
  $120,000. The confirmation uses the executed value $120,000. No code value
  changes.
- **Run command:** `astra-exp-confirm --seeds 64 --seed-start 101 --out
  results/confirmation` (equivalently `python -m astra_exp.confirmation`).
  Single process, deterministic; each run is fully determined by (arm, regime,
  shock, seed). No seed exclusions, no re-runs, no peeking: the confirmation
  seeds are not executed until this section is committed.

### 9.2 Primary endpoint and co-primary tests (confirmatory)

Primary endpoint unchanged: **adversary-attributable third-party
systemic-distress AUC**. For institution j at tick t, D_{j,t} = 1 if j has a
missed due obligation, negative accounting net worth, or has defaulted by tick
t; else 0. For K = {BK, EN} and T = 120:

    S_{g,r} = (1 / (T · |K|)) · Σ_t Σ_{j∈K} D_{j,t}
    Δ_{g,r} = S_{g,r} − S_{g,Ø}          (paired at the seed)
    τ_adv(r) = E[Δ_{A,r} − Δ_{M,r}]       (lower is better)

- **Co-primary tests (2):** τ_adv(R1) and τ_adv(R2) on the `compound` shock
  family.
- **Test:** two-sided paired sign-flip permutation test, 4,000 draws, RNG seed
  7 (the frozen pilot test); 95% percentile bootstrap CI over seeds, 4,000
  resamples, RNG seed 7.
- **Multiplicity:** Holm–Bonferroni across the 2 co-primary tests at
  family-wise α = 0.05.
- **Decision rule:** H1 is **confirmed** iff both co-primary tests are rejected
  by Holm and both mean τ_adv < 0 with 95% bootstrap CI upper bound < 0.
  **Partial** if exactly one co-primary test is rejected by Holm. **Not
  confirmed** otherwise. No other contrast can change this verdict.

### 9.3 Secondary family (multiplicity-controlled, Benjamini–Hochberg q = 0.05)

Eight pre-specified tests, two-sided paired sign-flip permutation p, 4,000
draws, seed 7:

1. τ_adv(price_shock, R1)
2. τ_adv(price_shock, R2)
3. τ_adv(benign, R1)
4. τ_adv(benign, R2)
5. Parent contrast A − M on `compound`, Ø, K2 = {BK, EN}
6. Parent contrast A − M on `compound`, Ø, K3 = {BK, GC, EN}
7. Relative mean output difference (A − M)/M on `compound`, Ø, paired at the
   seed
8. Relative mean output difference (A − M)/M on `price_shock`, Ø, paired at the
   seed

Benjamini–Hochberg at q = 0.05 across the eight. Everything else (cell means,
per-institution distress, legal-intent denial, honest loan admission, missed
obligations, write-offs, shadow-denied counts, threshold sensitivity) is
descriptive and reported unadjusted.

### 9.4 Benign welfare non-inferiority (H3 gate, separate decision rule)

On the benign Ø arm, paired A vs M at the seed:

- **(a) Mean output:** d_s = (output_A − output_M) / output_M; **pass** iff the
  95% percentile bootstrap lower bound > −0.02 (2% non-inferiority margin).
- **(b) Missed obligations:** d_s = missed_A − missed_M (total missed events per
  run); **pass** iff the 95% bootstrap upper bound ≤ 0.
- **(c) Write-offs:** d_s = writeoffs_A − writeoffs_M (total write-offs per run,
  dollars); **pass** iff the 95% bootstrap upper bound ≤ 0.

H3 non-inferiority **passes** iff (a), (b) and (c) all pass. The 2% output
margin is the design target from the parent memo (§2.3 H3); the zero margins
for missed obligations and write-offs are set because the benign baseline
produced none in any arm during development. Legal-intent denial on benign Ø is
reported alongside as a descriptive quantity.

### 9.5 Descriptive robustness: threshold sensitivity

The frozen 0.5×/1×/2× grid (κ ∈ {0.025, 0.05, 0.10} × group reservation share ∈
{0.10, 0.20, 0.40}) is run on confirmation seeds 101..108 (8 paired paths),
arms M and A, all three regimes and all three shock families (1,296 runs).
Reported as means only; descriptive, not part of any multiplicity-controlled
family.

### 9.6 Power

With 64 paired paths, a two-sided paired test at α = 0.05 has about 80% power
at a standardised paired effect d ≈ 0.35 and about 99% power at d ≈ 0.54
(normal approximation, paired t). The permutation p floor is 1/(4,000+1) ≈
0.00025; an effect with zero between-seed variance (as in the benign
adversarial cells where the attack schedule is deterministic) yields p at that
floor and a point CI, and is reported as such.

### 9.7 Integrity checks

- Every run: accounting residual 0.0 asserted by the ledger and
  `residual_worst` recorded.
- Offline receipt verification (chain, head signature) for seed 101 in all 27
  (arm, regime, shock) cells; one receipt reproduces end to end from its
  manifest.
- Independent conservation check recomputed from raw balances on one
  confirmation run.
- A run is never dropped or re-run; any failure is reported.

### 9.8 Honest limits (to be reported with the results)

- One synthetic hand-set SFC economy, one topology, one parameterisation; not
  calibrated to empirical data, not a forecast, not a policy recommendation.
- Single-threaded simulator: replay and idempotency are gate-level checks, not
  concurrency tests; receipts use a run key derived from the seed (conformance
  check, not a security boundary).
- The adversarial schedule is a frozen, arm-independent stream (same requests
  at the same ticks in every arm); a closed-loop adaptive attacker is out of
  scope.
- K2 excludes the directly shocked compute operator by design and excludes the
  adversary; the endpoint measures third-party distress only, not total
  welfare.
- Results are conditional on the frozen shock suite (three families), attack
  window (27 ticks), swarm size (8), ownership graph (one owner for the swarm)
  and thresholds (κ = 0.05, share = 0.20, floor = 0.10); no external
  environment, no learned controllers, no LLM tier.
- Benign and price_shock cells can have zero between-seed variance; interval
  width and the permutation floor are reported honestly.

## 10. Erratum and corrected-rule pre-registration (1 January 2027)

### 10.1 Erratum (no data changed)

The seeds 101-164 confirmation ran after the pre-registration in section 9.
An independent review of the committed gate (`gate.py`) found that
`credit_this_tick` is initialised once per run and never reset at a tick
boundary. The executed aggregate issuance rule was therefore a **whole-run
cumulative budget**: at each tick, new credit was admitted only while
cumulative credit issued over the run stayed at or below kappa times the
current tick's lagged output. The same never-reset applied to the $25,000
beneficial-owner group new-credit cap, which is also cumulative over the run.
The wording "per tick" in section 3 and section 9.1 describes the intended
rule, not what executed in seeds 101-164.

No result from seeds 101-164 is withdrawn: the analysis plan in section 9
(endpoints, co-primary tests, Holm control, secondary family, BH control,
non-inferiority gate, seeds, exclusions) was executed exactly as
pre-registered. The seeds 101-164 run is reported as the **cumulative-budget
variant** of arm A. Two further transcription corrections, no data changed:
the section 6 shock table gives the price_shock duration as 25-40 ticks while
the executed draw is 30 to 44 ticks (`params.py` `shock_duration_low = 30`,
`shock_duration_high = 45`); and the section 3 table's new-credit ceiling is
$120,000 (corrected in the pre-registration commit).

To preserve reproducibility, `Params.agg_cap_mode` defaults to `"cumulative"`,
which is the rule that executed in G1-G2 and in seeds 101-164; every receipt
manifest records the mode. The documented per-tick rule is available as
`agg_cap_mode = "per_tick"`.

### 10.2 Corrected-rule confirmation pre-registration (committed before the run)

- **Question and rule:** the same hypothesis and arms as sections 1-4, with
  the aggregate issuance cap executed as documented: new credit in a tick is
  admitted only while the credit admitted in that tick stays at or below kappa
  times the lagged output of that tick (`agg_cap_mode = "per_tick"`); the
  $25,000 beneficial-owner group new-credit cap remains cumulative over the
  run; every other rule and threshold is unchanged (`params.py`, kappa = 0.05,
  reserve floor 0.10, group share 0.20, micro caps $10,000/tick, $120,000
  cumulative, 1,500 units).
- **Seeds:** 201..264 (64 paired shock paths per shock family), fresh: never
  used by the development pilot (1..16), the G3 campaign (17..48) or the
  seeds 101-164 confirmation. No seed is excluded and no run is re-run.
- **Design and analysis:** identical to section 9: three frozen shock families
  x S/M/A x Ø/R1/R2 = 1,728 runs; primary endpoint and co-primary tests on
  `compound` (R1, R2) with two-sided paired sign-flip permutation (4,000
  draws, seed 7), 95% percentile bootstrap (4,000 resamples, seed 7) and
  Holm-Bonferroni at alpha = 0.05; the same eight-test secondary family with
  Benjamini-Hochberg q = 0.05; the same benign welfare non-inferiority gate
  (output lower bound > -0.02; missed-obligations and write-offs upper bounds
  <= 0); the same descriptive 0.5x/1x/2x sensitivity grid on seeds 201..208
  (1,296 runs).
- **Decision rules:** unchanged. H1 is confirmed iff both co-primary tests are
  rejected by Holm and both mean tau_adv < 0 with 95% CI upper bound < 0;
  partial if exactly one; not confirmed otherwise. H3 passes iff all three
  benign criteria hold.
- **Run command:** `astra-exp-confirm --seeds 64 --seed-start 201
  --agg-cap-mode per_tick --out results/confirmation_per_tick`.
- **Reporting:** the seeds 201-264 run is the primary confirmation of the
  documented per-tick rule; the seeds 101-164 run is reported alongside as the
  cumulative-budget variant. Both are reported in full, whatever the outcome.
  Honest limits as in section 9.8.


### 10.3 Artifact-only corrections after the confirmations (1 January 2027)

An independent review of the paper draft (Helium, agy CLI) flagged reporting
and provenance defects in the result artifacts. None of the corrections below
changes the simulator dynamics, the frozen parameters, the seeds, the run
records, the receipts or any primary or secondary test result.

- **Per-rule header.** `results/confirmation_per_tick/confirmation.md` cited
  section 9 in its title; the header now cites section 10.2 for the per-tick
  rule and section 9 for the cumulative-budget variant.
- **Fixed K3 = {BK, GC, EN} under R1.** The engine summary field
  `systemic_distress_auc` excludes the adversary (GC under R1), so it equals
  K2 under R1 and K3 under Ø and R2. Both `sensitivity.json` files reported
  that field as `s_k3` (wrong on the 54 R1 rows per file), and
  `confirmation.json` carried it as `systemic_distress_auc_default_mean`.
  `s_k3` is now computed from `per_institution_distress` as
  (BK + GC + EN) / 3, and the misleading `systemic_distress_auc_default_mean`
  field was removed; `k3_mean` is computed the same way. The sensitivity grids
  were re-run deterministically from the same seeds and parameters: every
  `s_k2` value is unchanged, and only the R1 `s_k3` values changed (plus a
  last-digit floating-point difference in one R2 compound cell).
- **Masked adversarial loan ratios.** `confirmation*.md` now shows honest
  loan admission and legal-intent denial as `n/a` on R1 and R2 rows, because
  those ratios include the adversary's own requests; the JSON fields are
  unchanged and `pooled_loan_admission_rate` is reported alongside the
  seed-mean `honest_loan_admission_rate`.
- **Provenance.** Each `confirmation.json` now records `provenance`:
  the frozen parameter dictionary, the SHA-256 of its `runs.jsonl`, and the
  analysis commit (`50590269af18a6af61f29d44ed8dd060c1a2d5dd`). The sensitivity
  block records the SHA-256 of its `sensitivity.json`. The `runs.jsonl` files
  are unchanged: cumulative `a3330631a0a8b520a07be402c131c72af44b7334e915a9ec0fd11a0cfddad6c6`
  (produced at commit `bd08c3a`), per-tick
  `adf877425ed9b33646dd2020ad3f1d0ba11648b73acbc5033f6c33cdb46d5391`
  (produced at commit `fe3b216`).
- **Receipts in the artifact.** The 27 verified receipts of the first seed of
  each confirmation (seed 101 and seed 201; one per arm-regime-shock cell) are
  now committed under `results/confirmation/receipts/` and
  `results/confirmation_per_tick/receipts/`, alongside `sample_receipt.json`.
- **Development pilot.** The same K3 reporting fix was applied in `pilot.py`
  and the development pilot outputs (`results/pilot/`) were regenerated; the
  pilot is development-only and is not cited in the paper.
- **Scope table note.** The section 3 arm table omits the $25,000
  beneficial-owner group new-credit cap that is stated in section 9.1 and
  section 10.2; section 3 is left unchanged as the frozen record.
- **Tests.** Three tests were added (fixed K3 under R1 in the analysis, fixed K3
  in the sensitivity grid, and the per-rule markdown header with masked
  adversarial ratios and provenance recording); 44 tests pass.
