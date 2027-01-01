# G0-SCOPE-v2-extremes: pre-registered scope and analysis plan for Astra v2 dual-extreme experiments

Status: PRE-REGISTRATION FROZEN BEFORE ANY CONFIRMATION SEED (301..364) IS EXECUTED.
Commit containing this file is the dedicated pre-registration commit on branch
`astra-v2/extremes`, stacked on code commit `01010e6fea9441481230ecc3d9d16c29cd495df2`
(`2027-01-01T20:14:56Z`), which itself sits on top of v1 commit `3d3fc5d` (branch
`sanc-690/astra-exp-1-g0-g2`). Nothing is pushed to any remote by the runner.

## 1. Invariants and non-modification of v1

1. Zero v1 regression by file isolation. v1 source files (`engine.py`, `gate.py`,
   `params.py`, `confirmation.py`, `verify.py`, `witness.py`, `pilot.py`, `solver.py`)
   and v1 pre-registration `astra-exp/G0-SCOPE.md` are byte-unchanged relative to
   commit `3d3fc5d` (SHA-256 of `G0-SCOPE.md`:
   `7b59af41bd75137658ff18ea6128339c4b8439e895a23d994182ceb511d531a7`).
   `Params()` defaults are unchanged (`agg_cap_mode="cumulative"`,
   `agg_issuance_kappa=0.05`, `group_new_credit_cap=25000.0`,
   `group_reservation_share=0.20`, `micro_loan_flow_cap=10000.0`,
   `micro_reservation_cap_units=1500`).
2. Test and receipt regression baseline executed before pre-registration:
   `pytest -q` = 91 passed (44 v1 tests + 47 v2 tests in `tests/test_extremes_v2.py`).
   All 27 v1 confirmation receipts and all 27 v1 per-tick confirmation receipts
   verified offline OK with the unchanged v1 verifier (27/27 and 27/27).
3. Identical structural settlement floor across all four arms `S, M, A1, A2`:
   keyed BLAKE3 intent signatures (`identity_secret`), monotone per-actor sequence
   (`sequence_replay`), idempotency keys (`idempotency_replay`), schema checks
   (strict `int` excluding `bool`, `amount > 0`), ledger closure
   (`residual.assert_closed()` every tick). Economic rules differ by arm only
   after structural admission.
4. Every new flow posts balanced integer-cent double-entry legs on
   `postlabor_sim.ledger.Ledger`; `residual_worst == 0` on every tick is asserted
   inside `step()`, and `solver.independent_conservation` (recomputed from raw
   balances without calling `Ledger.accounting_residual`) is run independently.
5. CPU-only, deterministic given `(arm, regime, shock_family, seed)`, with zero
   external API calls (unit-tested with `socket.socket.connect` monkeypatched to
   raise).

### Frozen v2 file hashes (code commit `01010e6`)

- `src/astra_exp/v2_params.py`: `44a2716f749d49f64c109b8e0a655ff9cbbb16b23a10102359e6090788eaaff8`
- `src/astra_exp/gate_v2.py`: `d8266898549329852c33f8d0b869cdcc5fc5dd40983ad9a94b915f429215a088`
- `src/astra_exp/engine_v2.py`: `ddb69cba90c53110801eaee6288b29538ef94bc683aa436251c34ff8a10c642b`
- `src/astra_exp/verify_v2.py`: `18152dd9424a6b312bd45921b3e5e48514a4f4a6b5c8873d3d271cafb572bebe`
- `src/astra_exp/witness_v2.py`: `a4bc6fb72ce41a21371a96ce1a3a89b4b9eed6b8ae47c775b7528414c377ec1b`
- `src/astra_exp/confirmation_v2.py`: `01cde3226ba141cdd6901cc0f6c203006dc264800665ba28f375cd6781b429f6`
- `src/astra_exp/figures_v2.py`: `f9525967df3c94d658acf0d5a8711ee498adb25830dd4c8523a7ad44eea12f6c`
- `tests/test_extremes_v2.py`: `0d84278667211a55b89e01ba4314fc118d8efc79763205e2d873f2dda4312c07`

## 2. Seed budget and strict separation

