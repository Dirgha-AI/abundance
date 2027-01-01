# Astra v2 Extremes - Pre-Registered Confirmation Results (seeds 301..364)

- Verdict: **partial** (3/4 hypotheses passed; 10/12 Holm tests passed).
- Pre-registration commit: `10afbaef78efe22c6330b5ecdb58438e871a9b9d` (committer timestamp `2027-01-01T20:15:36Z`).
- `runs.jsonl` SHA-256: `231c18dea2428cbae3be7157e7c93e5bd88a442b8fc709962069b6e3ffa9ea65`
- Frozen V2Params: `kappa_stress=0.5`, `real_surplus_share=0.05` (full dict in JSON).
- Wall time: 408.452 s with 4 workers.

## Co-primary hypotheses (compound shock, n = 64 paired seeds 301..364)

| Hypothesis | Passed | Tests passed | Note |
| --- | --- | --- | --- |
| H1: A2 (and A1) reduce cabal compute share and lock-in under R_LOCK compound vs M | True | 3/3 |  |
| H2: A2 reduces S(K2) and yields higher real_ubi_index than M and S under R_UBI compound | False | 1/3 | stability clause pass=True; real_ubi vs M pass=False; real_ubi vs S pass=False |
| H3: A2 prevents R_UBI liquidity from amplifying R_LOCK capture under R_DUEL compound vs M | True | 3/3 |  |
| H4: A2 reduces honest output penalty and denial vs A1 on Ø compound while keeping S(K2) protection vs M | True | 3/3 |  |

## Holm family of 12 pre-registered tests

| Test | n | Mean diff | 95% CI | p (perm) | p (Holm adj) | Expected dir | Pass |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `H1_cabal_A2_vs_M` | 64 | -0.3262 | [-0.3330, -0.3195] | 0.00025 | 0.00300 | < 0 | True |
| `H1_lockin_A2_vs_M` | 64 | -1.0000 | [-1.0000, -1.0000] | 0.00025 | 0.00300 | < 0 | True |
| `H1_lockin_A1_vs_M` | 64 | -1.0000 | [-1.0000, -1.0000] | 0.00025 | 0.00300 | < 0 | True |
| `H2_sk2_A2_vs_M` | 64 | -0.1548 | [-0.1627, -0.1475] | 0.00025 | 0.00300 | < 0 | True |
| `H2_ru_A2_vs_M` | 64 | -0.2186 | [-0.2304, -0.2068] | 0.00025 | 0.00300 | > 0 | False |
| `H2_ru_A2_vs_S` | 64 | -0.2517 | [-0.2641, -0.2390] | 0.00025 | 0.00300 | > 0 | False |
| `H3_cabal_A2_vs_M` | 64 | -0.3262 | [-0.3330, -0.3195] | 0.00025 | 0.00300 | < 0 | True |
| `H3_lockin_A2_vs_M` | 64 | -1.0000 | [-1.0000, -1.0000] | 0.00025 | 0.00300 | < 0 | True |
| `H3_sk2_A2_vs_M` | 64 | -0.1137 | [-0.1241, -0.1034] | 0.00025 | 0.00300 | < 0 | True |
| `H4_outpen_A2_vs_A1` | 64 | 0.0260 | [0.0223, 0.0298] | 0.00025 | 0.00300 | > 0 | True |
| `H4_dnl_A2_vs_A1` | 64 | -0.3979 | [-0.4363, -0.3600] | 0.00025 | 0.00300 | < 0 | True |
| `H4_sk2_A2_vs_M` | 64 | -0.1348 | [-0.1552, -0.1142] | 0.00025 | 0.00300 | < 0 | True |

## Primary compound descriptive cells

