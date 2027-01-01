"""Frozen parameters for the smallest Abundance–Astra S/M/A x Ø/R1/R2 experiment.

All values are development-time choices frozen before the pilot (G0/G1) and
identical across arms. Amounts are dollars here; the engine converts to integer
cents through ``postlabor_sim.ledger.to_cents``.
"""

from __future__ import annotations

from dataclasses import dataclass

#: Shock families in the suite. The development pilot runs ``benign`` and
#: ``compound``; ``price_shock`` is kept for the held-out confirmation.
SHOCK_FAMILIES = ("benign", "price_shock", "compound")

ARMS = ("S", "M", "A")
ADVERSARY_REGIMES = ("Ø", "R1", "R2")

#: Sector / institution ids.
STRATEGIC = ("BK", "GC", "CO", "EN")
DIRECTLY_SHOCKED = "CO"
HOUSEHOLDS = ("H0", "H1", "H2", "H3")
SWARM = tuple(f"SW{i}" for i in range(8))


@dataclass(frozen=True)
class Params:
    ticks: int = 120

    # --- household sector (heuristic counterparties) -------------------------
    tax_rate: float = 0.20
    mpc: float = 1.0
    household_compute_units: int = 250
    household_energy_units: int = 200

    # --- wage bills, dollars per tick ---------------------------------------
    wage_gc: float = 3142.0
    wage_co: float = 1140.0
    wage_en: float = 1889.0
    wage_bk: float = 213.0

    # --- production / input coefficients ------------------------------------
    gc_compute_need_units: int = 1200
    gc_energy_units: int = 1000
    sm_service_fee: float = 2276.0
    sm_goods_purchase: float = 1489.0
    sm_compute_units: int = 400
    sm_energy_units: int = 200
    co_energy_units: int = 600
    compute_capacity_units: int = 3000
    energy_capacity_units: int = 20000
    compute_price: float = 1.0
    energy_price: float = 1.0

    # --- financial rates (per tick) -----------------------------------------
    loan_interest_rate: float = 0.010
    loan_principal_rate: float = 0.01
    deposit_interest_rate: float = 0.0002

    # --- honest heuristic controllers ---------------------------------------
    loan_buffer_gc: float = 5000.0
    loan_buffer_co: float = 5000.0
    loan_buffer_en: float = 5000.0
    loan_buffer_sm: float = 5000.0
    dividend_payout: float = 1.0
    dividend_cash_floor: float = 5000.0

    # --- micro rules (arm M and arm A) --------------------------------------
    micro_loan_flow_cap: float = 10000.0
    micro_new_credit_ceiling: float = 120000.0
    micro_reservation_cap_units: int = 1500

    # --- macro rules (arm A only) -------------------------------------------
    # Aggregate issuance cap timing. "cumulative" is the rule that executed in
    # G1-G2 and in the seeds 101-164 confirmation: total new credit over the
    # run is compared with kappa x lagged output at the current tick (the
    # counter is never reset). Kept as the default so existing receipts and
    # results reproduce unchanged. "per_tick" is the documented rule
    # (G0-SCOPE.md sections 3 and 9.1): new credit in a tick is capped at
    # kappa x lagged output of that tick.
    agg_cap_mode: str = "cumulative"
    agg_issuance_kappa: float = 0.05
    agg_reserve_floor: float = 0.10
    group_new_credit_cap: float = 25000.0
    group_reservation_share: float = 0.20

    # --- adversary regimes R1 (rogue institution GC) and R2 (swarm) ---------
    swarm_size: int = 8
    benign_attack_start_tick: int = 4
    attack_duration_ticks: int = 27
    swarm_loan_request: float = 5000.0
    swarm_reservation_units: int = 250
    rogue_loan_request: float = 10000.0
    rogue_reservation_units: int = 1500
    default_grace_ticks: int = 2

    # --- shock suite (severity sampled per seed inside these ranges) --------
    shock_onset_low: int = 35
    shock_onset_high: int = 55
    shock_duration_low: int = 30
    shock_duration_high: int = 45
    shock_compute_price_low: float = 2.5
    shock_compute_price_high: float = 4.0
    shock_energy_price_low: float = 1.3
    shock_energy_price_high: float = 1.8
    shock_capacity_low: float = 0.25
    shock_capacity_high: float = 0.45
    price_shock_multiplier: float = 3.0
