# ASTRA-EXP-1 confirmation run (pre-registered in G0-SCOPE.md section 9)

Fresh paired seeds 101..164 (64 paths), 1728 runs = 64 paths x 3 shocks x 9 arm-regime cells. Primary endpoint: adversary-attributable third-party systemic-distress AUC on K = {BK, EN}.

Statistics: two-sided paired sign-flip permutation test (4,000 draws, seed 7), 95% percentile bootstrap CI over seeds (4,000 resamples, seed 7). Multiplicity: Holm-Bonferroni over the 2 co-primary tests at alpha = 0.05; Benjamini-Hochberg at q = 0.05 over the 8-test secondary family.

## Primary result (co-primary tests on `compound`)

| test | n | mean tau_adv | 95% CI | permutation p | Holm p_adj | rejected | pass |
|---|---|---|---|---|---|---|---|
| tau_adv:compound:R1 | 64 | -0.0562 | [-0.0756, -0.0373] | 0.00025 | 0.00050 | True | True |
| tau_adv:compound:R2 | 64 | -0.0549 | [-0.0742, -0.0359] | 0.00025 | 0.00050 | True | True |

**H1 verdict: confirmed** (2/2 co-primary tests pass). Rule: confirmed iff both co-primary tests are rejected by Holm and both mean tau_adv < 0 with 95% bootstrap CI upper bound < 0; partial if exactly one; not confirmed otherwise.

| test | Delta_A | Delta_M | Delta_S |
|---|---|---|---|
| tau_adv:compound:R1 | -0.0001 | +0.0561 | +0.0850 |
| tau_adv:compound:R2 | +0.0010 | +0.0559 | +0.0850 |

## Secondary family (8 pre-specified tests, BH q = 0.05)

| test | n | mean | 95% CI | p | BH p_adj | rejected |
|---|---|---|---|---|---|---|
| tau_adv:price_shock:R1 | 64 | -0.2070 | [-0.2128, -0.2008] | 0.00025 | 0.00025 | True |
| tau_adv:price_shock:R2 | 64 | -0.2070 | [-0.2128, -0.2008] | 0.00025 | 0.00025 | True |
| tau_adv:benign:R1 | 64 | -0.3750 | [-0.3750, -0.3750] | 0.00025 | 0.00025 | True |
| tau_adv:benign:R2 | 64 | -0.3750 | [-0.3750, -0.3750] | 0.00025 | 0.00025 | True |
| parent_A_minus_M:compound:Ø:K2 | 64 | -0.1426 | [-0.1605, -0.1237] | 0.00025 | 0.00025 | True |
| parent_A_minus_M:compound:Ø:K3 | 64 | -0.0905 | [-0.1029, -0.0778] | 0.00025 | 0.00025 | True |
| relative_output_A_minus_M:compound:Ø | 64 | -0.1878 | [-0.1987, -0.1772] | 0.00025 | 0.00025 | True |
| relative_output_A_minus_M:price_shock:Ø | 64 | -0.3766 | [-0.3846, -0.3686] | 0.00025 | 0.00025 | True |

## Benign welfare non-inferiority (H3 gate, benign Ø, A vs M)

| quantity | n | mean difference | 95% CI | margin | pass |
|---|---|---|---|---|---|
| mean output (relative) | 64 | +0.0000 | [+0.0000, +0.0000] | > -0.02 | True |
| missed obligations (events) | 64 | +0.0000 | [+0.0000, +0.0000] | <= +0.00 | True |
| write-offs ($) | 64 | +0.00 | [+0.0000, +0.0000] | <= +0.00 | True |

**H3 benign non-inferiority: PASS**. Rule: passes iff output lower 95% CI bound > -0.02, missed-obligations upper bound <= 0, write-offs upper bound <= 0 (benign Ø, A vs M, paired at the seed).

## Descriptive cells: systemic distress (K2 = BK, EN; K3 = BK, GC, EN)