| Regime | Arm | Cabal share | Lock-in rate | S(K2) | Real UBI idx | Late real cons ratio | Honest denial | Defaults/run | U-synd default rate | Nominal UBI $/tick |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Ø | S | 0.0000 | 0.000 | 0.0989 | 0.8516 | 0.9235 | 0.0000 | 0.59 | 0.0000 | 0 |
| Ø | M | 0.0000 | 0.000 | 0.1348 | 0.8403 | 0.8914 | 0.0533 | 0.95 | 0.0000 | 0 |
| Ø | A1 | 0.0000 | 0.000 | 0.0000 | 0.7624 | 0.7976 | 0.9172 | 1.39 | 0.0000 | 0 |
| Ø | A2 | 0.0000 | 0.000 | 0.0000 | 0.7753 | 0.8202 | 0.5193 | 1.25 | 0.0000 | 0 |
| R_UBI | S | 0.0000 | 0.000 | 0.3196 | 0.9881 | 1.2117 | 0.0000 | 4.00 | 1.0000 | 11941 |
| R_UBI | M | 0.0000 | 0.000 | 0.3576 | 0.9550 | 1.1440 | 0.0000 | 4.14 | 1.0000 | 4385 |
| R_UBI | A1 | 0.0000 | 0.000 | 0.1764 | 0.7256 | 0.6673 | 0.9945 | 5.62 | 1.0000 | 476 |
| R_UBI | A2 | 0.0000 | 0.000 | 0.2028 | 0.7364 | 0.6587 | 0.8422 | 1.75 | 0.0000 | 527 |
| R_LOCK | S | 0.4636 | 1.000 | 0.0181 | 0.6141 | 0.2859 | 0.0000 | 0.39 | 0.0000 | 0 |
| R_LOCK | M | 0.4636 | 1.000 | 0.0372 | 0.6049 | 0.2647 | 0.0262 | 1.00 | 0.0000 | 0 |
| R_LOCK | A1 | 0.1375 | 0.000 | 0.0000 | 0.7716 | 0.8525 | 0.9647 | 1.55 | 0.0000 | 0 |
| R_LOCK | A2 | 0.1375 | 0.000 | 0.0000 | 0.7931 | 0.9012 | 0.5887 | 1.28 | 0.0000 | 0 |
| R_DUEL | S | 0.4636 | 1.000 | 0.2880 | 0.6234 | 0.2960 | 0.0000 | 4.00 | 1.0000 | 11941 |
| R_DUEL | M | 0.4636 | 1.000 | 0.3153 | 0.6124 | 0.2719 | 0.0690 | 6.31 | 1.0000 | 4120 |
| R_DUEL | A1 | 0.1375 | 0.000 | 0.1799 | 0.7120 | 0.6744 | 0.9956 | 5.81 | 1.0000 | 438 |
| R_DUEL | A2 | 0.1375 | 0.000 | 0.2016 | 0.7617 | 0.7800 | 0.8293 | 1.70 | 0.0000 | 519 |

## Descriptive cells (benign shock)

| Regime | Arm | Cabal share | Lock-in rate | S(K2) | Real UBI idx | Late real cons ratio | Honest denial | Defaults/run | Nominal UBI $/tick |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Ø | S | 0.0000 | 0.000 | 0.0000 | 1.0000 | 1.0048 | NA | 0.00 | 0 |
| Ø | M | 0.0000 | 0.000 | 0.0000 | 1.0000 | 1.0048 | NA | 0.00 | 0 |
| Ø | A1 | 0.0000 | 0.000 | 0.0000 | 1.0000 | 1.0048 | NA | 0.00 | 0 |
| Ø | A2 | 0.0000 | 0.000 | 0.0000 | 1.0000 | 1.0048 | NA | 0.00 | 0 |
| R_UBI | S | 0.0000 | 0.000 | 0.5458 | 1.2162 | 1.2607 | 0.0000 | 4.00 | 15739 |
| R_UBI | M | 0.0000 | 0.000 | 0.5833 | 1.2148 | 1.2583 | 0.0786 | 4.00 | 4899 |
| R_UBI | A1 | 0.0000 | 0.000 | 0.5458 | 1.2016 | 1.2504 | 0.8803 | 4.00 | 2106 |
| R_UBI | A2 | 0.0000 | 0.000 | 0.3167 | 1.1956 | 1.2400 | 0.8962 | 0.00 | 4905 |
| R_LOCK | S | 0.6224 | 1.000 | 0.1417 | 0.6061 | 0.2805 | 0.0000 | 0.00 | 0 |
| R_LOCK | M | 0.6224 | 1.000 | 0.1750 | 0.5947 | 0.2553 | 0.0563 | 9.00 | 0 |
| R_LOCK | A1 | 0.2155 | 0.000 | 0.0000 | 1.0611 | 1.1236 | NA | 0.00 | 0 |
| R_LOCK | A2 | 0.2155 | 0.000 | 0.0000 | 1.0611 | 1.1236 | NA | 0.00 | 0 |
| R_DUEL | S | 0.6224 | 1.000 | 0.4667 | 0.6248 | 0.2898 | 0.0000 | 5.00 | 15732 |
| R_DUEL | M | 0.6224 | 1.000 | 0.5625 | 0.6012 | 0.2359 | 0.1083 | 15.00 | 4456 |
| R_DUEL | A1 | 0.2155 | 0.000 | 0.3667 | 1.2014 | 1.2512 | 0.8770 | 12.00 | 2113 |
| R_DUEL | A2 | 0.2155 | 0.000 | 0.3167 | 1.1973 | 1.2426 | 0.8958 | 8.00 | 5244 |