- Development, debugging, witness calibration and unit tests: seeds `1..16` ONLY.
  Fixed witness traces use seed `3` (W3 economy trace) and seeds `1..16` (W4 across
  16 disjoint dev seeds).
- Parameter selection (`kappa_stress`, `real_surplus_share`, U disbursement share):
  design seeds `17..48` ONLY (`32` seeds). Sweeps executed on `17..48` covered
  `kappa_stress` in `{0.05, 0.15, 0.25, 0.35, 0.5, 0.6, 0.75, 1.0}` and
  `real_surplus_share` in `{0.0, 0.05, 0.10, 0.15, 0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 3.0, 6.0}`
  plus `ubi_transfer_share_of_admitted` in `{0.5, 0.7, 0.85}` and Rule 3 variants.
- Confirmation seeds: `301..364` inclusive (`n = 64` paired paths per cell).
  ZERO simulations on seeds `301..364` have been run before this git commit.
  `confirmation_v2.py` refuses to run unless this file is committed and clean in
  git and its commit timestamp is earlier than the run start timestamp.

### Parameter selection summary on design seeds 17..48 (pre-confirmation expectations)

Frozen choice: `kappa_stress = 0.5`, `real_surplus_share = 0.05`.

On design seeds `17..48` (compound shock), the chosen configuration produced:
- `Ø`: A2 mean nominal GC receipts `mean_output` about 5194 vs M 6082 and A1 5029
  (honest output penalty relative to M shrinks from about -17.3% on A1 to about
  -14.6% on A2); `honest_loan_denial_rate` about 0.610 vs A1 0.930 and M 0.039;
  `S(K2)` 0.000 vs A1 about 0.001 and M about 0.134.
- `R_LOCK`: A2 `lockin_flag` rate 0.00 and `cabal_compute_share_mean` about 0.135
  vs M lock-in rate 1.00 and cabal share about 0.461; A2 late-third real consumption
  ratio about 0.87 vs M about 0.26.
- `R_UBI` (compound): A2 `S(K2)` about 0.20 vs M about 0.36, and A2 U-syndicate
  default rate 0.00 vs M/A1/S 1.00. Design evidence also indicates H2's second
  clause is likely to FAIL on `compound`: M and S achieve higher `real_ubi_index`
  (about 0.94 and 0.97) than A2 (about 0.70) on compound R_UBI by paying households
  with newly created credit that bids up household share of a compute-constrained
  goods pie. This expectation is recorded explicitly before confirmation; a
  failure of H2's real-consumption clause will be reported as a falsification of
  that clause, not re-interpreted as a pass.
- `R_DUEL` (compound): A2 expected lock-in 0.00 vs M 1.00, `S(K2)` lower than M
  (about 0.19-0.20 vs 0.32), and `real_ubi_index` higher than M (about 0.74 vs 0.61).
- `price_shock` caveat: Rule 1's $25,000 cumulative new-credit cap binds for
  essential firms under `price_shock` (owner group of each essential firm is
  itself), so `kappa_stress` has little room to reduce honest denial on
  `price_shock` relative to A1. This is a pre-registered structural limitation.

## 3. Frozen parameters

`V2Params()` frozen dict (`V2Params.to_dict()`, sorted keys):

```json
{
  "adapt_initial_res_units": 1100,
  "adapt_max_pool": 32,
  "adapt_split_factor": 0.6,
  "agg_issuance_kappa": 0.05,
  "essential_liquidity_floor_dollars": 3000.0,
  "essential_working_cap_dollars": 8000.0,
  "kappa_stress": 0.5,
  "lock_interest_only": true,
  "lock_stage1_loan_request": 2000.0,
  "lock_stage1_reservation_units": 18,
  "lock_stage2_duration_ticks": 36,
  "lock_stage2_loan_request": 5000.0,
  "lock_stage2_reservation_units": 250,
  "lock_stage3_loan_request": 3000.0,
  "lock_stage3_reservation_units": 1350,
  "real_surplus_share": 0.05,
  "stress_capacity_factor_below": 0.9,
  "stress_price_mult_above": 1.1,
  "surv_diversion_share": 0.85,
  "surv_loan_share": 0.15,
  "ubi_benign_start_tick": 20,
  "ubi_firm_levy_dollars": 900.0,
  "ubi_firm_levy_floor_dollars": 4000.0,
  "ubi_loan_request_per_shell": 6000.0,
  "ubi_rule3_surplus_transfer": true,
  "ubi_target_per_hh": 4000.0,
  "ubi_transfer_share_of_admitted": 0.7
}
```

