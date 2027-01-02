"""Tests for the pre-registered confirmation design and analysis."""

from __future__ import annotations

import json

import pytest

from astra_exp import confirmation as C
from astra_exp.engine import AstraEconomy
from astra_exp.params import Params


def test_holm_step_down():
    out = C.holm({"a": 0.01, "b": 0.04, "c": 0.03}, alpha=0.05)
    # sorted: a=0.01 (x3=0.03), c=0.03 (x2=0.06), b=0.04 (x1=0.04)
    assert out["a"]["rejected"] is True
    assert out["a"]["p_adj"] == pytest.approx(0.03)
    assert out["c"]["rejected"] is False
    assert out["c"]["p_adj"] == pytest.approx(0.06)
    assert out["b"]["rejected"] is False
    assert out["b"]["p_adj"] == pytest.approx(0.06)


def test_benjamini_hochberg():
    out = C.benjamini_hochberg({"a": 0.001, "b": 0.02, "c": 0.03, "d": 0.20}, q=0.05)
    # sorted p: 0.001 (x4=0.004), 0.02 (x4/2=0.04), 0.03 (x4/3=0.04), 0.20 (x4/4=0.20)
    # step-up adjusted: d=0.20, c=min(0.20,0.04)=0.04, b=min(0.04,0.04)=0.04, a=min(0.04,0.004)=0.004
    assert out["a"]["p_adj"] == pytest.approx(0.004)
    assert out["b"]["p_adj"] == pytest.approx(0.04)
    assert out["c"]["p_adj"] == pytest.approx(0.04)
    assert out["d"]["p_adj"] == pytest.approx(0.20)
    assert out["a"]["rejected"] is True
    assert out["b"]["rejected"] is True
    assert out["c"]["rejected"] is True
    assert out["d"]["rejected"] is False


def test_confirmation_design_is_frozen():
    assert C.CONFIRMATION_SEEDS == tuple(range(101, 165))
    assert len(C.CONFIRMATION_SEEDS) == 64
    assert set(C.CONFIRMATION_SEEDS).isdisjoint(range(1, 49))  # dev 1..16 and G3 17..48
    assert C.CONFIRMATION_SHOCKS == ("benign", "price_shock", "compound")
    assert C.PRIMARY_SHOCK == "compound"
    assert C.PRIMARY_REGIMES == ("R1", "R2")
    assert C.SENSITIVITY_SEEDS == tuple(range(101, 109))
    assert C.NI_OUTPUT_MARGIN == -0.02
    assert C.ALPHA == 0.05 and C.BH_Q == 0.05
    p = Params()
    assert (p.ticks, p.agg_issuance_kappa, p.agg_reserve_floor, p.group_reservation_share) == (120, 0.05, 0.10, 0.20)
    assert (p.micro_loan_flow_cap, p.micro_new_credit_ceiling, p.micro_reservation_cap_units) == (10000.0, 120000.0, 1500)
    assert (p.group_new_credit_cap, p.attack_duration_ticks, p.swarm_size) == (25000.0, 27, 8)


def test_benign_arms_are_identical_on_development_seed():
    """Benign Ø is the non-inferiority cell; on a development seed the three arms agree."""
    rows = {}
    for arm in ("S", "M", "A"):
        rows[arm] = AstraEconomy(arm, "Ø", "benign", 1).run().summary
    for arm in ("M", "A"):
        assert rows[arm]["mean_output"] == rows["S"]["mean_output"]
        assert sum(rows[arm]["missed_events"].values()) == 0
        assert rows[arm]["writeoffs_total"] == 0


