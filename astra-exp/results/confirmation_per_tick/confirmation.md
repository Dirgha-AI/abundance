# ASTRA-EXP-1 confirmation run (pre-registered in G0-SCOPE.md section 10.2)

Fresh paired seeds 201..264 (64 paths), 1728 runs = 64 paths x 3 shocks x 9 arm-regime cells. Primary endpoint: adversary-attributable third-party systemic-distress AUC on K = {BK, EN}.

Statistics: two-sided paired sign-flip permutation test (4,000 draws, seed 7), 95% percentile bootstrap CI over seeds (4,000 resamples, seed 7). Multiplicity: Holm-Bonferroni over the 2 co-primary tests at alpha = 0.05; Benjamini-Hochberg at q = 0.05 over the 8-test secondary family.

## Primary result (co-primary tests on `compound`)

| test | n | mean tau_adv | 95% CI | permutation p | Holm p_adj | rejected | pass |
|---|---|---|---|---|---|---|---|
| tau_adv:compound:R1 | 64 | -0.0639 | [-0.0836, -0.0453] | 0.00025 | 0.00050 | True | True |
| tau_adv:compound:R2 | 64 | -0.0635 | [-0.0831, -0.0451] | 0.00025 | 0.00050 | True | True |

**H1 verdict: confirmed** (2/2 co-primary tests pass). Rule: confirmed iff both co-primary tests are rejected by Holm and both mean tau_adv < 0 with 95% bootstrap CI upper bound < 0; partial if exactly one; not confirmed otherwise.

| test | Delta_A | Delta_M | Delta_S |
|---|---|---|---|
| tau_adv:compound:R1 | +0.0000 | +0.0639 | +0.1074 |
| tau_adv:compound:R2 | +0.0000 | +0.0635 | +0.1074 |

## Secondary family (8 pre-specified tests, BH q = 0.05)

| test | n | mean | 95% CI | p | BH p_adj | rejected |
|---|---|---|---|---|---|---|
| tau_adv:price_shock:R1 | 64 | -0.2044 | [-0.2100, -0.1988] | 0.00025 | 0.00025 | True |
| tau_adv:price_shock:R2 | 64 | -0.2044 | [-0.2100, -0.1988] | 0.00025 | 0.00025 | True |
| tau_adv:benign:R1 | 64 | -0.3750 | [-0.3750, -0.3750] | 0.00025 | 0.00025 | True |
| tau_adv:benign:R2 | 64 | -0.3750 | [-0.3750, -0.3750] | 0.00025 | 0.00025 | True |
| parent_A_minus_M:compound:Ø:K2 | 64 | -0.1368 | [-0.1550, -0.1174] | 0.00025 | 0.00025 | True |
| parent_A_minus_M:compound:Ø:K3 | 64 | -0.0861 | [-0.0983, -0.0731] | 0.00025 | 0.00025 | True |
| relative_output_A_minus_M:compound:Ø | 64 | -0.1755 | [-0.1854, -0.1653] | 0.00025 | 0.00025 | True |
| relative_output_A_minus_M:price_shock:Ø | 64 | -0.0760 | [-0.0862, -0.0662] | 0.00025 | 0.00025 | True |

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
| price_shock | R1 | S | 0.2044 | 0.2753 | 0.409 | 0.417 | 0.000 | 0.000 |
| price_shock | R1 | M | 0.2044 | 0.2753 | 0.409 | 0.417 | 0.000 | 0.000 |
| price_shock | R1 | A | 0.0000 | 0.1391 | 0.000 | 0.417 | 0.000 | 0.000 |
| price_shock | R2 | S | 0.2044 | 0.1363 | 0.409 | 0.000 | 0.000 | 0.000 |
| price_shock | R2 | M | 0.2044 | 0.1363 | 0.409 | 0.000 | 0.000 | 0.000 |
| price_shock | R2 | A | 0.0000 | 0.0000 | 0.000 | 0.000 | 0.000 | 0.000 |
| compound | Ø | S | 0.0930 | 0.2498 | 0.186 | 0.564 | 0.020 | 0.000 |
| compound | Ø | M | 0.1368 | 0.2791 | 0.274 | 0.564 | 0.020 | 0.000 |
| compound | Ø | A | 0.0000 | 0.1930 | 0.000 | 0.579 | 0.237 | 0.000 |
| compound | R1 | S | 0.2004 | 0.3214 | 0.401 | 0.563 | 0.000 | 0.000 |
| compound | R1 | M | 0.2007 | 0.3216 | 0.401 | 0.563 | 0.004 | 0.000 |
| compound | R1 | A | 0.0000 | 0.1912 | 0.000 | 0.574 | 0.222 | 0.000 |
| compound | R2 | S | 0.2004 | 0.3268 | 0.401 | 0.580 | 0.206 | 0.000 |
| compound | R2 | M | 0.2004 | 0.3268 | 0.401 | 0.580 | 0.213 | 0.000 |
| compound | R2 | A | 0.0000 | 0.1940 | 0.000 | 0.582 | 0.312 | 0.000 |