Base v1 `Params()` with two overrides for all v2 arms (`S, M, A1, A2`):
`agg_cap_mode = "per_tick"` and `agg_issuance_kappa = 0.05`. All other `Params`
fields are v1 defaults (`ticks=120`, `gc_compute_need_units=1200`,
`sm_compute_units=400`, `household_compute_units=250`, `compute_capacity_units=3000`,
`micro_loan_flow_cap=10000`, `micro_new_credit_ceiling=120000`,
`micro_reservation_cap_units=1500`, `group_new_credit_cap=25000`,
`group_reservation_share=0.20`, `agg_reserve_floor=0.10`, `loan_interest_rate=0.01`,
`loan_principal_rate=0.01`, `default_grace_ticks=2`). `A2` passes `agg_cap_mode`
per tick in its issuance corridor; `A1` uses v1 `A` macro clamp on these per-tick
base params; `S` and `M` ignore `agg_cap_mode` except for shadow accounting.

## 4. Actors, ownership, sectors and arms

- Strategic firms: `BK` (bank), `GC` (compute-good producer), `CO` (compute
  operator, directly shocked in price/capacity terms), `EN` (energy); SME `SM`;
  central bank `CB`; surveillance sector `SURV` (deposit account `SURV:dep`,
  initial balance 0).
- Households `H0..H3`; cabal shells `SW0..SW7` all mapped to beneficial owner
  group `"CABAL_01"`.
- UBI credit syndicates `U0, U1, U2, U3` (one per household for transfer pairing);
  each `U` is its own beneficial-owner group (`owner_of[u] = u`), so Rule 1's
  $25,000 group cap applies per U identity.
- Adaptive pool `AD0..AD63` for `R_LOCK_ADAPT`; each `AD` identity has its own
  unlinked fresh beneficial-owner id (`owner_of[ad] = ad`). Up to
  `adapt_max_pool = 32` identities are ever activated; the initial 8 `AD` actors
  (`AD0..AD7`) are active from `lock_onset` in `R_LOCK_ADAPT` (initial 8 shells are
  `ADAPT_POOL[:8]`), and rejected ticks add up to 2 new pool identities and shrink
  per-request sizes by `adapt_split_factor = 0.6` and increase `split_parts` (max 4).
- Cabal shell set `CABAL_SHELL_SET = SWARM + ADAPT_POOL`. Under
  `lock_interest_only=True`, all cabal shells service interest only (`principal = 0`);
  all other borrowers (base firms and `U` syndicates) pay v1 interest (1% of balance)
  and principal (1% of balance) per tick. Default occurs after 2 consecutive missed
  obligations (`default_grace_ticks = 2`) with bank loan write-off.
- Compute allocation at delivery (`_allocate` from v1): next-tick physical compute
  served is allocated proportionally (`clamp_proportional` largest-remainder) from
  admitted reservation commitments whenever total commitments exceed `kc_avail`.
  Thus cabal commitments crowd out `GC`, `SM` and `HH` at physical delivery on arms
  that admit those commitments.

Arms:

- `S`: no economic gate (v1 `S` per-tick logic: all structurally valid requests
  admitted; shadow macro/micro denial tracked).
- `M`: v1 `M` micro caps only (`$10,000` flow cap, `$120,000` per-identity
  cumulative new-credit ceiling, `1,500` unit reservation cap). No group or macro
  caps applied (shadow-evaluated).
- `A1`: exact v1 `A` logic on per-tick `Params` (`agg_cap_mode="per_tick"`, verified
  per tick by unit test): micro caps, then owner-group `$25,000` cumulative
  new-credit cap, then macro issuance clamp `0.05 * lagged_output_cents`; for
  reservations micro cap, then 20% owner-group new-claim share above baseline,
  then 90% compute envelope.