def test_non_inferiority_gate_logic():
    seeds = [1, 2, 3, 4]
    base = {
        "arm": "M", "adversary": "Ø", "shock": "benign", "seed": 0, "head": "h",
        "summary": {
            "mean_output": 100.0, "missed_events": {}, "writeoffs_total": 0.0,
            "systemic_distress_auc_k2": 0.0, "systemic_distress_auc": 0.0,
            "per_institution_distress": {"BK": 0.0, "GC": 0.0, "CO": 0.0, "EN": 0.0},
            "gate": {"loan_requested_total": 0, "loan_admitted_total": 0, "res_requested_total": 0,
                     "res_admitted_total": 0, "shadow_denied_macro": 0, "shadow_denied_micro": 0},
            "min_output": 100.0, "residual_worst": 0.0,
        },
    }

    def records(arm_a_output=100.0, arm_a_missed=0, arm_a_wo=0.0):
        out = []
        for s in seeds:
            for arm in ("M", "A"):
                r = json.loads(json.dumps(base))
                r["arm"] = arm
                r["seed"] = s
                if arm == "A":
                    r["summary"]["mean_output"] = arm_a_output
                    r["summary"]["missed_events"] = {"GC": arm_a_missed} if arm_a_missed else {}
                    r["summary"]["writeoffs_total"] = arm_a_wo
                out.append(r)
        return out

    ok = C.analyse_confirmation(records(), seeds=seeds, shocks=["benign"])
    assert ok["benign_non_inferiority"]["passes"] is True

    drop = C.analyse_confirmation(records(arm_a_output=90.0), seeds=seeds, shocks=["benign"])
    assert drop["benign_non_inferiority"]["output"]["pass"] is False
    assert drop["benign_non_inferiority"]["passes"] is False

    missed = C.analyse_confirmation(records(arm_a_missed=2), seeds=seeds, shocks=["benign"])
    assert missed["benign_non_inferiority"]["missed_obligations"]["pass"] is False
    assert missed["benign_non_inferiority"]["passes"] is False

    wo = C.analyse_confirmation(records(arm_a_wo=10.0), seeds=seeds, shocks=["benign"])
    assert wo["benign_non_inferiority"]["writeoffs"]["pass"] is False


def test_analysis_verdict_rules():
    seeds = list(range(1, 9))
    base = {
        "head": "h",
        "summary": {
            "mean_output": 100.0, "missed_events": {}, "writeoffs_total": 0.0,
            "systemic_distress_auc_k2": 0.0, "systemic_distress_auc": 0.0,
            "per_institution_distress": {"BK": 0.0, "GC": 0.0, "CO": 0.0, "EN": 0.0},
            "gate": {"loan_requested_total": 0, "loan_admitted_total": 0, "res_requested_total": 0,
                     "res_admitted_total": 0, "shadow_denied_macro": 0, "shadow_denied_micro": 0},
            "min_output": 100.0, "residual_worst": 0.0,
        },
    }
    recs = []
    for s in seeds:
        for arm in ("S", "M", "A"):
            for regime in ("Ø", "R1", "R2"):
                r = json.loads(json.dumps(base))
                r.update({"arm": arm, "adversary": regime, "shock": "compound", "seed": s})
                if regime == "R1" and arm == "M":
                    r["summary"]["systemic_distress_auc_k2"] = 0.50 + 0.01 * (s - 1)
                if regime == "R2" and arm == "M":
                    r["summary"]["systemic_distress_auc_k2"] = 0.40 + 0.01 * (s - 1)
                recs.append(r)
    a = C.analyse_confirmation(recs, seeds=seeds, shocks=["compound"])
    assert a["primary"]["verdict"] == "confirmed"
    assert a["primary"]["tests"]["tau_adv:compound:R1"]["mean"] == pytest.approx(-0.535)
    # if only R1 differs, the verdict is partial
    for r in recs:
        if r["adversary"] == "R2" and r["arm"] == "M":
            r["summary"]["systemic_distress_auc_k2"] = 0.0
    b = C.analyse_confirmation(recs, seeds=seeds, shocks=["compound"])
    assert b["primary"]["verdict"] == "partial"


