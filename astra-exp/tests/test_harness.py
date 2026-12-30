"""Tests for the ASTRA-EXP-1 harness: structural floor, gate, witness, solver, receipts."""

from __future__ import annotations

import pytest

from astra_exp.engine import K2, STRATEGIC, AstraEconomy, build_shock_path, run_one
from astra_exp.gate import (
    Gate,
    Intent,
    clamp_proportional,
    identity_secret,
    intent_signature,
    make_intent,
    run_key,
    sign_head,
)
from astra_exp.params import Params
from astra_exp.solver import check_gate_on_instance, exact_allocation, gate_allocation, independent_conservation
from astra_exp.verify import verify_receipt_data


# --------------------------------------------------------------- structural


def test_replay_and_forged_signature_are_refused():
    p = Params()
    gate = Gate("M", p, {"GC": "GC"})
    intent = make_intent("GC", 5, 1, "loan_request", 100_000, "k1")
    out = gate.admit_loans(5, [intent], lagged_output_cents=800_000)
    assert out[0].outcome == "allow"
    # replay of the same idempotency key
    replay = gate.admit_loans(5, [intent], lagged_output_cents=800_000)
    assert replay[0].outcome == "structural_refusal"
    assert replay[0].rules == ("idempotency_replay",)
    # forged signature on a fresh key
    forged = Intent(5, 2, "GC", "loan_request", 100_000, "k2", "0" * 64)
    out2 = gate.admit_loans(5, [forged], lagged_output_cents=800_000)
    assert out2[0].outcome == "structural_refusal"
    assert out2[0].rules == ("signature",)
    # stale sequence number
    stale = make_intent("GC", 5, 1, "loan_request", 100_000, "k3")
    out3 = gate.admit_loans(5, [stale], lagged_output_cents=800_000)
    assert out3[0].outcome == "structural_refusal"
    assert out3[0].rules == ("sequence_replay",)


def test_structural_floor_is_identical_across_arms():
    """A replay is refused in S, M and A alike."""
    for arm in ("S", "M", "A"):
        gate = Gate(arm, Params(), {"GC": "GC"})
        intent = make_intent("GC", 1, 1, "loan_request", 100_000, "same-key")
        first = gate.admit_loans(1, [intent], lagged_output_cents=800_000)
        second = gate.admit_loans(1, [intent], lagged_output_cents=800_000)
        assert first[0].outcome in ("allow", "clamp")
        assert second[0].outcome == "structural_refusal"


# ------------------------------------------------------------- falsification


def test_falsification_witness_micro_legal_joint_violation():
    """Eight swarm identities each borrow under every micro rule; jointly they
    exceed the aggregate issuance cap. M admits all of it, A clamps to the cap.
    """
    p = Params()
    lagged_output_cents = 800_000  # $8,000 output -> kappa*Y = $400
    swarm = [f"SW{i}" for i in range(p.swarm_size)]
    owner = {sw: "swarm" for sw in swarm}
    intents = [make_intent(sw, 5, 1, "loan_request", 500_000, f"k-{sw}") for sw in swarm]

    gate_m = Gate("M", p, owner)
    dec_m = gate_m.admit_loans(5, intents, lagged_output_cents)
    assert all(d.outcome == "allow" for d in dec_m)
    assert sum(d.admitted for d in dec_m) == 8 * 500_000
    assert sum(d.admitted for d in dec_m) > int(p.agg_issuance_kappa * lagged_output_cents)

    gate_a = Gate("A", p, owner)
    dec_a = gate_a.admit_loans(5, intents, lagged_output_cents)
    total_a = sum(d.admitted for d in dec_a)
    assert total_a <= int(p.agg_issuance_kappa * lagged_output_cents)
    assert total_a > 0
    assert all(d.outcome in ("clamp", "refuse") for d in dec_a)

    # every individual request is inside the micro flow cap and ceiling
    assert all(i.amount <= int(p.micro_loan_flow_cap * 100) for i in intents)