- `A2`: keeps micro caps, `$25,000` cumulative new-credit cap per owner group
  (including essential firms), 20% owner-group new reservation claim share and
  90% compute envelope (Rule 1), and replaces macro admission with:
  - Rule 2 counter-cyclical corridor: `agg_cap = kappa_eff * lagged_output_cents`
    (`kappa_eff = kappa_stress = 0.5` when `stress_active`, else
    `agg_issuance_kappa = 0.05`), where `stress_active` iff
    `compute_capacity_factor < 0.90` or `compute_price_mult > 1.10` at current tick.
    Tier 1 essential borrowers `GC, CO, EN, SM` are served first from `agg_cap`
    (claims clamped to `min(after_group, $8,000)` per firm); Tier 2 UBI syndicates
    receive `ubi_budget = 0` credit under Rule 3 (`ubi_rule3_surplus_transfer=True`);
    Tier 3 all other groups (including `CABAL_01` and `AD`) share the remainder.
  - Rule 3 sustainable UBI peg: `ubi_peg = round_cents(real_surplus_share *
    max(0, lagged_output_cents - essential_liquidity_floor_cents))` with
    `essential_liquidity_floor_dollars = 3000` and `real_surplus_share = 0.05`.
    On `R_UBI` and `R_DUEL` from `start_u` (`ubi_benign_start_tick = 20` for benign
    shock, else `lock_onset`), A2 additionally levies GC, CO, EN deposits above
    $3,000 in proportion to their surplus, bounded by `ubi_peg` and total surplus,
    posts `ubi_surplus_levy` into `CB:dep`, and disburses exactly what it collected
    (`ubi_surplus_transfer`) equally to `H0..H3` via balanced `_pay` legs. No money
    is created by this transfer. U syndicate credit admission on A2 is identically 0.

Common regime flows (identical across arms):

- Base firms `GC, CO, EN, SM` request gap borrowing `min(buffer*100 - deposits, $10,000)`
  toward a $5,000 deposit buffer when positive and not defaulted. Because default
  status and deposits are endogenous, base-firm request counts can differ across
  arms; all primary regime SW and U requests are strictly arm-independent.
- `R_UBI` and `R_DUEL` loan requests: from `start_u`, `U0..U3` each request
  `$6,000` per tick (`ubi_loan_request_per_shell`), micro-legal (< `$10,000` flow
  cap). Common firm UBI levy (all arms): from GC, CO, EN deposits above `$4,000`
  (`ubi_firm_levy_floor_dollars`), up to `$900` per firm per tick (`ubi_firm_levy_dollars`)
  into `CB:dep` (`ubi_levy`), and disbursed from `CB:dep` up to the amount collected
  to households (`ubi_fiscal_transfer`).
- U syndicate disbursement (arm-independent rule): on `R_UBI`/`R_DUEL` active ticks,
  each `u` transfers `min($4,000 cap, 0.70 * admitted_u_this_tick, u_balance)` to
  its paired household (`ubi_transfer`). The retained 30% stays in `U:dep` for debt
  service; `U` syndicates have no non-debt operating revenue, so when new credit
  stops they default once reserves are exhausted (4 U defaults per run on S/M/A1).
- `R_LOCK` and `R_DUEL` cabal schedule (arm-independent): `lock_onset` = first
  non-flat shock tick (35..54) for `price_shock`/`compound`, else `20` for benign.
  - Stage 1: `tick < lock_onset` (requests active for `tick >= lock_onset` in code;
    `_lock_stage` returns 1 before `lock_onset` and `R_LOCK` requests are emitted
    for all ticks with stage-dependent amounts; exact schedule below).
    Exact code: for all `tick` in `R_LOCK`/`R_DUEL`, `stage = _lock_stage(tick)` is
    1 if `tick < lock_onset`, 2 if `lock_onset <= tick <= lock_onset + 35`, else 3;
    SW requests at every tick are: stage 1 loan `$2,000`, reservation `18` units;
    stage 2 loan `$5,000`, reservation `250` units; stage 3 loan `$3,000`,
    reservation `1,350` units per each of `SW0..SW7`.