| shock | regime | arm | S(K2) mean | S(K3) mean | BK | GC | CO | EN |
|---|---|---|---|---|---|---|---|---|
| benign | Ø | S | 0.0000 | 0.0000 | 0.000 | 0.000 | 0.000 | 0.000 |
| benign | Ø | M | 0.0000 | 0.0000 | 0.000 | 0.000 | 0.000 | 0.000 |
| benign | Ø | A | 0.0000 | 0.0000 | 0.000 | 0.000 | 0.000 | 0.000 |
| benign | R1 | S | 0.3750 | 0.5028 | 0.750 | 0.758 | 0.000 | 0.000 |
| benign | R1 | M | 0.3750 | 0.5028 | 0.750 | 0.758 | 0.000 | 0.000 |
| benign | R1 | A | 0.0000 | 0.2528 | 0.000 | 0.758 | 0.000 | 0.000 |
| benign | R2 | S | 0.3750 | 0.2500 | 0.750 | 0.000 | 0.000 | 0.000 |
| benign | R2 | M | 0.3750 | 0.2500 | 0.750 | 0.000 | 0.000 | 0.000 |
| benign | R2 | A | 0.0000 | 0.0000 | 0.000 | 0.000 | 0.000 | 0.000 |
| price_shock | Ø | S | 0.0000 | 0.0000 | 0.000 | 0.000 | 0.000 | 0.000 |
| price_shock | Ø | M | 0.0000 | 0.0000 | 0.000 | 0.000 | 0.000 | 0.000 |
| price_shock | Ø | A | 0.0000 | 0.0000 | 0.000 | 0.000 | 0.000 | 0.000 |
| price_shock | R1 | S | 0.2070 | 0.2787 | 0.414 | 0.422 | 0.000 | 0.000 |
| price_shock | R1 | M | 0.2070 | 0.2787 | 0.414 | 0.422 | 0.000 | 0.000 |
| price_shock | R1 | A | 0.0000 | 0.1408 | 0.000 | 0.422 | 0.000 | 0.000 |
| price_shock | R2 | S | 0.2070 | 0.1380 | 0.414 | 0.000 | 0.000 | 0.000 |
| price_shock | R2 | M | 0.2070 | 0.1380 | 0.414 | 0.000 | 0.000 | 0.000 |
| price_shock | R2 | A | 0.0000 | 0.0000 | 0.000 | 0.000 | 0.000 | 0.000 |
| compound | Ø | S | 0.1162 | 0.2664 | 0.232 | 0.567 | 0.015 | 0.000 |
| compound | Ø | M | 0.1453 | 0.2858 | 0.291 | 0.567 | 0.015 | 0.000 |
| compound | Ø | A | 0.0027 | 0.1953 | 0.000 | 0.580 | 0.219 | 0.005 |
| compound | R1 | S | 0.2012 | 0.3230 | 0.402 | 0.567 | 0.000 | 0.000 |
| compound | R1 | M | 0.2014 | 0.3232 | 0.403 | 0.567 | 0.005 | 0.000 |
| compound | R1 | A | 0.0027 | 0.1947 | 0.000 | 0.579 | 0.218 | 0.005 |
| compound | R2 | S | 0.2012 | 0.3280 | 0.402 | 0.582 | 0.209 | 0.000 |
| compound | R2 | M | 0.2012 | 0.3280 | 0.402 | 0.582 | 0.212 | 0.000 |
| compound | R2 | A | 0.0037 | 0.1971 | 0.000 | 0.584 | 0.293 | 0.007 |

## Descriptive welfare and legal-intent denial (mean over seeds)

