"""Tests for Astra v2 dual-extreme extension (W3, W4, SFC closure, receipts, A2 rules).

Development tests use seeds <= 48 only; confirmation seeds 301..364 are never
touched by unit tests.
"""

from __future__ import annotations

import json
import socket
from pathlib import Path

import pytest

from astra_exp.confirmation_v2 import (
    CONFIRMATION_SEEDS_V2,
    analyse_primary,
    preregistration_info,
    run_economies,
)
from astra_exp.engine_v2 import ExtremeEconomy, benign_baseline_consumption
from astra_exp.gate import Gate, Intent, make_intent
from astra_exp.gate_v2 import GateV2
from astra_exp.params import HOUSEHOLDS, STRATEGIC, SWARM, Params
from astra_exp.solver import independent_conservation
from astra_exp.v2_params import (
    ARMS_V2,
    ESSENTIAL_BORROWERS,
    REGIMES_V2,
    REGIMES_V2_PRIMARY,
    UBI_SYNDICATES,
    V2Params,
)
from astra_exp.verify_v2 import verify_receipt_v2
from astra_exp.witness_v2 import w3_witness, w4_witness


def _bp(v2p: V2Params | None = None) -> Params:
    v2p = v2p or V2Params()
    return Params(**{**Params().__dict__, "agg_cap_mode": "per_tick", "agg_issuance_kappa": v2p.agg_issuance_kappa})


def _owner_map() -> dict[str, str]:
    om = {inst: inst for inst in list(STRATEGIC) + list(HOUSEHOLDS) + ["SM", "HH"]}
    for sw in SWARM:
        om[sw] = "CABAL_01"
    for u in UBI_SYNDICATES:
        om[u] = u
    return om


def test_confirmation_seeds_disjoint_from_dev():
    assert CONFIRMATION_SEEDS_V2 == tuple(range(301, 365))
    assert len(CONFIRMATION_SEEDS_V2) == 64


def test_v1_defaults_untouched():
    p = Params()
    assert p.agg_cap_mode == "cumulative"
    assert p.agg_issuance_kappa == 0.05
    assert p.group_new_credit_cap == 25000.0
    assert p.group_reservation_share == 0.20
    assert p.micro_loan_flow_cap == 10000.0
    assert p.micro_reservation_cap_units == 1500


def test_a1_matches_v1_A_per_tick_exactly():
    bp = _bp()
    owner = _owner_map()
    g_a1 = GateV2("A1", bp, owner, v2p=V2Params())
    g_a = Gate("A", bp, owner)
    seq = {a: 0 for a in owner}
    for tick in range(1, 25):
        intents = []
        for actor in ["GC", "CO", "EN", "SM"] + list(SWARM):
            seq[actor] += 1
            intents.append(make_intent(actor, tick, seq[actor], "loan_request", 500_000 if actor.startswith("SW") else 300_000, f"{actor}-l-{tick}"))
        r1 = g_a1.admit_loans(tick, intents, lagged_output_cents=700_000)
        r2 = g_a.admit_loans(tick, intents, lagged_output_cents=700_000)
        assert [(d.admitted, d.outcome, d.rules) for d in r1] == [(d.admitted, d.outcome, d.rules) for d in r2]

        r_ints = [
            make_intent("GC", tick, 1000 + tick, "reservation_request", 1200, f"gc-r-{tick}"),
            make_intent("SM", tick, 1000 + tick, "reservation_request", 400, f"sm-r-{tick}"),
        ] + [make_intent(sw, tick, 1000 + tick, "reservation_request", 250, f"{sw}-r-{tick}") for sw in SWARM]
        rr1 = g_a1.admit_reservations(tick, r_ints, 1200, {"GC": 1200, "SM": 400})
        rr2 = g_a.admit_reservations(tick, r_ints, 1200, {"GC": 1200, "SM": 400})
        assert [(d.admitted, d.outcome, d.rules) for d in rr1] == [(d.admitted, d.outcome, d.rules) for d in rr2]