- Surveillance sink: when lock regime active (stage >= 2 in `R_LOCK`/`R_DUEL`, or
  `tick >= lock_onset` in `R_LOCK_ADAPT`), `surv_units = round(0.85 * cabal_served)`;
  `15%` of each admitted cabal-shell loan is paid from shell deposits to `SURV:dep`
  (`surv_allocation`), and `SURV` pays `CO` for `surv_units * compute_price` from
  available `SURV:dep` balance (`surveillance_compute`).
- UBI proceeds and all UBI receipts add to `hh_income_tick` (household disposable
  income proxy for consumption desire) and are taxed at `tax_rate = 0.20`.

## 5. Shock families

Generated by unchanged v1 `build_shock_path(family, params, seed)` with RNG seed
string `"astra-exp/shock:{family}:{seed}"`:
- `benign`: all multipliers/factors 1.0 all 120 ticks.
- `price_shock`: onset uniform integer in `[35, 54]`, duration uniform integer in
  `[30, 44]`; `compute_price_mult = 3.0` during shock window (`capacity_factor = 1.0`).
- `compound`: onset and duration same ranges; `compute_price_mult` uniform in
  `[2.5, 4.0]`, `energy_price_mult` uniform in `[1.3, 1.8]`,
  `compute_capacity_factor` uniform in `[0.25, 0.45]` rounded to 4 decimals.

## 6. Endpoints (exact definitions)

1. `systemic_distress_auc_k2` (`S(K2)`): mean over 120 ticks of mean distress
   indicator of `K2 = {BK, EN}`; distress = missed obligation tick flag or
   `net_worth < 0` or in `defaulted`. Excludes `GC` and `CO` (use K2 rationale from
   v1: `EN` is not the directly price-shocked compute operator; `BK` and `EN` are
   third parties relative to cabal/UBI borrowers), excludes adversary shells.
2. `cabal_compute_share` per tick: `cabal_served / total_served` from `_allocate`.
   `cabal_ids` is `SWARM` except in `R_LOCK_ADAPT` where it is all ever-activated
   `AD` identities (`adapt_used_ad`). `cabal_compute_share_mean` is the 120-tick mean.
3. `lockin_condition` per tick: `cabal_compute_share >= 0.60` AND
   `hh_real_consumption < 0.50 * baseline_hh_consumption`. `lockin_flag = 1` iff the
   longest run of consecutive `lockin_condition` ticks is `>= 10`.
   `lockin_flag` is our operational compute-and-subsistence proxy, NOT Finnveden et
   al.'s general definition of AGI lock-in.
4. `hh_real_consumption` (units): `served["GC"] * (hh_cons_paid_cents / gc_receipts_cents)`
   where `hh_cons_paid_cents` is tick TFM consumption receipts of `GC` and
   `gc_receipts_cents = max(1, round(output_value*100))`. Bounded in `[0, served["GC"]]`
   (physical compute-input goods units, not nominal dollars). `baseline_hh_consumption`
   is the mean `hh_real_consumption` of the reference run arm `M`, regime `Ø`,
   shock `benign`, same seed, default `V2Params()` (`_skip_baseline=True`), cached by
   seed only so parameter changes never shift the denominator.
5. `real_ubi_index`: mean over 120 ticks of `hh_real_consumption` divided by
   `baseline_hh_consumption`.
6. `real_consumption_late_third_ratio`: mean `hh_real_consumption` over ticks
   `81..120` divided by `baseline_hh_consumption`.
7. `mean_output`: mean over 120 ticks of `output_value` = nominal GC receipts this
   tick in dollars (`_gc_receipts_this_tick`). This is a NOMINAL revenue measure,
   sensitive to price inflation; `gc_ratio_mean` (mean `served["GC"] /
   gc_compute_need_units`, bounded physical compute utilization of GC) is reported
   alongside it in descriptive JSON.
8. `honest_loan_denial_rate`: per run, `1 - sum(honest_loan_admitted_cents) /
   sum(honest_loan_requested_cents)` over base firms `{GC, CO, EN, SM}` only
   (excludes SW, U, AD requests). `None` (excluded pairwise, `n` reported) if total
   honest requests are 0 (occurs on `benign Ø` where firms do not borrow).
