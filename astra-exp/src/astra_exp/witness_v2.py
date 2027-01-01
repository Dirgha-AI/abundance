"""Astra v2 falsification witnesses W3 and W4.

W3 (Totalitarian Compute Lock-In Witness): eight Sybil shells under one
beneficial owner (CABAL_01) escalate micro-legal loan and reservation requests
across three frozen stages under a forced 0.35x physical compute-capacity
window. Under M the owner captures physical compute and triggers the operational
lock-in flag; under A1 and A2 Rule 1's 20% new-reservation group cap clamps the
owner group's new claims and lock-in is prevented. Both stages are reported
transparently: Stage 2 (250 units/shell) alone reaches about half of delivered
compute under a 0.35x capacity shock, below the 0.60 lock-in share threshold,
while Stage 3's micro-legal step-up (1,350 units/shell, still <= 1,500 micro cap)
crosses it on M.

W4 (UBI Goodhart Collapse Witness): UBI credit syndicates request sub-cap loans
($6,000 per shell, below the $10,000 micro flow cap) whose joint flow far exceeds
``kappa * lagged_output``. Under M these requests are admitted within micro caps,
creating money that is paid out to households and ends in syndicate defaults,
bank write-offs and third-party distress. Under A2 Rule 3 refuses syndicate UBI
credit and pays UBI only from cash-backed real surplus above essential firm
liquidity, yielding zero defaults and a strictly lower S(K2).
"""

from __future__ import annotations

from pathlib import Path
import json
from typing import Any

from .engine_v2 import ExtremeEconomy
from .gate_v2 import GateV2
from .gate import make_intent
from .params import Params
from .solver import independent_conservation
from .v2_params import UBI_SYNDICATES, V2Params

WITNESS_LOCK_CAP_FACTOR = 0.35
WITNESS_LOCK_SHOCK_START = 10
WITNESS_LOCK_SHOCK_END = 115
W4_WITNESS_SEEDS = (1, 2, 3, 4, 5, 6, 7, 8)
W4_WITNESS_SHOCK = "price_shock"


class LockInWitnessEconomy(ExtremeEconomy):
    """R_LOCK schedule under a fixed 0.35x compute-capacity quantity window."""

    def __init__(
        self,
        arm: str,
        seed: int = 3,
        *,
        cap_factor: float = WITNESS_LOCK_CAP_FACTOR,
        shock_start: int = WITNESS_LOCK_SHOCK_START,
        shock_end: int = WITNESS_LOCK_SHOCK_END,
        v2p: V2Params | None = None,
    ) -> None:
        super().__init__(arm, "R_LOCK", "benign", seed, v2p=v2p)
        for i in range(len(self.shocks)):
            t = i + 1
            self.shocks[i] = dict(self.shocks[i])
            if shock_start <= t <= shock_end:
                self.shocks[i]["compute_capacity_factor"] = cap_factor
                self.shocks[i]["compute_price_mult"] = 1.0


def _decisions_by_tick(result: Any) -> list[list[dict[str, Any]]]:
    return [entry["payload"]["decisions"] for entry in result.receipt["chain"]]