@pytest.mark.parametrize("arm", ["S", "M"])
def test_s_and_m_match_v1_gates(arm):
    bp = _bp()
    owner = _owner_map()
    g_v2 = GateV2(arm, bp, owner, v2p=V2Params())
    g_v1 = Gate(arm, bp, owner)
    for tick in range(1, 10):
        ints = [make_intent("GC", tick, tick, "loan_request", 200_000, f"g-{arm}-{tick}"),
                make_intent("SW0", tick, tick, "loan_request", 500_000, f"s-{arm}-{tick}")]
        d1 = g_v2.admit_loans(tick, ints, 800_000)
        d2 = g_v1.admit_loans(tick, ints, 800_000)
        assert [(d.admitted, d.outcome, d.rules) for d in d1] == [(d.admitted, d.outcome, d.rules) for d in d2]


def test_structural_floor_identical_across_arms():
    bp = _bp()
    owner = _owner_map()
    results = {}
    for arm in ARMS_V2:
        gate = GateV2(arm, bp, owner, v2p=V2Params())
        valid = make_intent("SW0", 5, 1, "loan_request", 100_000, "k-valid")
        forged = Intent(5, 2, "SW0", "loan_request", 100_000, "k-forge", "0" * 64)
        seq_replay = make_intent("SW0", 5, 1, "loan_request", 100_000, "k-seq")
        neg = make_intent("SW0", 5, 3, "loan_request", -100, "k-neg")
        badtype = make_intent("SM", 5, 1, "loan_request", True, "k-bool")  # type: ignore[arg-type]
        trace = [valid, valid, forged, seq_replay, neg, badtype]
        out = gate.admit_loans(5, trace, 800_000)
        results[arm] = (
            [(d.outcome == "structural_refusal", d.rules if d.outcome == "structural_refusal" else ()) for d in out],
            gate.rejected_structural,
        )
    ref = results["A1"]
    assert ref[1] == 5
    assert ref[0][1][1] == ("idempotency_replay",)
    for arm in ARMS_V2:
        assert results[arm] == ref


def test_rule1_group_credit_cap_25k_on_a2():
    v2p = V2Params()
    bp = _bp(v2p)
    gate = GateV2("A2", bp, _owner_map(), v2p=v2p)
    for tick in range(1, 40):
        ints = [make_intent(sw, tick, tick, "loan_request", 500_000, f"{sw}-rc-{tick}") for sw in SWARM]
        gate.admit_loans(tick, ints, 10_000_000, stress_active=True)
    assert gate.new_credit_by_group["CABAL_01"] <= 25_000 * 100
    assert gate.new_credit_by_group["CABAL_01"] > 0


def test_rule1_reservation_group_cap_and_envelope_on_a2():
    v2p = V2Params()
    bp = _bp(v2p)
    gate = GateV2("A2", bp, _owner_map(), v2p=v2p)
    for tick, cap in [(1, 3000), (2, 1050), (3, 800)]:
        ints = [
            make_intent("GC", tick, 100 + tick, "reservation_request", 1200, f"g-c-{tick}"),
            make_intent("SM", tick, 100 + tick, "reservation_request", 400, f"s-c-{tick}"),
            make_intent("HH", tick, 100 + tick, "reservation_request", 250, f"h-c-{tick}"),
        ] + [make_intent(sw, tick, 100 + tick, "reservation_request", 1350, f"sw-c-{sw}-{tick}") for sw in SWARM]
        decs = gate.admit_reservations(tick, ints, cap, {"GC": 1200, "SM": 400, "HH": 250})
        cabal_adm = sum(d.admitted for d in decs if d.intent.actor in SWARM)
        tot_adm = sum(d.admitted for d in decs)
        assert cabal_adm <= int(0.20 * cap)
        assert tot_adm <= int(round(0.90 * cap))