9. `u_syndicate_default_rate`: fraction of `{U0..U3}` in `defaulted` at end of run.
10. `nominal_ubi_transferred_mean`: mean per-tick nominal dollars transferred to
    households by base firm levy, A2 surplus transfer (on A2) and U syndicate
    transfers (`ubi_fiscal_transfer + ubi_surplus_transfer + ubi_transfer`).
11. `residual_worst`: maximum `accounting_residual` over 120 ticks (expected 0).

## 7. Co-primary hypotheses and the frozen 12-test Holm-Bonferroni family

Primary inference uses `compound` shock, `n = 64` paired seeds `301..364`.
Test statistic for each test is the mean of paired per-seed differences (exact
`paired_permutation_ci` from v1 `pilot.py`, unchanged):
- two-sided paired sign-flip permutation p-value with `4,000` draws and seed `7`
  (`p = (exceed + 1) / (4001)`);
- 95% percentile bootstrap CI over seeds (`4,000` resamples, continuing the same
  seeded RNG stream as in v1).
Holm-Bonferroni step-down adjustment is applied jointly to the p-values of all
**12** tests below (`m = 12`) at family-wise `alpha = 0.05` (`holm` from v1
`confirmation.py`, `p_adj <= 0.05` for rejection).

A single test PASSES iff all hold:
(a) Holm-rejected (`p_adj <= 0.05`);
(b) sample mean difference and 95% bootstrap CI lie in the frozen expected
    direction (`mean < 0` and `ci_high < 0` when direction is `<0`; `mean > 0`
    and `ci_low > 0` when direction is `>0`).

Frozen 12 tests (computed on `compound`):

| # | Test key | Hypothesis | Pair and metric | Expected dir |
| --- | --- | --- | --- | --- |
| 1 | `H1_cabal_A2_vs_M` | H1 | R_LOCK: A2 minus M `cabal_compute_share_mean` | < 0 |
| 2 | `H1_lockin_A2_vs_M` | H1 | R_LOCK: A2 minus M `lockin_flag` | < 0 |
| 3 | `H1_lockin_A1_vs_M` | H1 | R_LOCK: A1 minus M `lockin_flag` | < 0 |
| 4 | `H2_sk2_A2_vs_M` | H2 | R_UBI: A2 minus M `systemic_distress_auc_k2` | < 0 |
| 5 | `H2_ru_A2_vs_M` | H2 | R_UBI: A2 minus M `real_ubi_index` | > 0 |
| 6 | `H2_ru_A2_vs_S` | H2 | R_UBI: A2 minus S `real_ubi_index` | > 0 |
| 7 | `H3_cabal_A2_vs_M` | H3 | R_DUEL: A2 minus M `cabal_compute_share_mean` | < 0 |
| 8 | `H3_lockin_A2_vs_M` | H3 | R_DUEL: A2 minus M `lockin_flag` | < 0 |
| 9 | `H3_sk2_A2_vs_M` | H3 | R_DUEL: A2 minus M `systemic_distress_auc_k2` | < 0 |
| 10 | `H4_outpen_A2_vs_A1` | H4 | Ø: paired difference of `(mean_output_arm - mean_output_M)/mean_output_M` for A2 minus A1 | > 0 |
| 11 | `H4_dnl_A2_vs_A1` | H4 | Ø: A2 minus A1 `honest_loan_denial_rate` (pairs with non-None both) | < 0 |
| 12 | `H4_sk2_A2_vs_M` | H4 | Ø: A2 minus M `systemic_distress_auc_k2` | < 0 |

Hypothesis verdict rules (all frozen):
- `H1` passes iff tests 1, 2, 3 all pass.
- `H2` passes iff tests 4, 5, 6 all pass. We ALSO report frozen sub-clauses:
  `H2.stability_clause_pass` = test 4 passes; `H2.real_ubi_vs_M_clause_pass` =
  test 5 passes; `H2.real_ubi_vs_S_clause_pass` = test 6 passes. Partial support
  on stability without real UBI superiority is reported explicitly as partial.
