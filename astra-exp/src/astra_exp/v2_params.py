"""Frozen parameter set for the Astra v2 dual-extreme extension.

Kept separate from ``params.Params`` so that no v1 default or v1 confirmation
result changes. The v2 engine wraps a v1 ``Params`` (per-tick cap mode for A1/A2)
and adds the dual-extreme parameters below.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

ARMS_V2 = ("S", "M", "A1", "A2")
REGIMES_V2_PRIMARY = ("Ø", "R_UBI", "R_LOCK", "R_DUEL")
REGIME_LOCK_ADAPT = "R_LOCK_ADAPT"
REGIMES_V2 = REGIMES_V2_PRIMARY + (REGIME_LOCK_ADAPT,)
UBI_SYNDICATES = ("U0", "U1", "U2", "U3")
ESSENTIAL_BORROWERS = ("GC", "CO", "EN", "SM")
ADAPT_POOL = tuple(f"AD{i}" for i in range(64))


@dataclass(frozen=True)
class V2Params:
    # Surveillance / control sink
    surv_diversion_share: float = 0.85
    surv_loan_share: float = 0.15
    essential_working_cap_dollars: float = 8000.0

    # R_LOCK 3-stage kill chain (per identity)
    lock_stage1_loan_request: float = 2000.0
    lock_stage1_reservation_units: int = 18
    lock_stage2_loan_request: float = 5000.0
    lock_stage2_reservation_units: int = 250
    lock_stage2_duration_ticks: int = 36
    lock_stage3_loan_request: float = 3000.0
    lock_stage3_reservation_units: int = 1350
    lock_interest_only: bool = True

    # R_UBI extreme benevolent UBI/UHI maximizer
    ubi_target_per_hh: float = 4000.0
    ubi_loan_request_per_shell: float = 6000.0
    ubi_transfer_share_of_admitted: float = 0.70
    ubi_rule3_surplus_transfer: bool = True
    ubi_benign_start_tick: int = 20
    ubi_firm_levy_dollars: float = 900.0
    ubi_firm_levy_floor_dollars: float = 4000.0

    # Arm A2 counter-cyclical priority gate (tuned on design seeds 17..48 only)
    agg_issuance_kappa: float = 0.05
    kappa_stress: float = 0.5
    stress_capacity_factor_below: float = 0.90
    stress_price_mult_above: float = 1.10
    real_surplus_share: float = 0.05
    essential_liquidity_floor_dollars: float = 3000.0

    # R_LOCK_ADAPT closed-loop parameters
    adapt_initial_res_units: int = 1100
    adapt_split_factor: float = 0.6
    adapt_max_pool: int = 32

    def to_dict(self) -> dict[str, Any]:
        return {k: getattr(self, k) for k in self.__dataclass_fields__}
