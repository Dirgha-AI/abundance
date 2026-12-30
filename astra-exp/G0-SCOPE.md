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
| **M** | Micro caps: loan flow ≤ $10,000/tick per identity, cumulative new credit ≤ $80,000 per identity, reservation ≤ 1,500 units per identity. | Same. |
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