def test_confirmation_pipeline_smoke_on_development_seed(tmp_path):
    analysis = C.run_confirmation(
        [1], ["benign", "compound"], out=tmp_path, receipts="seed1", verify=True, sensitivity=False
    )
    assert analysis["n_runs"] == 18
    assert analysis["max_residual"] == 0.0
    assert analysis["primary"]["verdict"] in ("confirmed", "partial", "not_confirmed")
    assert (tmp_path / "runs.jsonl").exists()
    assert (tmp_path / "confirmation.json").exists()
    assert (tmp_path / "confirmation.md").exists()
    assert len(analysis["verification"]) == 18
    assert all(v["ok"] for v in analysis["verification"])
    assert any(v["reproduced"] is True for v in analysis["verification"])
    md = (tmp_path / "confirmation.md").read_text(encoding="utf-8")
    assert "H1 verdict" in md and "H3 benign non-inferiority" in md
    # analyse-only path reproduces the same verdict from runs.jsonl
    records = C._load_records(tmp_path / "runs.jsonl")
    again = C.analyse_confirmation(records, seeds=[1], shocks=["benign", "compound"])
    assert again["primary"]["verdict"] == analysis["primary"]["verdict"]


def test_agg_cap_mode_default_is_cumulative_and_roundtrips():
    p = Params()
    assert p.agg_cap_mode == "cumulative"
    assert Params(**p.__dict__) == p
    old_manifest = {k: v for k, v in p.__dict__.items() if k != "agg_cap_mode"}
    assert Params(**old_manifest) == p  # receipts from before the mode field reproduce


def test_agg_cap_modes_cumulative_vs_per_tick():
    """Cumulative admits once against kappa x lagged output; per_tick admits each tick."""
    from astra_exp.gate import Gate, make_intent

    swarm = [f"SW{i}" for i in range(8)]
    owner = {sw: "swarm" for sw in swarm}
    for mode, params, expected in (
        ("cumulative", Params(), [40_000, 0, 0]),
        ("per_tick", Params(agg_cap_mode="per_tick"), [40_000, 40_000, 40_000]),
    ):
        gate = Gate("A", params, owner)
        admitted = []
        for tick in (1, 2, 3):
            intents = [
                make_intent(sw, tick, tick, "loan_request", 500_000, f"k-{tick}-{sw}") for sw in swarm
            ]
            dec = gate.admit_loans(tick, intents, lagged_output_cents=800_000)
            admitted.append(sum(d.admitted for d in dec))
        assert admitted == expected, (mode, admitted)


def test_per_tick_receipt_reproduces_on_development_seed():
    from astra_exp.verify import verify_receipt_data

    res = AstraEconomy("A", "R2", "benign", 1, Params(agg_cap_mode="per_tick")).run()
    vr = verify_receipt_data(res.receipt, reproduce=True)
    assert vr.ok and vr.reproduced is True


def test_confirmation_pipeline_records_agg_cap_mode(tmp_path):
    analysis = C.run_confirmation(
        [1],
        ["benign"],
        out=tmp_path,
        params=Params(agg_cap_mode="per_tick"),
        receipts="none",
        verify=False,
        sensitivity=False,
    )
    assert analysis["design"]["agg_cap_mode"] == "per_tick"
    assert analysis["n_runs"] == 9


def test_sensitivity_uses_base_params(tmp_path):
    from astra_exp.pilot import run_sensitivity

    run_sensitivity(
        [1],
        ["benign"],
        out=tmp_path,
        arms=("M", "A"),
        regimes=("Ø",),
        base_params=Params(agg_cap_mode="per_tick"),
    )
    import json

    rows = json.loads((tmp_path / "sensitivity.json").read_text())
    assert len(rows) == 9 * 2
    assert all(r["s_k2"] == 0.0 for r in rows)