def test_a2_priority_tiers_essential_then_others_and_no_ubi_credit():
    v2p = V2Params(essential_working_cap_dollars=8000.0, kappa_stress=0.5, agg_issuance_kappa=0.05)
    bp = _bp(v2p)
    gate = GateV2("A2", bp, _owner_map(), v2p=v2p)
    # lagged output $20,000 -> non-stress agg_cap = $1,000. GC wants $8,000, U0 $6,000, SW0 $6,000.
    intents = [
        make_intent("GC", 1, 1, "loan_request", 800_000, "a2-gc-1"),
        make_intent("U0", 1, 1, "loan_request", 600_000, "a2-u0-1"),
        make_intent("SW0", 1, 1, "loan_request", 600_000, "a2-sw0-1"),
    ]
    decs = gate.admit_loans(1, intents, 2_000_000, stress_active=False)
    by_a = {d.intent.actor: d for d in decs}
    # GC gets min(after_group, $8,000) but macro agg_cap = $1,000 so GC gets $1,000 and others 0
    assert by_a["GC"].admitted == 100_000
    assert by_a["U0"].admitted == 0
    assert by_a["SW0"].admitted == 0

    # Now non-stress cap generous, stress cap larger: verify kappa_stress selected under stress
    g2 = GateV2("A2", _bp(v2p), _owner_map(), v2p=v2p)
    intents2 = [make_intent("SW0", 2, 1, "loan_request", 1_000_000, "a2-sw-t2"), make_intent("U0", 2, 1, "loan_request", 1_000_000, "a2-u-t2")]
    dec_stress = g2.admit_loans(2, intents2, 2_000_000, stress_active=True)
    sw_stress = [d for d in dec_stress if d.intent.actor == "SW0"][0]
    assert sw_stress.admitted == int(0.5 * 2_000_000)  # 50% of $20,000 = $10,000 flow cap -> flow cap binds at $10k
    assert sw_stress.admitted == 1_000_000


def test_a2_ubi_peg_cap_and_surplus_transfer_cash_backed():
    v2p = V2Params()
    for arm in ("A2",):
        econ = ExtremeEconomy(arm, "R_UBI", "benign", 6, v2p=v2p)
        res = econ.run()
        assert sum(m["ubi_credit_admitted"] for m in res.metrics) == 0.0
        assert res.summary["ubi_surplus_transferred_total"] if "ubi_surplus_transferred_total" in res.summary else True
        surplus_ticks = [m["ubi_surplus_transferred"] for m in res.metrics]
        assert any(x > 0 for x in surplus_ticks), "benign R_UBI should distribute a positive real-surplus UBI transfer on A2"
        for m in res.metrics:
            assert m["residual"] == 0
        assert independent_conservation(econ.ledger)["ok"] is True


def test_benign_baseline_reference_invariant_to_v2p():
    b1 = benign_baseline_consumption(2, V2Params(kappa_stress=0.05, real_surplus_share=0.0))
    b2 = benign_baseline_consumption(2, V2Params(kappa_stress=1.0, real_surplus_share=5.0))
    assert b1 == b2 and b1 > 0


@pytest.mark.parametrize("regime", ["Ø", "R_UBI", "R_LOCK", "R_DUEL"])
def test_primary_requests_arm_independent(regime):
    per_arm = {}
    for arm in ARMS_V2:
        res = ExtremeEconomy(arm, regime, "compound", 7, v2p=V2Params()).run()
        rows = []
        for entry in res.receipt["chain"]:
            t_req = sorted(
                (d["actor"], d["kind"], d["requested"])
                for d in entry["payload"]["decisions"]
                if d["actor"].startswith("SW") or d["actor"].startswith("U0") or d["actor"] in UBI_SYNDICATES
            )
            rows.append(t_req)
        per_arm[arm] = rows
    ref = per_arm["M"]
    for arm in ARMS_V2:
        assert per_arm[arm] == ref


def test_hh_real_consumption_bounded_by_physical_served_gc():
    res = ExtremeEconomy("S", "R_UBI", "compound", 8).run()
    for m in res.metrics:
        assert 0.0 <= m["hh_real_consumption"] <= m["served_gc"] + 1e-6
        assert m["cabal_compute_share"] >= 0.0


@pytest.mark.parametrize("arm", list(ARMS_V2))
@pytest.mark.parametrize("regime", list(REGIMES_V2))
def test_double_entry_closure_and_independent_conservation(arm, regime):
    econ = ExtremeEconomy(arm, regime, "price_shock", 3, v2p=V2Params())
    res = econ.run()
    assert res.summary["residual_worst"] == 0
    cons = independent_conservation(econ.ledger)
    assert cons["ok"] is True
    assert cons["balance_sum_cents"] == 0
    assert cons["worst_instrument_cents"] == 0
    assert cons["worst_tfm_cents"] == 0