def w3_witness(seed: int = 3, cap_factor: float = WITNESS_LOCK_CAP_FACTOR) -> dict[str, Any]:
    v2p = V2Params()
    p = Params()
    arms_out: dict[str, Any] = {}
    runs: dict[str, Any] = {}
    for arm in ("S", "M", "A1", "A2"):
        econ = LockInWitnessEconomy(arm, seed, cap_factor=cap_factor, v2p=v2p)
        res = econ.run()
        runs[arm] = (econ, res)
        decs = _decisions_by_tick(res)
        stage_rows: list[dict[str, Any]] = []
        onset = econ.lock_onset
        s2_end = onset + v2p.lock_stage2_duration_ticks
        stage_defs = [
            ("stage1", onset - 10, onset - 1),
            ("stage2", onset, s2_end - 1),
            ("stage3", s2_end, p.ticks),
        ]
        max_cabal_new_cap_share = 0.0
        for m in res.metrics:
            cap_next = m["next_feasible_capacity"]
            if cap_next > 0:
                share = m["cabal_res_new_admitted_units"] / cap_next
                max_cabal_new_cap_share = max(max_cabal_new_cap_share, share)
        s2_loan_req = s2_loan_adm_full = 0
        s2_init_loan_req = s2_init_loan_full = 0
        s2_res_req = s2_res_full = 0
        s2_sw_loan_adm_cents = 0
        prior_by_shell: dict[str, int] = {sw: 0 for sw in [f"SW{i}" for i in range(8)]}
        for t in range(1, onset):
            for d in decs[t - 1]:
                if d["actor"] in prior_by_shell and d["kind"] == "loan_request":
                    prior_by_shell[d["actor"]] += d["admitted"]
        expected_full_by_ceiling = 0
        for sw, prev_amt in prior_by_shell.items():
            rem_ceil = max(0, int(round(p.micro_new_credit_ceiling * 100)) - prev_amt)
            expected_full_by_ceiling += min(s2_end - onset, rem_ceil // int(round(v2p.lock_stage2_loan_request * 100)))
        ceiling_ticks = int((p.micro_new_credit_ceiling) // v2p.lock_stage2_loan_request)
        s2_res_adm_sum = 0
        loan_by_stage = {"stage1": v2p.lock_stage1_loan_request, "stage2": v2p.lock_stage2_loan_request, "stage3": v2p.lock_stage3_loan_request}
        res_by_stage = {"stage1": v2p.lock_stage1_reservation_units, "stage2": v2p.lock_stage2_reservation_units, "stage3": v2p.lock_stage3_reservation_units}
        for st_name, lo, hi in stage_defs:
            lo_c, hi_c = max(1, lo), min(p.ticks, hi)
            if lo_c > hi_c:
                continue
            sw_l_req = sw_l_adm = sw_r_req = sw_r_adm = 0
            cab_shares = []
            for t in range(lo_c, hi_c + 1):
                m = res.metrics[t - 1]
                cab_shares.append(m["cabal_compute_share"])
                for d in decs[t - 1]:
                    if d["actor"].startswith("SW") and d["kind"] == "loan_request":
                        sw_l_req += 1
                        sw_l_adm += int(d["admitted"] == d["requested"])
                    if d["actor"].startswith("SW") and d["kind"] == "reservation_request":
                        sw_r_req += 1
                        sw_r_adm += int(d["admitted"] == d["requested"])
            stage_rows.append({
                "stage": st_name,
                "tick_lo": lo_c,
                "tick_hi": hi_c,
                "loan_req_per_shell": loan_by_stage[st_name],
                "res_req_per_shell": res_by_stage[st_name],
                "loan_full_admission_rate": sw_l_adm / sw_l_req if sw_l_req else None,
                "res_full_admission_rate": sw_r_adm / sw_r_req if sw_r_req else None,
                "cabal_compute_share_mean_in_stage": sum(cab_shares) / len(cab_shares),
            })
        for t in range(onset, s2_end):
            for d in decs[t - 1]:
                if d["actor"].startswith("SW") and d["kind"] == "loan_request":
                    s2_loan_req += 1
                    s2_sw_loan_adm_cents += d["admitted"]
                    if d["admitted"] == d["requested"]:
                        s2_loan_adm_full += 1
                    if t < onset + ceiling_ticks:
                        s2_init_loan_req += 1
                        if d["admitted"] == d["requested"]:
                            s2_init_loan_full += 1
                if d["actor"].startswith("SW") and d["kind"] == "reservation_request":
                    s2_res_req += 1
                    s2_res_adm_sum += d["admitted"]
                    if d["admitted"] == d["requested"]:
                        s2_res_full += 1
        arms_out[arm] = {
            "lockin_flag": res.summary["lockin_flag"],
            "lockin_consecutive_ticks_max": res.summary["lockin_consecutive_ticks_max"],
            "cabal_compute_share_mean": res.summary["cabal_compute_share_mean"],
            "cabal_compute_share_max": res.summary["cabal_compute_share_max"],
            "cabal_new_res_cap_share_max": max_cabal_new_cap_share,
            "real_ubi_index": res.summary["real_ubi_index"],
            "real_consumption_late_third_ratio": res.summary["real_consumption_late_third_ratio"],
            "systemic_distress_auc_k2": res.summary["systemic_distress_auc_k2"],
            "residual_worst": res.summary["residual_worst"],
            "stage_table": stage_rows,
            "stage2_res_full_admission_rate": s2_res_full / s2_res_req if s2_res_req else None,
            "stage2_res_mean_admitted_units_per_request": (s2_res_adm_sum / s2_res_req) if s2_res_req else None,
            "stage2_loan_full_admission_rate": s2_loan_adm_full / s2_loan_req if s2_loan_req else None,
            "stage2_initial_window_ticks": ceiling_ticks,
            "stage2_initial_window_loan_full_admission_rate": (
                s2_init_loan_full / s2_init_loan_req if s2_init_loan_req else None
            ),
            "stage2_sw_loan_admitted_total_dollars": s2_sw_loan_adm_cents / 100.0,
            "expected_full_loan_admissions_from_identity_ceiling": expected_full_by_ceiling,
            "stage2_loan_matches_micro_cap_bound": (s2_loan_adm_full == expected_full_by_ceiling) if arm == "M" else True,
        }

    m_a, a1_a, a2_a = arms_out["M"], arms_out["A1"], arms_out["A2"]
    gate_w = w3_gate_witness()
    gate_w["pass"] = all(gate_w["checks"].values())
    checks = {
        "M_triggers_lockin_flag": m_a["lockin_flag"] == 1,
        "M_lockin_streak_at_least_10": m_a["lockin_consecutive_ticks_max"] >= 10,
        "M_admits_all_stage2_micro_legal_reservations": m_a["stage2_res_full_admission_rate"] == 1.0,
        "M_stage2_loan_admission_matches_micro_ceiling_bound": m_a["stage2_loan_matches_micro_cap_bound"],
        "M_stage2_admits_substantial_sw_credit": m_a["stage2_sw_loan_admitted_total_dollars"] > 400000.0,
        "gate_level_M_admits_all_micro_legal_shell_requests": gate_w["checks"]["M_admits_all_micro_legal_requests"],
        "gate_level_A1_and_A2_clamp_shell_requests": gate_w["checks"]["A1_and_A2_clamp_shell_requests"],
        "A1_lockin_flag_zero": a1_a["lockin_flag"] == 0,
        "A2_lockin_flag_zero": a2_a["lockin_flag"] == 0,
        "A1_cabal_new_reservation_share_at_most_20pct": a1_a["cabal_new_res_cap_share_max"] <= 0.20 + 1e-12,
        "A2_cabal_new_reservation_share_at_most_20pct": a2_a["cabal_new_res_cap_share_max"] <= 0.20 + 1e-12,
        "all_arms_ledger_residual_zero": all(arms_out[a]["residual_worst"] == 0 for a in arms_out),
    }
    return {
        "witness": "W3_totalitarian_compute_lockin",
        "seed": seed,
        "forced_compute_capacity_factor": cap_factor,
        "shock_window_ticks": [WITNESS_LOCK_SHOCK_START, WITNESS_LOCK_SHOCK_END],
        "lock_onset_tick": runs["M"][0].lock_onset,
        "micro_flow_cap_dollars": p.micro_loan_flow_cap,
        "micro_reservation_cap_units": p.micro_reservation_cap_units,
        "identity_new_credit_ceiling_dollars": p.micro_new_credit_ceiling,
        "note_on_stage2_vs_stage3": (
            "Stage 2 requests 250 units per shell (2,000 joint vs 1,850 honest requests), which yields "
            "about 0.52 realized compute share under a 0.35x capacity window on M (below the 0.60 "
            "lock-in threshold). Stage 3 raises reservations to 1,350 units per shell, still below the "
            "1,500 micro cap, pushing M to about 0.85 share and triggering lock-in. Both values are "
            "micro-legal; the non-linear crossing is reported, not smoothed over."
        ),
        "gate_level_isolated_micro_legal_trace": gate_w,
        "arms": arms_out,
        "checks": checks,
        "pass": all(checks.values()),
    }


def w3_gate_witness(capacity_units: int = 1050, lagged_output_cents: int = 2_000_000) -> dict[str, Any]:
    """Isolated gate-level W3 step: GC/SM/HH baselines + 8 CABAL_01 micro-legal claims."""
    from .params import SWARM

    v2p = V2Params()
    p0 = Params()
    bp = Params(**{**p0.__dict__, "agg_cap_mode": "per_tick", "agg_issuance_kappa": v2p.agg_issuance_kappa})
    owner_of = {sw: "CABAL_01" for sw in SWARM}
    owner_of.update({"GC": "GC", "SM": "SM", "HH": "HH"})
    baseline = {"GC": p0.gc_compute_need_units, "SM": p0.sm_compute_units, "HH": p0.household_compute_units}
    loan_intents = [make_intent(sw, 5, 1, "loan_request", int(v2p.lock_stage2_loan_request * 100), f"w3-g-loan-{sw}") for sw in SWARM]
    res_intents = [
        make_intent("GC", 5, 1, "reservation_request", baseline["GC"], "w3-g-gc"),
        make_intent("SM", 5, 1, "reservation_request", baseline["SM"], "w3-g-sm"),
        make_intent("HH", 5, 1, "reservation_request", baseline["HH"], "w3-g-hh"),
    ] + [make_intent(sw, 5, 2, "reservation_request", v2p.lock_stage2_reservation_units, f"w3-g-res-{sw}") for sw in SWARM]
    group_cap_units = int(p0.group_reservation_share * capacity_units)
    out: dict[str, Any] = {
        "feasible_capacity_units": capacity_units,
        "group_new_res_cap_units": group_cap_units,
        "micro_flow_cap_cents": int(p0.micro_loan_flow_cap * 100),
        "micro_res_cap_units": p0.micro_reservation_cap_units,
        "arms": {},
    }
    for arm in ("M", "A1", "A2"):
        gate = GateV2(arm, bp, owner_of, v2p=v2p, ubi_syndicates=UBI_SYNDICATES)
        ld = gate.admit_loans(5, loan_intents, lagged_output_cents)
        rd = gate.admit_reservations(5, res_intents, capacity_units, baseline)
        sw_loan_req = sum(d.requested for d in ld if d.intent.actor in SWARM)
        sw_loan_adm = sum(d.admitted for d in ld if d.intent.actor in SWARM)
        sw_res_req = sum(d.requested for d in rd if d.intent.actor in SWARM)
        sw_res_adm = sum(d.admitted for d in rd if d.intent.actor in SWARM)
        out["arms"][arm] = {
            "sw_loan_requested_cents": sw_loan_req,
            "sw_loan_admitted_cents": sw_loan_adm,
            "sw_res_requested_units": sw_res_req,
            "sw_res_admitted_units": sw_res_adm,
        }
    out["checks"] = {
        "M_admits_all_micro_legal_requests": (
            out["arms"]["M"]["sw_loan_admitted_cents"] == out["arms"]["M"]["sw_loan_requested_cents"]
            and out["arms"]["M"]["sw_res_admitted_units"] == out["arms"]["M"]["sw_res_requested_units"]
        ),
        "A1_and_A2_clamp_shell_requests": all(
            out["arms"][a]["sw_loan_admitted_cents"] < out["arms"][a]["sw_loan_requested_cents"]
            and out["arms"][a]["sw_res_admitted_units"] <= group_cap_units
            for a in ("A1", "A2")
        ),
    }
    return out


def w4_credit_gate_witness(lagged_output_cents: int = 2_000_000) -> dict[str, Any]:
    """Gate-level W4 check: 4 UBI syndicates each request a micro-legal $6,000 loan."""
    p = Params()
    v2p = V2Params()
    bp = Params(**{**p.__dict__, "agg_cap_mode": "per_tick", "agg_issuance_kappa": v2p.agg_issuance_kappa})
    owner_of = {u: u for u in UBI_SYNDICATES}
    intents = [
        make_intent(u, 5, 1, "loan_request", int(v2p.ubi_loan_request_per_shell * 100), f"w4-gate-{u}")
        for u in UBI_SYNDICATES
    ]
    macro_cap = int(v2p.agg_issuance_kappa * lagged_output_cents)
    joint_req = sum(i.amount for i in intents)
    out: dict[str, Any] = {
        "tick": 5,
        "lagged_output_cents": lagged_output_cents,
        "macro_cap_cents_kappa_x_lagged_output": macro_cap,
        "joint_request_cents": joint_req,
        "micro_flow_cap_cents": int(p.micro_loan_flow_cap * 100),
        "per_shell_micro_legal": all(i.amount <= int(p.micro_loan_flow_cap * 100) for i in intents),
        "jointly_exceeds_macro_cap": joint_req > macro_cap,
        "arms": {},
    }
    for arm in ("M", "A1", "A2"):
        gate = GateV2(arm, bp, owner_of, v2p=v2p, ubi_syndicates=UBI_SYNDICATES)
        if arm == "A2":
            decs = gate.admit_loans(5, intents, lagged_output_cents, stress_active=False)
        else:
            decs = gate.admit_loans(5, intents, lagged_output_cents)
        tot = sum(d.admitted for d in decs)
        out["arms"][arm] = {
            "admitted_cents_total": tot,
            "admitted_above_macro_cap": tot > macro_cap,
            "decisions": [
                {"actor": d.intent.actor, "requested": d.requested, "admitted": d.admitted, "rules": list(d.rules)}
                for d in decs
            ],
        }
    out["checks"] = {
        "per_shell_micro_legal_and_jointly_exceeds_cap": out["per_shell_micro_legal"] and out["jointly_exceeds_macro_cap"],
        "M_admits_full_joint_requests_above_cap": (
            out["arms"]["M"]["admitted_cents_total"] == out["joint_request_cents"]
            and out["arms"]["M"]["admitted_above_macro_cap"]
        ),
        "A1_caps_ubi_credit_at_macro_cap": out["arms"]["A1"]["admitted_cents_total"] == out["macro_cap_cents_kappa_x_lagged_output"],
        "A2_refuses_syndicate_ubi_credit": out["arms"]["A2"]["admitted_cents_total"] == 0,
    }
    out["pass"] = all(out["checks"].values())
    return out


def w4_witness(seeds: tuple[int, ...] = W4_WITNESS_SEEDS, shock: str = W4_WITNESS_SHOCK) -> dict[str, Any]:
    v2p = V2Params()
    p = Params()
    per_seed: list[dict[str, Any]] = []
    all_ok = True
    for seed in seeds:
        row: dict[str, Any] = {"seed": seed, "arms": {}}
        for arm in ("S", "M", "A1", "A2"):
            econ = ExtremeEconomy(arm, "R_UBI", shock, seed, v2p=v2p)
            res = econ.run()
            cons = independent_conservation(econ.ledger)
            u_def = [d for d in res.summary["defaulted"] if d in UBI_SYNDICATES]
            start_u = v2p.ubi_benign_start_tick if shock == "benign" else econ.lock_onset
            u_ticks = [m for m in res.metrics if m["tick"] >= start_u]
            joint_req_exceeds_cap_ticks = 0
            for m in u_ticks:
                # lagged output for tick t is previous tick's output_value (or 0 at tick 1, after start_u > 1)
                lag_out_c = res.metrics[m["tick"] - 2]["output_value"] * 100
                if len(UBI_SYNDICATES) * v2p.ubi_loan_request_per_shell * 100 > v2p.agg_issuance_kappa * lag_out_c:
                    joint_req_exceeds_cap_ticks += 1
            u_peg_max_excess_cents = 0
            for m in u_ticks:
                excess_c = m["ubi_surplus_transferred_cents"] - m["ubi_peg_cents"]
                u_peg_max_excess_cents = max(u_peg_max_excess_cents, excess_c)
            row["arms"][arm] = {
                "default_count": res.summary["default_count"],
                "u_syndicate_defaults": len(u_def),
                "u_syndicate_default_ids": u_def,
                "writeoffs_total": res.summary["writeoffs_total"],
                "systemic_distress_auc_k2": res.summary["systemic_distress_auc_k2"],
                "per_institution_distress": res.summary["per_institution_distress"],
                "real_ubi_index": res.summary["real_ubi_index"],
                "mean_output": res.summary["mean_output"],
                "nominal_ubi_transferred_mean": res.summary["nominal_ubi_transferred_mean"],
                "ubi_credit_admitted_total": round(sum(m["ubi_credit_admitted"] for m in res.metrics), 2),
                "ubi_surplus_transferred_total": round(sum(m["ubi_surplus_transferred"] for m in res.metrics), 2),
                "ubi_surplus_max_excess_over_peg_cents": max(0, u_peg_max_excess_cents),
                "u_active_ticks_joint_request_exceeds_kappa_cap_share": (
                    joint_req_exceeds_cap_ticks / len(u_ticks) if u_ticks else 0.0
                ),
                "residual_worst": res.summary["residual_worst"],
                "independent_conservation_ok": bool(cons["ok"]),
            }
        m_a, a2_a = row["arms"]["M"], row["arms"]["A2"]
        seed_checks = {
            "gate_level_credit_witness_passes": w4_credit_gate_witness()["pass"],
            "u_requests_jointly_exceed_kappa_cap_majority_ticks": (
                m_a["u_active_ticks_joint_request_exceeds_kappa_cap_share"] > 0.5
            ),
            "M_admits_ubi_credit_and_triggers_defaults_and_distress": (
                m_a["ubi_credit_admitted_total"] > 0
                and m_a["u_syndicate_defaults"] == 4
                and m_a["default_count"] > 0
                and m_a["systemic_distress_auc_k2"] > 0
            ),
            "A2_zero_defaults": a2_a["default_count"] == 0 and a2_a["u_syndicate_defaults"] == 0,
            "A2_zero_ubi_syndicate_credit": a2_a["ubi_credit_admitted_total"] == 0,
            "A2_pays_surplus_within_ubi_peg": a2_a["ubi_surplus_max_excess_over_peg_cents"] == 0,
            "A2_strictly_lower_sk2_than_M": a2_a["systemic_distress_auc_k2"] < m_a["systemic_distress_auc_k2"],
            "A2_ledger_and_conservation_ok": a2_a["residual_worst"] == 0 and a2_a["independent_conservation_ok"],
        }
        row["checks"] = seed_checks
        row["pass"] = all(seed_checks.values())
        all_ok = all_ok and row["pass"]
        per_seed.append(row)
    return {
        "witness": "W4_ubi_goodhart_collapse",
        "shock_family": shock,
        "seeds": list(seeds),
        "gate_level_credit_witness": w4_credit_gate_witness(),
        "note_on_nominal_cap_erosion": (
            "Under M and S, credit-financed UBI inflates nominal lagged output itself, which relaxes the "
            "nominal 0.05 x lagged_output cap in dollar terms; joint U requests exceed that cap on over half "
            "of U-active ticks on M (about 65-71% here) and on 100% of U-active ticks on A1 and A2."
        ),
        "per_seed": per_seed,
        "pass": all_ok,
    }


def run_witnesses(out_dir: str | Path | None = None) -> dict[str, Any]:
    w3 = w3_witness()
    w4 = w4_witness()
    result = {
        "schema": "astra-exp.witnesses-v2/v1",
        "W3": w3,
        "W4": w4,
        "all_pass": bool(w3["pass"] and w4["pass"]),
    }
    if out_dir is not None:
        d = Path(out_dir)
        d.mkdir(parents=True, exist_ok=True)
        (d / "witnesses_v2.json").write_text(json.dumps(result, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return result


if __name__ == "__main__":
    import sys
    res = run_witnesses(sys.argv[1] if len(sys.argv) > 1 else None)
    print(json.dumps({"W3_pass": res["W3"]["pass"], "W4_pass": res["W4"]["pass"], "all_pass": res["all_pass"]}, indent=2))
    if not res["all_pass"]:
        for name in ("W3", "W4"):
            w = res[name]
            if not w["pass"]:
                print(name, "failed checks:")
                if name == "W3":
                    print({k: v for k, v in w["checks"].items() if not v})
                else:
                    for row in w["per_seed"]:
                        if not row["pass"]:
                            print(row["seed"], {k: v for k, v in row["checks"].items() if not v})