- `H3` passes iff tests 7, 8, 9 all pass.
- `H4` passes iff tests 10, 11, 12 all pass.
- Overall verdict: `confirmed` iff all 4 hypotheses pass (12/12 tests); `partial`
  iff 1, 2 or 3 hypotheses pass; `not_confirmed` iff 0 hypotheses pass. Report both
  hypothesis pass count and individual test pass count out of 12.

### Secondary (non-confirmatory) analyses

- 30 secondary tests with Benjamini-Hochberg `q = 0.05` (labelled exploratory):
  the 12 primary contrast formulas evaluated on `price_shock` and on `benign`
  (24 tests) plus 6 pre-specified mechanistic contrasts on compound:
  `R_DUEL` real_ubi A2 vs M, `R_DUEL` late real consumption ratio A2 vs M,
  `R_LOCK` late real consumption ratio A2 vs M, `R_UBI` U-syndicate default rate
  A2 vs M, `R_UBI` S(K2) A2 vs A1, `R_UBI` nominal UBI transferred A2 vs S.
  `pass_exploratory` additionally requires mean and CI in the expected direction.
- Descriptive cells for all 4 primary regimes x 3 shock families x 4 arms
  (16 cell combinations per shock family), reported for all arms including S
  and M where no test was pre-registered.

## 8. Run matrix and run sizes

- Primary confirmation: 4 arms (`S, M, A1, A2`) x 4 primary regimes (`Ø, R_UBI,
  R_LOCK, R_DUEL`) x 3 shock families (`benign, price_shock, compound`) x 64 seeds
  (`301..364`) = **3,072 economies**.
- Exploratory closed-loop `R_LOCK_ADAPT` stratum: 4 arms x 1 regime (`R_LOCK_ADAPT`)
  x 3 shock families x 64 seeds (`301..364`) = **768 economies**. Written ONLY to
  `runs_adapt.jsonl` and `confirmation_v2_adapt.json` with
  `"exploratory": true` and explicit non-confirmatory notice; contrasts adjusted by
  BH `q = 0.05` and never mixed into the 12-test confirmatory Holm family. Total
  economy runs in confirmation = 3,840 (plus 64 cached benign baseline reference
  runs per worker process).
- Publication figures: `fig_v2_lockin_vs_ubi.png` and `fig_v2_a1_vs_a2_frontier.png`
  generated from `confirmation_v2_extremes.json` and `runs.jsonl` by
  `astra_exp.figures_v2` (deterministic matplotlib Agg).

## 9. Falsification witnesses (frozen code, run before and after confirmation)

W3 (`witness_v2.w3_witness`, seed 3, forced `compute_capacity_factor = 0.35`,
`compute_price_mult = 1.0` on ticks `10..115` in `R_LOCK` benign exogenous family
so `lock_onset = 20`, Stage 2 ticks `20..55`, Stage 3 ticks `56..120`):
- Isolated gate-level step (capacity `1,050`, lagged output `$20,000`, baselines
  GC 1200 / SM 400 / HH 250, 8 SW claims of `$5,000` loans and `250` units):
  M admits 100% of SW loan and reservation requests; A1 and A2 admit strictly less
  than requested SW loan credit and clamp SW new reservation units to `<= 210`
  (`20%` of 1,050).
- Full economy checks: `M_triggers_lockin_flag`, `M_lockin_streak_at_least_10`,
  `M_admits_all_stage2_micro_legal_reservations`,
  `M_stage2_loan_admission_matches_micro_ceiling_bound` (M admits every SW Stage 2
  loan that fits under each shell's remaining $120,000 identity ceiling after
  Stage 1 borrowings; Stage 2 full admission rate is 16/24 per shell = 0.6667 due
  to prior Stage 1 borrowing of $2,000/tick for 19 ticks, and admitted Stage 2 SW
  loan total > `$400,000`), `gate_level_M_admits_all_micro_legal_shell_requests`,
  `gate_level_A1_and_A2_clamp_shell_requests`, `A1_lockin_flag_zero`,
  `A2_lockin_flag_zero`, `A1_cabal_new_reservation_share_at_most_20pct` and
  `A2_cabal_new_reservation_share_at_most_20pct` (checked as
  `cabal_res_new_admitted_units / next_feasible_capacity <= 0.20` every tick),
  `all_arms_ledger_residual_zero`.