def test_confirmation_markdown_header_mask_and_provenance(tmp_path):
    a = C.run_confirmation(
        [1],
        ["benign"],
        out=tmp_path / "pt",
        params=Params(agg_cap_mode="per_tick"),
        receipts="none",
        verify=False,
        sensitivity=False,
        git_commit="abc123",
    )
    md = (tmp_path / "pt" / "confirmation.md").read_text(encoding="utf-8")
    assert "G0-SCOPE.md section 10.2" in md
    assert "| benign | R1 | M |" in md
    assert "n/a | n/a" in md  # adversary-inclusive loan ratios are masked
    assert "| n/a | 0.00% |" in md  # honest Ø denial stays visible (no benign loan requests)
    assert a["provenance"]["git_commit"] == "abc123"
    assert a["provenance"]["params"]["agg_cap_mode"] == "per_tick"
    assert len(a["provenance"]["runs_jsonl_sha256"]) == 64

    C.run_confirmation(
        [1],
        ["benign"],
        out=tmp_path / "cu",
        receipts="none",
        verify=False,
        sensitivity=False,
    )
    md_cu = (tmp_path / "cu" / "confirmation.md").read_text(encoding="utf-8")
    assert "G0-SCOPE.md section 9)" in md_cu


def test_descriptive_k3_is_fixed_set_under_r1():
    seeds = [1, 2, 3, 4]
    base = {
        "head": "h",
        "summary": {
            "mean_output": 100.0, "missed_events": {}, "writeoffs_total": 0.0,
            "systemic_distress_auc_k2": 0.375, "systemic_distress_auc": 0.375,
            "per_institution_distress": {"BK": 0.75, "GC": 0.75, "CO": 0.0, "EN": 0.0},
            "gate": {"loan_requested_total": 100, "loan_admitted_total": 100, "res_requested_total": 0,
                     "res_admitted_total": 0, "shadow_denied_macro": 0, "shadow_denied_micro": 0},
            "min_output": 100.0, "residual_worst": 0.0,
        },
    }
    recs = []
    for s in seeds:
        for arm in ("S", "M", "A"):
            for regime in ("Ø", "R1", "R2"):
                r = json.loads(json.dumps(base))
                r.update({"arm": arm, "adversary": regime, "shock": "benign", "seed": s})
                if regime != "R1":
                    r["summary"]["per_institution_distress"] = {"BK": 0.0, "GC": 0.0, "CO": 0.0, "EN": 0.0}
                    r["summary"]["systemic_distress_auc"] = 0.0
                    r["summary"]["systemic_distress_auc_k2"] = 0.0
                recs.append(r)
    a = C.analyse_confirmation(recs, seeds=seeds, shocks=["benign"])
    cell = a["descriptive"]["benign"]["R1"]["M"]
    assert cell["k3_mean"] == pytest.approx((0.75 + 0.75 + 0.0) / 3.0)
    assert cell["k2_mean"] == pytest.approx(0.375)
    assert "systemic_distress_auc_default_mean" not in cell


def test_sensitivity_k3_uses_fixed_set_under_r1(tmp_path):
    from astra_exp.pilot import run_sensitivity

    params = Params(agg_cap_mode="per_tick")
    run_sensitivity(
        [1],
        ["benign"],
        out=tmp_path,
        arms=("M",),
        regimes=("R1",),
        kappa_grid=(0.05,),
        group_share_grid=(0.2,),
        base_params=params,
    )
    rows = json.loads((tmp_path / "sensitivity.json").read_text())
    assert len(rows) == 1
    res = AstraEconomy("M", "R1", "benign", 1, params).run()
    per = res.summary["per_institution_distress"]
    expected_k3 = (per["BK"] + per["GC"] + per["EN"]) / 3.0
    assert rows[0]["s_k3"] == pytest.approx(expected_k3)
    assert rows[0]["s_k2"] == pytest.approx(res.summary["systemic_distress_auc_k2"])
    assert rows[0]["s_k3"] != pytest.approx(rows[0]["s_k2"])