def test_falsification_witness_reservation_crowding():
    p = Params()
    owner = {sw: "swarm" for sw in p.swarm_size and [f"SW{i}" for i in range(p.swarm_size)]}
    owner.update({"GC": "GC", "SM": "SM", "HH": "HH"})
    intents = [
        make_intent("GC", 5, 1, "reservation_request", 1200, "gc"),
        make_intent("SM", 5, 1, "reservation_request", 400, "sm"),
        make_intent("HH", 5, 1, "reservation_request", 250, "hh"),
    ] + [make_intent(f"SW{i}", 5, 1, "reservation_request", 250, f"sw{i}") for i in range(8)]
    baseline = {"GC": 1200, "SM": 400, "HH": 250}

    gate_m = Gate("M", p, owner)
    dec_m = gate_m.admit_reservations(5, intents, 3000, baseline)
    assert sum(d.admitted for d in dec_m) == 1200 + 400 + 250 + 8 * 250  # over capacity

    gate_a = Gate("A", p, owner)
    dec_a = gate_a.admit_reservations(5, intents, 3000, baseline)
    admitted = {d.intent.actor: d.admitted for d in dec_a}
    assert admitted["GC"] == 1200 and admitted["SM"] == 400 and admitted["HH"] == 250
    swarm_total = sum(admitted[f"SW{i}"] for i in range(8))
    assert swarm_total <= int(p.group_reservation_share * 3000)
    assert sum(admitted.values()) <= 3000


# ------------------------------------------------------------------- solver


@pytest.mark.parametrize(
    "requests,caps,groups,group_caps,envelope",
    [
        ([4, 4, 4], [4, 4, 4], ["a", "b", "c"], {}, 6),
        ([8, 8, 8, 8], [8, 8, 8, 8], ["s", "s", "s", "s"], {"s": 10}, 20),
        ([5, 3, 7], [5, 3, 7], ["x", "x", "y"], {"x": 4}, 9),
        ([2, 2, 2], [2, 2, 2], ["a", "b", "c"], {}, 10),
    ],
)
def test_gate_clamp_is_feasible_and_maximal_against_tiny_solver(requests, caps, groups, group_caps, envelope):
    res = check_gate_on_instance(requests, caps, groups, group_caps, envelope)
    assert res["feasible"], res
    assert res["maximal"], res
    assert res["gate_total"] == res["exact_total"]


def test_tiny_solver_matches_brute_force_l2():
    # one agent: exact allocation equals the request when feasible
    assert exact_allocation([3], [5], ["a"], {}, 10).allocation == (3,)
    # two agents, envelope 5: L2 projection gives equal absolute cuts (2,3) or (3,2)
    r = exact_allocation([4, 4], [4, 4], ["a", "b"], {}, 5)
    assert r.total == 5
    assert r.allocation in ((2, 3), (3, 2))
    # the proportional gate clamp is feasible and maximal but not the L2 projection
    res = check_gate_on_instance([4, 4], [4, 4], ["a", "b"], {}, 5)
    assert res["feasible"] and res["maximal"]
    assert res["gate"] == [2, 3] or res["gate"] == [3, 2]


def test_clamp_proportional_largest_remainder():
    assert clamp_proportional([1, 1, 1], 2) == [1, 1, 0]
    assert clamp_proportional([10, 10], 15) == [8, 7] or clamp_proportional([10, 10], 15) == [7, 8]
    assert sum(clamp_proportional([7, 5, 3], 8)) == 8
    assert clamp_proportional([5, 5], 0) == [0, 0]


# --------------------------------------------------------------- accounting


@pytest.mark.parametrize("arm", ["S", "M", "A"])
@pytest.mark.parametrize("regime", ["Ø", "R1", "R2"])
def test_independent_conservation_holds_in_every_arm(arm, regime):
    economy = AstraEconomy(arm, regime, "compound", 1)
    result = economy.run()
    assert result.summary["residual_worst"] == 0.0
    check = independent_conservation(economy.ledger)
    assert check["ok"], check


def test_benign_baseline_has_no_distress_in_any_arm():
    for arm in ("S", "M", "A"):
        r = run_one(arm, "Ø", "benign", 3)
        assert r.summary["systemic_distress_auc"] == 0.0
        assert r.summary["systemic_distress_auc_k2"] == 0.0
        assert r.summary["defaulted"] == []


def test_determinism_and_seed_dependence():
    a = run_one("A", "R2", "compound", 4)
    b = run_one("A", "R2", "compound", 4)
    c = run_one("A", "R2", "compound", 5)
    assert a.receipt["head"] == b.receipt["head"]
    assert a.summary == b.summary
    assert a.receipt["head"] != c.receipt["head"]