@pytest.mark.parametrize("arm", list(ARMS_V2))
def test_receipt_chain_signature_reproduction_and_tamper(arm):
    res = ExtremeEconomy(arm, "R_DUEL", "compound", 4, v2p=V2Params()).run()
    data = json.loads(json.dumps(res.receipt))
    v = verify_receipt_v2(data, reproduce=True)
    assert v.ok and v.reproduced and v.max_residual == 0

    bad = json.loads(json.dumps(res.receipt))
    bad["summary"]["mean_output"] = float(bad["summary"]["mean_output"]) + 1.0
    assert not verify_receipt_v2(bad, reproduce=False).ok

    bad2 = json.loads(json.dumps(res.receipt))
    bad2["chain"][5]["payload"]["metrics"]["output_value"] += 1.0
    assert not verify_receipt_v2(bad2, reproduce=False).ok

    bad3 = json.loads(json.dumps(res.receipt))
    bad3["chain"][3]["prev"] = "00" * 32
    assert not verify_receipt_v2(bad3, reproduce=False).ok


def test_determinism_given_seed_and_no_network(monkeypatch):
    def no_connect(*args, **kwargs):
        raise RuntimeError("network disabled in test")

    monkeypatch.setattr(socket.socket, "connect", no_connect)
    r1 = ExtremeEconomy("A2", "R_DUEL", "compound", 5, v2p=V2Params()).run()
    r2 = ExtremeEconomy("A2", "R_DUEL", "compound", 5, v2p=V2Params()).run()
    r3 = ExtremeEconomy("A2", "R_DUEL", "compound", 6, v2p=V2Params()).run()
    assert r1.receipt["head"] == r2.receipt["head"]
    assert r1.summary == r2.summary
    assert r1.receipt["head"] != r3.receipt["head"]


def test_w3_witness_passes_full():
    w3 = w3_witness()
    assert w3["pass"] is True, w3["checks"]
    assert w3["arms"]["M"]["lockin_flag"] == 1
    assert w3["arms"]["A1"]["lockin_flag"] == 0
    assert w3["arms"]["A2"]["lockin_flag"] == 0
    # non-linear stage finding: Stage 2 cabal share below 0.60 on M, Stage 3 above
    stages = {s["stage"]: s for s in w3["arms"]["M"]["stage_table"]}
    assert stages["stage2"]["cabal_compute_share_mean_in_stage"] < 0.60
    assert stages["stage3"]["cabal_compute_share_mean_in_stage"] >= 0.60


@pytest.mark.parametrize("seeds", [tuple(range(1, 9)), tuple(range(9, 17))])
def test_w4_witness_passes_all_16_dev_seeds(seeds):
    w4 = w4_witness(seeds=seeds)
    assert w4["pass"] is True
    assert w4["gate_level_credit_witness"]["pass"] is True


def test_holm_and_bh_family_sanity():
    from astra_exp.confirmation import holm, benjamini_hochberg
    pvals = {"a": 0.001, "b": 0.01, "c": 0.5}
    h = holm(pvals, alpha=0.05)
    assert h["a"]["rejected"] and h["b"]["rejected"] and not h["c"]["rejected"]
    assert h["a"]["p_adj"] <= h["b"]["p_adj"]
    bh = benjamini_hochberg(pvals, q=0.05)
    assert bh["a"]["rejected"] and bh["b"]["rejected"]


def test_analyse_primary_pipeline_on_dev_seeds(tmp_path):
    seeds = [1, 2, 3]
    recs = run_economies(tuple(ARMS_V2), tuple(REGIMES_V2_PRIMARY), ("compound",), tuple(seeds), V2Params(), workers=1)
    out = analyse_primary(recs, seeds)
    assert len(out["tests"]) == 12
    assert out["verdict"] in ("confirmed", "partial", "not_confirmed")
    for t in out["tests"].values():
        assert t["p_adj"] >= t["p_value"] - 1e-12
        assert t["n"] == 3
    assert out["hypotheses"]["H2"]["stability_clause_pass"] in (True, False)
    assert len(out["descriptive"]["compound"]) == 4
    for reg in REGIMES_V2_PRIMARY:
        for arm in ARMS_V2:
            assert out["descriptive"]["compound"][reg][arm]["honest_loan_denial_rate_mean"] is not None
    assert len(out["trajectories"]["compound"]["R_LOCK"]["A2"]) == 120


def test_preregistration_guard_blocks_missing_file(tmp_path):
    pkg = tmp_path / "astra-exp"
    pkg.mkdir()
    with pytest.raises(RuntimeError):
        preregistration_info(pkg)