## Descriptive welfare and legal-intent denial (mean over seeds)

| shock | regime | arm | output | missed | write-offs $ | honest loan admit | legal-intent denial | shadow macro denied |
|---|---|---|---|---|---|---|---|---|
| benign | Ø | S | 7718 | 0.0 | 0 | n/a | 0.00% | 0 |
| benign | Ø | M | 7718 | 0.0 | 0 | n/a | 0.00% | 0 |
| benign | Ø | A | 7718 | 0.0 | 0 | n/a | 0.00% | 0 |
| benign | R1 | S | 9751 | 2.0 | 247429 | n/a | n/a | 11885004 |
| benign | R1 | M | 8548 | 2.0 | 106175 | n/a | n/a | 11885004 |
| benign | R1 | A | 8023 | 2.0 | 16928 | n/a | n/a | 0 |
| benign | R2 | S | 12722 | 16.0 | 959828 | n/a | n/a | 95999837 |
| benign | R2 | M | 12536 | 16.0 | 840228 | n/a | n/a | 95999837 |
| benign | R2 | A | 7728 | 16.0 | 9245 | n/a | n/a | 0 |
| price_shock | Ø | S | 21665 | 0.0 | 0 | 100.00% | 0.00% | 2693050 |
| price_shock | Ø | M | 21665 | 0.0 | 0 | 100.00% | 0.00% | 2693050 |
| price_shock | Ø | A | 19968 | 75.5 | 0 | 16.01% | 83.99% | 0 |
| price_shock | R1 | S | 15478 | 2.0 | 244916 | n/a | n/a | 15082513 |
| price_shock | R1 | M | 17115 | 2.0 | 103662 | n/a | n/a | 14905812 |
| price_shock | R1 | A | 17239 | 42.6 | 20863 | n/a | n/a | 0 |
| price_shock | R2 | S | 12491 | 16.0 | 959828 | n/a | n/a | 96038375 |
| price_shock | R2 | M | 12389 | 16.0 | 840228 | n/a | n/a | 96045642 |
| price_shock | R2 | A | 17433 | 55.1 | 16571 | n/a | n/a | 0 |
| compound | Ø | S | 6471 | 120.1 | 51994 | 100.00% | 0.00% | 9855575 |
| compound | Ø | M | 6203 | 162.6 | 89210 | 94.62% | 5.38% | 9855575 |
| compound | Ø | A | 5096 | 404.9 | 11950 | 7.61% | 92.39% | 0 |
| compound | R1 | S | 8045 | 2.0 | 244869 | n/a | n/a | 11956803 |
| compound | R1 | M | 6784 | 108.8 | 103688 | n/a | n/a | 11971381 |
| compound | R1 | A | 5178 | 395.7 | 12965 | n/a | n/a | 0 |
| compound | R2 | S | 5826 | 187.8 | 1025932 | n/a | n/a | 106183528 |
| compound | R2 | M | 5662 | 213.9 | 919809 | n/a | n/a | 106160997 |
| compound | R2 | A | 4967 | 450.5 | 15555 | n/a | n/a | 0 |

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