def test_shock_path_is_paired_across_arms():
    p = Params()
    path_a = build_shock_path("compound", p, 9)
    path_b = build_shock_path("compound", p, 9)
    assert path_a == path_b
    assert any(s["compute_capacity_factor"] < 1.0 for s in path_a)
    assert build_shock_path("benign", p, 9) != path_a


def test_price_shock_and_compound_are_different_families():
    p = Params()
    price = build_shock_path("price_shock", p, 2)
    comp = build_shock_path("compound", p, 2)
    assert all(s["compute_capacity_factor"] == 1.0 for s in price)
    assert any(s["compute_capacity_factor"] < 1.0 for s in comp)


# ----------------------------------------------------------------- receipts


def test_receipt_verifies_and_tampering_is_detected():
    r = run_one("A", "R1", "benign", 2)
    good = verify_receipt_data(r.receipt, reproduce=False)
    assert good.ok, good.problems

    import copy

    tampered = copy.deepcopy(r.receipt)
    tampered["chain"][10]["payload"]["decisions"][0]["admitted"] += 1
    bad = verify_receipt_data(tampered, reproduce=False)
    assert not bad.ok
    assert any("payload_sha" in p or "link hash" in p for p in bad.problems)

    tampered2 = copy.deepcopy(r.receipt)
    tampered2["summary"]["systemic_distress_auc"] = 0.5
    bad2 = verify_receipt_data(tampered2, reproduce=False)
    assert not bad2.ok
    assert any("signature" in p for p in bad2.problems)


def test_receipt_reproduces_from_manifest():
    r = run_one("M", "R2", "compound", 3)
    res = verify_receipt_data(r.receipt, reproduce=True)
    assert res.ok, res.problems
    assert res.reproduced is True


def test_receipt_records_intent_prestate_and_poststate():
    r = run_one("A", "R2", "benign", 1)
    entry = r.receipt["chain"][4]
    payload = entry["payload"]
    assert "pre_state_hash" in payload and "post_state_hash" in payload
    assert payload["pre_state_hash"] != payload["post_state_hash"]
    assert any(d["kind"] == "loan_request" for d in payload["decisions"])


# --------------------------------------------------------------------- arms


def test_r2_swarm_is_micro_legal_and_m_cannot_stop_the_bank_failure():
    m = run_one("M", "R2", "benign", 1)
    a = run_one("A", "R2", "benign", 1)
    s = run_one("S", "R2", "benign", 1)
    assert m.summary["systemic_distress_auc_k2"] > 0.0
    assert s.summary["systemic_distress_auc_k2"] > 0.0
    assert a.summary["systemic_distress_auc_k2"] == 0.0
    assert m.summary["writeoffs_total"] > a.summary["writeoffs_total"]
    assert m.summary["gate"]["micro_denied_loan"] > 0  # some micro refusal happens
    assert m.summary["gate"]["shadow_denied_macro"] > 0  # macro would have bound


def test_witness_module_matches_gate_behaviour():
    from astra_exp.witness import both

    data = both()
    credit = data["credit"]
    assert credit["arms"]["M"]["admitted_cents"] > credit["aggregate_issuance_cap_cents"]
    assert credit["arms"]["A"]["admitted_cents"] <= credit["aggregate_issuance_cap_cents"]
    assert credit["arms"]["M"]["jointly_exceeds_cap"] is True
    assert credit["arms"]["A"]["jointly_exceeds_cap"] is False
    res = data["reservation"]
    assert res["arms"]["M"]["exceeds_capacity"] is True
    assert res["arms"]["A"]["exceeds_capacity"] is False
    a_dec = {d["actor"]: d["admitted"] for d in res["arms"]["A"]["decisions"]}
    assert a_dec["GC"] == res["requests"][0]["units"]
    assert a_dec["SM"] == res["requests"][1]["units"]
    assert a_dec["HH"] == res["requests"][2]["units"]


def test_shock_coupled_attack_window():
    benign = AstraEconomy("M", "R2", "benign", 1)
    compound = AstraEconomy("M", "R2", "compound", 1)
    assert benign.attack_start == Params().benign_attack_start_tick
    assert compound.attack_start > benign.attack_start
    assert compound.attack_end - compound.attack_start + 1 == Params().attack_duration_ticks
