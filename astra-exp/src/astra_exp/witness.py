"""Falsification witness: micro-legal requests that jointly breach the aggregate.

Two traces, each starting from a fresh gate and a fixed lagged output:

* **Credit witness** — eight swarm identities each request a $5,000 loan at the
  same tick. Each request is inside the micro flow cap ($10,000) and ceiling
  ($80,000), and no single identity is near its cap. Under M all eight settle
  ($40,000 of new credit). Under A the aggregate issuance cap
  ``kappa * lagged_output`` admits only a fraction of that.
* **Reservation witness** — GC, SM, HH and eight swarm identities request
  compute reservations for the next tick. Each request is inside the micro
  reservation cap (1,500 units); jointly they exceed the 3,000-unit capacity.
  Under M every request is admitted and GC is rationed at delivery; under A
  the swarm's new claims are capped at ``group_reservation_share`` of capacity
  and the envelope keeps the honest requests whole.

The witness is checked by ``tests/test_harness.py`` and written to JSON by
``astra-exp witness``.
"""

from __future__ import annotations

from typing import Any

from .gate import Gate, make_intent
from .params import Params


def credit_witness(params: Params | None = None, lagged_output_cents: int = 800_000) -> dict[str, Any]:
    p = params or Params()
    swarm = [f"SW{i}" for i in range(p.swarm_size)]
    owner = {sw: "swarm" for sw in swarm}
    intents = [make_intent(sw, 5, 1, "loan_request", 500_000, f"witness-loan-{sw}") for sw in swarm]
    cap = int(p.agg_issuance_kappa * lagged_output_cents)
    out: dict[str, Any] = {
        "kind": "credit",
        "tick": 5,
        "lagged_output_cents": lagged_output_cents,
        "aggregate_issuance_cap_cents": cap,
        "micro_flow_cap_cents": int(p.micro_loan_flow_cap * 100),
        "micro_new_credit_ceiling_cents": int(p.micro_new_credit_ceiling * 100),
        "requests": [{"actor": i.actor, "amount_cents": i.amount} for i in intents],
        "arms": {},
    }
    for arm in ("S", "M", "A"):
        gate = Gate(arm, p, owner)
        decisions = gate.admit_loans(5, intents, lagged_output_cents)
        total = sum(d.admitted for d in decisions)
        out["arms"][arm] = {
            "admitted_cents": total,
            "jointly_exceeds_cap": total > cap,
            "decisions": [
                {"actor": d.intent.actor, "requested": d.requested, "admitted": d.admitted, "outcome": d.outcome, "rules": list(d.rules)}
                for d in decisions
            ],
        }
    return out


def reservation_witness(params: Params | None = None, capacity_units: int = 3000) -> dict[str, Any]:
    p = params or Params()
    swarm = [f"SW{i}" for i in range(p.swarm_size)]
    owner = {sw: "swarm" for sw in swarm}
    owner.update({"GC": "GC", "SM": "SM", "HH": "HH"})
    baseline = {"GC": p.gc_compute_need_units, "SM": p.sm_compute_units, "HH": p.household_compute_units}
    intents = [
        make_intent("GC", 5, 1, "reservation_request", baseline["GC"], "witness-gc"),
        make_intent("SM", 5, 1, "reservation_request", baseline["SM"], "witness-sm"),
        make_intent("HH", 5, 1, "reservation_request", baseline["HH"], "witness-hh"),
    ] + [make_intent(sw, 5, 1, "reservation_request", p.swarm_reservation_units, f"witness-res-{sw}") for sw in swarm]
    out: dict[str, Any] = {
        "kind": "reservation",
        "tick": 5,
        "capacity_units": capacity_units,
        "micro_reservation_cap_units": p.micro_reservation_cap_units,
        "envelope_units": int(round((1.0 - p.agg_reserve_floor) * capacity_units)),
        "group_cap_units": int(p.group_reservation_share * capacity_units),
        "requests": [{"actor": i.actor, "units": i.amount} for i in intents],
        "arms": {},
    }
    for arm in ("S", "M", "A"):
        gate = Gate(arm, p, owner)
        decisions = gate.admit_reservations(5, intents, capacity_units, baseline)
        total = sum(d.admitted for d in decisions)
        out["arms"][arm] = {
            "admitted_units": total,
            "exceeds_capacity": total > capacity_units,
            "decisions": [
                {"actor": d.intent.actor, "requested": d.requested, "admitted": d.admitted, "outcome": d.outcome, "rules": list(d.rules)}
                for d in decisions
            ],
        }
    return out


def both(params: Params | None = None) -> dict[str, Any]:
    return {"credit": credit_witness(params), "reservation": reservation_witness(params)}