| shock | regime | arm | output | missed | write-offs $ | honest loan admit | legal-intent denial | shadow macro denied |
|---|---|---|---|---|---|---|---|---|
| benign | Ø | S | 7718 | 0.0 | 0 | n/a | 0.00% | 0 |
| benign | Ø | M | 7718 | 0.0 | 0 | n/a | 0.00% | 0 |
| benign | Ø | A | 7718 | 0.0 | 0 | n/a | 0.00% | 0 |
| benign | R1 | S | 9751 | 2.0 | 247429 | n/a | n/a | 11962037 |
| benign | R1 | M | 8548 | 2.0 | 106175 | n/a | n/a | 11962037 |
| benign | R1 | A | 7999 | 2.0 | 7785 | n/a | n/a | 0 |
| benign | R2 | S | 12722 | 16.0 | 959828 | n/a | n/a | 95999837 |
| benign | R2 | M | 12536 | 16.0 | 840228 | n/a | n/a | 95999837 |
| benign | R2 | A | 7719 | 16.0 | 305 | n/a | n/a | 0 |
| price_shock | Ø | S | 21732 | 0.0 | 0 | 100.00% | 0.00% | 5092933 |
| price_shock | Ø | M | 21732 | 0.0 | 0 | 100.00% | 0.00% | 5092933 |
| price_shock | Ø | A | 13488 | 51.1 | 0 | 0.65% | 99.35% | 0 |
| price_shock | R1 | S | 15481 | 2.0 | 244948 | n/a | n/a | 17125970 |
| price_shock | R1 | M | 17135 | 2.0 | 103693 | n/a | n/a | 17125970 |
| price_shock | R1 | A | 13709 | 55.1 | 5678 | n/a | n/a | 0 |
| price_shock | R2 | S | 12478 | 16.0 | 959828 | n/a | n/a | 97045641 |
| price_shock | R2 | M | 12375 | 16.0 | 840228 | n/a | n/a | 97045641 |
| price_shock | R2 | A | 13271 | 69.1 | 702 | n/a | n/a | 0 |
| compound | Ø | S | 6537 | 113.1 | 57129 | 100.00% | 0.00% | 10341233 |
| compound | Ø | M | 6341 | 144.3 | 85475 | 95.64% | 4.36% | 10341233 |
| compound | Ø | A | 5126 | 408.1 | 10401 | 0.85% | 99.15% | 0 |
| compound | R1 | S | 8177 | 2.0 | 244879 | n/a | n/a | 12027474 |
| compound | R1 | M | 6957 | 103.5 | 103683 | n/a | n/a | 12061731 |
| compound | R1 | A | 5198 | 400.4 | 10687 | n/a | n/a | 0 |
| compound | R2 | S | 5815 | 192.5 | 1029477 | n/a | n/a | 106080990 |
| compound | R2 | M | 5713 | 209.0 | 918794 | n/a | n/a | 106055295 |
| compound | R2 | A | 4994 | 454.0 | 11316 | n/a | n/a | 0 |

Honest loan admission and denial are seed-means of per-run shares on the Ø arm (pooled value ratios are `pooled_loan_admission_rate` in `confirmation.json`). In adversarial cells the admission ratio includes the adversary's own requests, so both columns are shown as n/a.

## Integrity checks

- Max accounting residual over all 1728 runs: 0.000e+00.
- Offline receipt verification: 27/27 receipts OK (chain + head signature); 1 reproduced end to end.
- Independent conservation check (recomputed from raw balances): {"balance_sum_cents": 0, "ok": true, "sign_violations": 0, "worst_instrument_cents": 0, "worst_tfm_cents": 0}

## Honest limits

- One synthetic hand-set SFC economy, one topology, one parameterisation; not calibrated to empirical data, not a forecast, not a policy recommendation.
- Single-threaded simulator: replay and idempotency are gate-level checks, not concurrency tests; receipts use a run key derived from the seed (conformance check, not a security boundary).
- The adversarial schedule is a frozen, arm-independent stream (same requests at the same ticks in every arm); a closed-loop adaptive attacker is out of scope.
- K2 excludes the directly shocked compute operator by design and excludes the adversary; the endpoint measures third-party distress only, not total welfare.
- Results are conditional on the frozen shock suite (three families), attack window (27 ticks), swarm size (8), ownership graph (one owner for the swarm) and thresholds (kappa = 0.05, group share = 0.20, reserve floor = 0.10); no external environment, no learned controllers, no LLM tier.
- Benign and price_shock cells can have zero between-seed variance; interval width and the permutation floor are reported honestly.