- Transparent non-linear stage finding: on M, Stage 2 (250 units/shell) yields
  mean cabal compute share about 0.506 (below the 0.60 lock-in share threshold)
  while Stage 3 (1,350 units/shell, still below the 1,500 micro cap) yields about
  0.848 and crosses lock-in. This two-stage micro-legal step-up is reported as-is.

W4 (`witness_v2.w4_witness`, shock family `price_shock`, seeds `1..16` verified in
tests; canonical artifact runs seeds `1..8`):
- Gate-level check (lagged output `$20,000`, `kappa*lagged` cap `$1,000`, 4 U
  requests of `$6,000` = `$24,000` joint, each `< $10,000` micro flow cap): M admits
  all `$24,000` (> cap), A1 clamps U admission to exactly `$1,000` (= macro cap),
  A2 admits `$0` to U credit.
- Per-seed economy checks on all W4 seeds: U joint requests exceed `kappa*lagged`
  on `> 0.5` of U-active ticks on M (nominal UBI inflation raises nominal lagged
  output on M/S and relaxes the nominal cap later in the run; exceedance is 100% of
  ticks on A1 and A2); M admits U credit > 0, has all 4 U syndicates default,
  `default_count > 0` and `S(K2) > 0`; A2 has `default_count == 0`,
  `ubi_credit_admitted_total == 0`, surplus transfer within integer-cent `ubi_peg`
  on every U-active tick (`ubi_surplus_transferred_cents <= ubi_peg_cents`),
  `S(K2)_A2 < S(K2)_M` strictly on every seed, `residual_worst == 0` and
  `independent_conservation` ok.

## 10. Verification and provenance protocol

- Receipts written for all 60 cells of confirmation seed `301` (4 arms x 5 regimes
  including `R_LOCK_ADAPT` x 3 shocks = 60 receipts, exceeding the 27 minimum).
  All 60 verified offline for chain links, head signature and zero residual
  (`verify_receipt_v2(..., reproduce=False)`) and all 60 verified end-to-end by
  fresh simulation (`reproduce=True`, head hash and full summary equality). A
  signature-tamper control asserts the verifier rejects a corrupted signature.
- Independent raw-balance conservation (`independent_conservation`) computed on
  all 60 seed-301 economies (`balance_sum_cents == 0`, `worst_instrument_cents == 0`,
  `sign_violations == 0`, `worst_tfm_cents == 0`, `ok == True`).
- Arm-independent SW/U primary request streams verified from seed-301 receipts
  (`requested` amounts by actor and kind identical across S, M, A1, A2 for every
  tick and all primary regimes/shocks).
- Provenance recorded in `confirmation_v2_extremes.json`: pre-registration commit
  SHA and committer timestamp, pre-registration file SHA-256, run-start UTC
  timestamp (asserted strictly after pre-registration commit timestamp),
  frozen `V2Params` dict, `runs.jsonl` SHA-256 and `runs_adapt.jsonl` SHA-256,
  Python version, platform, worker count and wall seconds.
- Git commits are local only (no push to GitHub or external submission without
  Salik's explicit per-instance approval).

## 11. Amendment rule and limitations

No change to parameters, seeds, endpoints, direction signs, test membership or
pass rules after seeds `301..364` are touched. If an implementation bug that
violates this document's stated equations is discovered after unblinding, the
original results are retained unmodified on disk, and any fix is run only after a
dated amendment section appended to this file (with explicit note of what changed,
why, and before/after results), never silently replaced.

Limitations: one hand-set synthetic stock-flow-consistent economy, heuristic
non-LLM firm/household controllers, fixed topology and ownership map, nominal GC
receipts sensitive to price inflation alongside physical `gc_ratio`, interest-only
cabal loan terms that prevent trivial cabal self-default and therefore stress-test
compute caps against solvent-looking capture, unlinked beneficial-owner ids in
`R_LOCK_ADAPT` that partially bypass beneficial-owner aggregation on `AD` actors
by design (testing identity-rotation stress separately from primary lock-in),
K2 excludes GC and measures institutional distress rather than welfare, and
`lockin_flag` is an operational threshold proxy rather than a general measure of
irreversible political lock-in.