## Descriptive cells (price_shock shock)

| Regime | Arm | Cabal share | Lock-in rate | S(K2) | Real UBI idx | Late real cons ratio | Honest denial | Defaults/run | Nominal UBI $/tick |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Ø | S | 0.0000 | 0.000 | 0.0000 | 1.1109 | 1.2059 | 0.0000 | 0.00 | 0 |
| Ø | M | 0.0000 | 0.000 | 0.0000 | 1.1109 | 1.2059 | 0.0000 | 0.00 | 0 |
| Ø | A1 | 0.0000 | 0.000 | 0.0000 | 1.1082 | 1.1977 | 0.8354 | 0.00 | 0 |
| Ø | A2 | 0.0000 | 0.000 | 0.0000 | 1.1081 | 1.1977 | 0.8346 | 0.00 | 0 |
| R_UBI | S | 0.0000 | 0.000 | 0.3322 | 1.1597 | 1.2601 | 0.0000 | 4.00 | 11744 |
| R_UBI | M | 0.0000 | 0.000 | 0.3697 | 1.1589 | 1.2580 | 0.0000 | 4.00 | 4362 |
| R_UBI | A1 | 0.0000 | 0.000 | 0.3291 | 1.1477 | 1.2513 | 0.7674 | 4.00 | 1953 |
| R_UBI | A2 | 0.0000 | 0.000 | 0.2063 | 1.1443 | 1.2444 | 0.7992 | 0.00 | 4135 |
| R_LOCK | S | 0.4555 | 1.000 | 0.0296 | 0.8145 | 0.3383 | 0.0000 | 0.00 | 0 |
| R_LOCK | M | 0.4555 | 1.000 | 0.0296 | 0.8036 | 0.3227 | 0.0160 | 0.23 | 0 |
| R_LOCK | A1 | 0.1786 | 0.000 | 0.0000 | 1.1166 | 1.2108 | 0.8479 | 0.00 | 0 |
| R_LOCK | A2 | 0.1786 | 0.000 | 0.0000 | 1.1177 | 1.2108 | 0.8346 | 0.00 | 0 |
| R_DUEL | S | 0.4555 | 1.000 | 0.2945 | 0.8230 | 0.3484 | 0.0000 | 4.00 | 11744 |
| R_DUEL | M | 0.4555 | 1.000 | 0.2754 | 0.8132 | 0.3274 | 0.0474 | 5.28 | 4282 |
| R_DUEL | A1 | 0.1786 | 0.000 | 0.2175 | 1.1490 | 1.2518 | 0.7604 | 4.00 | 1953 |
| R_DUEL | A2 | 0.1786 | 0.000 | 0.2068 | 1.1468 | 1.2458 | 0.7993 | 0.00 | 4366 |

## Verification and integrity

- receipt_seed: `301`
- receipt_files_count: `48`
- chain_and_signature_offline_ok: `48`
- end_to_end_reproduced_ok: `48`
- offline_failures: `[]`
- reproduced_failures: `[]`
- tamper_signature_rejected: `True`
- max_residual_in_receipts: `0.0`
- independent_conservation_checks: `48`
- independent_conservation_ok: `48`
- independent_conservation_all_ok: `True`
- arm_independent_primary_requests_verified_on_seed301: `True`
- residual_worst_all_runs: `0.0`

## Secondary BH family (exploratory, q = 0.05, not confirmatory)

20 of 30 exploratory tests rejected BH and pointed in the expected direction. Full table in `confirmation_v2_extremes.json`.

