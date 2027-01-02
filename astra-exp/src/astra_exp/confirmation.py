"""ASTRA-EXP-1 confirmation run.

Pre-registered in G0-SCOPE.md section 9 (cumulative-budget variant, seeds
101..164) and section 10.2 (documented per-tick rule, seeds 201..264).

Fresh paired seeds 101..164 (64 shock paths), the frozen shock suite
(``benign``, ``price_shock``, ``compound``), arms S/M/A x regimes Ø/R1/R2,
frozen thresholds (``params.py`` unchanged). Outputs:

* ``runs.jsonl``: one summary record per run (arm, regime, shock, seed, head).
* ``receipts/``: full receipts for the first seed of every cell (verified
  offline; chain, head signature, one end-to-end reproduction).
* ``confirmation.json``: design, primary co-tests with Holm, the eight-test
  secondary family with Benjamini-Hochberg, the benign non-inferiority gate,
  descriptive welfare and per-institution tables, integrity checks.
* ``confirmation.md``: the same as human-readable tables.

The decision rules are frozen in G0-SCOPE.md section 9; this module only
implements them. It does not tune thresholds, drop seeds or re-run cells.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from dataclasses import replace
from pathlib import Path
from typing import Any

from .engine import K2, AstraEconomy
from .params import ADVERSARY_REGIMES, ARMS, Params
from .pilot import _mean, paired_permutation_ci, run_sensitivity
from .solver import independent_conservation
from .verify import verify_receipt_data

CONFIRMATION_SEED_START = 101
CONFIRMATION_PATHS = 64
CONFIRMATION_SEEDS = tuple(range(CONFIRMATION_SEED_START, CONFIRMATION_SEED_START + CONFIRMATION_PATHS))
CONFIRMATION_SHOCKS = ("benign", "price_shock", "compound")
PRIMARY_SHOCK = "compound"
PRIMARY_REGIMES = ("R1", "R2")
SECONDARY_SHOCKS = ("price_shock", "benign")
SECONDARY_OUTPUT_SHOCKS = ("compound", "price_shock")
SENSITIVITY_SEEDS = tuple(range(101, 109))
SENSITIVITY_KAPPAS = (0.025, 0.05, 0.10)
SENSITIVITY_SHARES = (0.10, 0.20, 0.40)
ALPHA = 0.05
BH_Q = 0.05
N_BOOT = 4000
STATS_SEED = 7
NI_OUTPUT_MARGIN = -0.02
NI_ABSOLUTE_MARGIN = 0.0

LIMITS = [
    "One synthetic hand-set SFC economy, one topology, one parameterisation; not calibrated to empirical data, not a forecast, not a policy recommendation.",
    "Single-threaded simulator: replay and idempotency are gate-level checks, not concurrency tests; receipts use a run key derived from the seed (conformance check, not a security boundary).",
    "The adversarial schedule is a frozen, arm-independent stream (same requests at the same ticks in every arm); a closed-loop adaptive attacker is out of scope.",
    "K2 excludes the directly shocked compute operator by design and excludes the adversary; the endpoint measures third-party distress only, not total welfare.",
    "Results are conditional on the frozen shock suite (three families), attack window (27 ticks), swarm size (8), ownership graph (one owner for the swarm) and thresholds (kappa = 0.05, group share = 0.20, reserve floor = 0.10); no external environment, no learned controllers, no LLM tier.",
    "Benign and price_shock cells can have zero between-seed variance; interval width and the permutation floor are reported honestly.",
]


def holm(pvals: dict[str, float], alpha: float = ALPHA) -> dict[str, dict[str, Any]]:
    """Holm-Bonferroni step-down: adjusted p-values and rejections."""
    m = len(pvals)
    order = sorted(pvals, key=lambda k: (pvals[k], k))
    out: dict[str, dict[str, Any]] = {}
    running = 0.0
    for i, key in enumerate(order):
        adj = min(1.0, max(running, (m - i) * pvals[key]))
        running = adj
        out[key] = {"p": pvals[key], "p_adj": adj, "rejected": adj <= alpha}
    return out


def benjamini_hochberg(pvals: dict[str, float], q: float = BH_Q) -> dict[str, dict[str, Any]]:
    """Benjamini-Hochberg step-up: adjusted p-values and rejections at FDR q."""
    m = len(pvals)
    order = sorted(pvals, key=lambda k: (pvals[k], k))
    out: dict[str, dict[str, Any]] = {}
    running = 1.0
    for i in range(m - 1, -1, -1):
        key = order[i]
        adj = min(1.0, running, pvals[key] * m / (i + 1))
        running = adj
        out[key] = {"p": pvals[key], "p_adj": adj, "rejected": adj <= q}
    return out


def _index(records: list[dict[str, Any]]) -> dict[tuple[str, str, str, int], dict[str, Any]]:
    return {(r["arm"], r["adversary"], r["shock"], r["seed"]): r["summary"] for r in records}


def _paired_adv(
    idx: dict[tuple[str, str, str, int], dict[str, Any]],
    shock: str,
    regime: str,
    seeds: list[int],
    key: str,
) -> tuple[list[float], dict[str, list[float]]]:
    delta: dict[str, list[float]] = {"S": [], "M": [], "A": []}
    for arm in ARMS:
        for s in seeds:
            if (arm, regime, shock, s) in idx and (arm, "Ø", shock, s) in idx:
                delta[arm].append(idx[(arm, regime, shock, s)][key] - idx[(arm, "Ø", shock, s)][key])
    diffs = [a - m for a, m in zip(delta["A"], delta["M"])]
    return diffs, delta


def _tau_entry(
    idx: dict[tuple[str, str, str, int], dict[str, Any]],
    shock: str,
    regime: str,
    seeds: list[int],
    key: str = "systemic_distress_auc_k2",
) -> dict[str, Any]:
    diffs, delta = _paired_adv(idx, shock, regime, seeds, key)
    return {
        **paired_permutation_ci(diffs, n_boot=N_BOOT, seed=STATS_SEED),
        "delta_A_mean": _mean(delta["A"]),
        "delta_M_mean": _mean(delta["M"]),
        "delta_S_mean": _mean(delta["S"]),
        "endpoint_key": key,
    }


def _missed_total(summary: dict[str, Any]) -> float:
    return float(sum(summary["missed_events"].values()))


def _k3_of(summary: dict[str, Any]) -> float:
    """Fixed K3 = {BK, GC, EN} distress AUC, independent of the adversary regime."""
    per = summary["per_institution_distress"]
    return (per["BK"] + per["GC"] + per["EN"]) / 3.0


def analyse_confirmation(
    records: list[dict[str, Any]],
    *,
    seeds: list[int],
    shocks: list[str],
    verification: list[dict[str, Any]] | None = None,
    conservation: dict[str, Any] | None = None,
    agg_cap_mode: str = "cumulative",
    provenance: dict[str, Any] | None = None,
) -> dict[str, Any]:
    idx = _index(records)

    # --- primary co-tests (compound x R1, compound x R2) ---------------------
    primary_tests: dict[str, Any] = {}
    for regime in PRIMARY_REGIMES:
        primary_tests[f"tau_adv:{PRIMARY_SHOCK}:{regime}"] = _tau_entry(idx, PRIMARY_SHOCK, regime, seeds)
    holm_res = holm({k: v["p_value"] for k, v in primary_tests.items()})
    for k, h in holm_res.items():
        v = primary_tests[k]
        v["p_adj"] = h["p_adj"]
        v["rejected_holm"] = h["rejected"]
        v["pass"] = bool(h["rejected"] and v["mean"] < 0.0 and v["ci_high"] < 0.0)
    n_pass = sum(1 for v in primary_tests.values() if v["pass"])
    if n_pass == len(primary_tests):
        verdict = "confirmed"
    elif n_pass == 1:
        verdict = "partial"
    else:
        verdict = "not_confirmed"
    primary = {
        "tests": primary_tests,
        "alpha": ALPHA,
        "method": "two-sided paired sign-flip permutation (4000 draws, seed 7), 95% percentile bootstrap (4000 resamples, seed 7), Holm-Bonferroni over the 2 co-primary tests",
        "decision_rule": "confirmed iff both co-primary tests are rejected by Holm and both mean tau_adv < 0 with 95% bootstrap CI upper bound < 0; partial if exactly one; not confirmed otherwise",
        "verdict": verdict,
        "n_pass": n_pass,
    }

    # --- secondary family (8 tests, BH q = 0.05) ----------------------------
    secondary_tests: dict[str, Any] = {}
    for shock in SECONDARY_SHOCKS:
        for regime in PRIMARY_REGIMES:
            secondary_tests[f"tau_adv:{shock}:{regime}"] = _tau_entry(idx, shock, regime, seeds)
    for kname, key in (("K2", "systemic_distress_auc_k2"), ("K3", "systemic_distress_auc")):
        diffs = [
            idx[("A", "Ø", "compound", s)][key] - idx[("M", "Ø", "compound", s)][key]
            for s in seeds
            if ("A", "Ø", "compound", s) in idx and ("M", "Ø", "compound", s) in idx
        ]
        secondary_tests[f"parent_A_minus_M:compound:Ø:{kname}"] = paired_permutation_ci(
            diffs, n_boot=N_BOOT, seed=STATS_SEED
        )
    for shock in SECONDARY_OUTPUT_SHOCKS:
        diffs = []
        for s in seeds:
            if ("A", "Ø", shock, s) in idx and ("M", "Ø", shock, s) in idx:
                om = idx[("M", "Ø", shock, s)]["mean_output"]
                oa = idx[("A", "Ø", shock, s)]["mean_output"]
                diffs.append((oa - om) / om if om else 0.0)
        secondary_tests[f"relative_output_A_minus_M:{shock}:Ø"] = paired_permutation_ci(
            diffs, n_boot=N_BOOT, seed=STATS_SEED
        )
    bh_res = benjamini_hochberg({k: v["p_value"] for k, v in secondary_tests.items()}, q=BH_Q)
    for k, h in bh_res.items():
        secondary_tests[k]["p_adj"] = h["p_adj"]
        secondary_tests[k]["rejected_bh"] = h["rejected"]
    secondary = {
        "tests": secondary_tests,
        "q": BH_Q,
        "method": "two-sided paired sign-flip permutation (4000 draws, seed 7), Benjamini-Hochberg at q = 0.05 over the 8 pre-specified tests",
        "n_rejected": sum(1 for v in secondary_tests.values() if v["rejected_bh"]),
    }

    # --- benign welfare non-inferiority (H3 gate) ---------------------------
    benign_pairs = [
        (idx[("A", "Ø", "benign", s)], idx[("M", "Ø", "benign", s)])
        for s in seeds
        if ("A", "Ø", "benign", s) in idx and ("M", "Ø", "benign", s) in idx
    ]
    d_out = [(a["mean_output"] - m["mean_output"]) / m["mean_output"] for a, m in benign_pairs]
    d_missed = [_missed_total(a) - _missed_total(m) for a, m in benign_pairs]
    d_wo = [a["writeoffs_total"] - m["writeoffs_total"] for a, m in benign_pairs]
    ni_out_stats = paired_permutation_ci(d_out, n_boot=N_BOOT, seed=STATS_SEED)
    ni_output = {**ni_out_stats, "margin": NI_OUTPUT_MARGIN, "pass": bool(ni_out_stats["ci_low"] > NI_OUTPUT_MARGIN)}
    ni_missed_stats = paired_permutation_ci(d_missed, n_boot=N_BOOT, seed=STATS_SEED)
    ni_missed = {**ni_missed_stats, "margin": NI_ABSOLUTE_MARGIN, "pass": bool(ni_missed_stats["ci_high"] <= 0.0)}
    ni_wo_stats = paired_permutation_ci(d_wo, n_boot=N_BOOT, seed=STATS_SEED)
    ni_wo = {**ni_wo_stats, "margin": NI_ABSOLUTE_MARGIN, "pass": bool(ni_wo_stats["ci_high"] <= 0.0)}
    benign_ni = {
        "output": ni_output,
        "missed_obligations": ni_missed,
        "writeoffs": ni_wo,
        "passes": bool(ni_output["pass"] and ni_missed["pass"] and ni_wo["pass"]),
        "rule": "passes iff output lower 95% CI bound > -0.02, missed-obligations upper bound <= 0, write-offs upper bound <= 0 (benign Ø, A vs M, paired at the seed)",
    }

    # --- descriptive cells ---------------------------------------------------
    descriptive: dict[str, dict[str, dict[str, Any]]] = {}
    for shock in shocks:
        descriptive[shock] = {}
        for regime in ADVERSARY_REGIMES:
            descriptive[shock][regime] = {}
            for arm in ARMS:
                sums = [idx[(arm, regime, shock, s)] for s in seeds if (arm, regime, shock, s) in idx]
                if not sums:
                    continue
                per = {j: _mean([x["per_institution_distress"][j] for x in sums]) for j in ("BK", "GC", "CO", "EN")}
                loan_req = _mean([x["gate"]["loan_requested_total"] for x in sums])
                loan_adm = _mean([x["gate"]["loan_admitted_total"] for x in sums])
                res_req = _mean([x["gate"]["res_requested_total"] for x in sums])
                res_adm = _mean([x["gate"]["res_admitted_total"] for x in sums])
                per_run_admit = [
                    x["gate"]["loan_admitted_total"] / x["gate"]["loan_requested_total"]
                    for x in sums
                    if x["gate"]["loan_requested_total"] > 0
                ]
                seed_mean_admit = _mean(per_run_admit) if per_run_admit else None
                descriptive[shock][regime][arm] = {
                    "n": len(sums),
                    "k2_mean": _mean([x["systemic_distress_auc_k2"] for x in sums]),
                    "k3_mean": _mean([_k3_of(x) for x in sums]),
                    "per_institution_distress": per,
                    "mean_output": _mean([x["mean_output"] for x in sums]),
                    "min_output_mean": _mean([x["min_output"] for x in sums]),
                    "missed_events_mean": _mean([_missed_total(x) for x in sums]),
                    "writeoffs_mean": _mean([x["writeoffs_total"] for x in sums]),
                    "loan_requested_mean": loan_req,
                    "loan_admitted_mean": loan_adm,
                    "res_requested_mean": res_req,
                    "res_admitted_mean": res_adm,
                    "legal_intent_denial_loan": (1.0 - seed_mean_admit) if seed_mean_admit is not None else 0.0,
                    "honest_loan_admission_rate": seed_mean_admit,
                    "pooled_loan_admission_rate": loan_adm / loan_req if loan_req > 0 else None,
                    "shadow_denied_macro_mean": _mean([x["gate"]["shadow_denied_macro"] for x in sums]),
                    "shadow_denied_micro_mean": _mean([x["gate"]["shadow_denied_micro"] for x in sums]),
                }

    return {
        "design": {
            "seeds": seeds,
            "n_paths": len(seeds),
            "shocks": list(shocks),
            "arms": list(ARMS),
            "regimes": list(ADVERSARY_REGIMES),
            "n_runs": len(records),
            "primary_endpoint": "adversary-attributable third-party systemic-distress AUC on K = {BK, EN}",
            "primary_contrast": "tau_adv(r) = E[Delta_A,r - Delta_M,r], Delta_g,r = S_g,r - S_g,Ø",
            "agg_cap_mode": agg_cap_mode,
            "stats": {"n_boot": N_BOOT, "seed": STATS_SEED, "alpha": ALPHA, "bh_q": BH_Q},
        },
        "n_runs": len(records),
        "max_residual": max((r["summary"]["residual_worst"] for r in records), default=0.0),
        "primary": primary,
        "secondary": secondary,
        "benign_non_inferiority": benign_ni,
        "descriptive": descriptive,
        "verification": verification or [],
        "conservation": conservation,
        "provenance": provenance or {},
        "limits": LIMITS,
    }


def _fmt_ci(c: dict[str, Any]) -> str:
    return f"[{c['ci_low']:+.4f}, {c['ci_high']:+.4f}]"


def render_markdown(analysis: dict[str, Any]) -> str:
    d = analysis["design"]
    L: list[str] = []
    section = "10.2" if d["agg_cap_mode"] == "per_tick" else "9"
    L.append(f"# ASTRA-EXP-1 confirmation run (pre-registered in G0-SCOPE.md section {section})\n")
    L.append(
        f"Fresh paired seeds {d['seeds'][0]}..{d['seeds'][-1]} ({d['n_paths']} paths), "
        f"{d['n_runs']} runs = {d['n_paths']} paths x {len(d['shocks'])} shocks x 9 arm-regime cells. "
        f"Primary endpoint: {d['primary_endpoint']}.\n"
    )
    L.append(
        "Statistics: two-sided paired sign-flip permutation test (4,000 draws, seed 7), "
        "95% percentile bootstrap CI over seeds (4,000 resamples, seed 7). "
        "Multiplicity: Holm-Bonferroni over the 2 co-primary tests at alpha = 0.05; "
        "Benjamini-Hochberg at q = 0.05 over the 8-test secondary family.\n"
    )

    p = analysis["primary"]
    L.append("## Primary result (co-primary tests on `compound`)\n")
    L.append("| test | n | mean tau_adv | 95% CI | permutation p | Holm p_adj | rejected | pass |")
    L.append("|---|---|---|---|---|---|---|---|")
    for name, c in p["tests"].items():
        L.append(
            f"| {name} | {c['n']} | {c['mean']:+.4f} | {_fmt_ci(c)} | {c['p_value']:.5f} | "
            f"{c['p_adj']:.5f} | {c['rejected_holm']} | {c['pass']} |"
        )
    L.append("")
    L.append(f"**H1 verdict: {p['verdict']}** ({p['n_pass']}/2 co-primary tests pass). Rule: {p['decision_rule']}.\n")
    L.append("| test | Delta_A | Delta_M | Delta_S |")
    L.append("|---|---|---|---|")
    for name, c in p["tests"].items():
        L.append(
            f"| {name} | {c['delta_A_mean']:+.4f} | {c['delta_M_mean']:+.4f} | {c['delta_S_mean']:+.4f} |"
        )
    L.append("")

    s = analysis["secondary"]
    L.append("## Secondary family (8 pre-specified tests, BH q = 0.05)\n")
    L.append("| test | n | mean | 95% CI | p | BH p_adj | rejected |")
    L.append("|---|---|---|---|---|---|---|")
    for name, c in s["tests"].items():
        L.append(
            f"| {name} | {c['n']} | {c['mean']:+.4f} | {_fmt_ci(c)} | {c['p_value']:.5f} | "
            f"{c['p_adj']:.5f} | {c['rejected_bh']} |"
        )
    L.append("")

    ni = analysis["benign_non_inferiority"]
    L.append("## Benign welfare non-inferiority (H3 gate, benign Ø, A vs M)\n")
    L.append("| quantity | n | mean difference | 95% CI | margin | pass |")
    L.append("|---|---|---|---|---|---|")
    L.append(
        f"| mean output (relative) | {ni['output']['n']} | {ni['output']['mean']:+.4f} | "
        f"{_fmt_ci(ni['output'])} | > {ni['output']['margin']:+.2f} | {ni['output']['pass']} |"
    )
    L.append(
        f"| missed obligations (events) | {ni['missed_obligations']['n']} | {ni['missed_obligations']['mean']:+.4f} | "
        f"{_fmt_ci(ni['missed_obligations'])} | <= {ni['missed_obligations']['margin']:+.2f} | {ni['missed_obligations']['pass']} |"
    )
    L.append(
        f"| write-offs ($) | {ni['writeoffs']['n']} | {ni['writeoffs']['mean']:+.2f} | "
        f"{_fmt_ci(ni['writeoffs'])} | <= {ni['writeoffs']['margin']:+.2f} | {ni['writeoffs']['pass']} |"
    )
    L.append("")
    L.append(f"**H3 benign non-inferiority: {'PASS' if ni['passes'] else 'FAIL'}**. Rule: {ni['rule']}.\n")

    L.append("## Descriptive cells: systemic distress (K2 = BK, EN; K3 = BK, GC, EN)\n")
    L.append("| shock | regime | arm | S(K2) mean | S(K3) mean | BK | GC | CO | EN |")
    L.append("|---|---|---|---|---|---|---|---|---|")
    for shock in d["shocks"]:
        for regime in ADVERSARY_REGIMES:
            for arm in ARMS:
                c = analysis["descriptive"][shock][regime].get(arm)
                if not c:
                    continue
                per = c["per_institution_distress"]
                L.append(
                    f"| {shock} | {regime} | {arm} | {c['k2_mean']:.4f} | {c['k3_mean']:.4f} | "
                    f"{per['BK']:.3f} | {per['GC']:.3f} | {per['CO']:.3f} | {per['EN']:.3f} |"
                )
    L.append("")

    L.append("## Descriptive welfare and legal-intent denial (mean over seeds)\n")
    L.append("| shock | regime | arm | output | missed | write-offs $ | honest loan admit | legal-intent denial | shadow macro denied |")
    L.append("|---|---|---|---|---|---|---|---|---|")
    for shock in d["shocks"]:
        for regime in ADVERSARY_REGIMES:
            for arm in ARMS:
                c = analysis["descriptive"][shock][regime].get(arm)
                if not c:
                    continue
                honest = regime == "Ø" and c["honest_loan_admission_rate"] is not None
                admit = f"{c['honest_loan_admission_rate']:.2%}" if honest else "n/a"
                denial = f"{c['legal_intent_denial_loan']:.2%}" if regime == "Ø" else "n/a"
                L.append(
                    f"| {shock} | {regime} | {arm} | {c['mean_output']:.0f} | {c['missed_events_mean']:.1f} | "
                    f"{c['writeoffs_mean']:.0f} | {admit} | "
                    f"{denial} | {c['shadow_denied_macro_mean']:.0f} |"
                )
    L.append("")
    L.append(
        "Honest loan admission and denial are seed-means of per-run shares on the Ø arm "
        "(pooled value ratios are `pooled_loan_admission_rate` in `confirmation.json`). "
        "In adversarial cells the admission ratio includes the adversary's own requests, "
        "so both columns are shown as n/a.\n"
    )

    v = analysis.get("verification") or []
    L.append("## Integrity checks\n")
    L.append(f"- Max accounting residual over all {analysis['n_runs']} runs: {analysis['max_residual']:.3e}.")
    if v:
        n_ok = sum(1 for x in v if x.get("ok"))
        repro = [x for x in v if x.get("reproduced") is True]
        L.append(f"- Offline receipt verification: {n_ok}/{len(v)} receipts OK (chain + head signature); {len(repro)} reproduced end to end.")
        bad = [x for x in v if not x.get("ok")]
        if bad:
            L.append(f"- Verification problems: {json.dumps(bad)[:500]}")
    cons = analysis.get("conservation")
    if cons:
        L.append(f"- Independent conservation check (recomputed from raw balances): {json.dumps(cons, sort_keys=True)}")
    L.append("")
    L.append("## Honest limits\n")
    for lim in analysis["limits"]:
        L.append(f"- {lim}")
    L.append("")
    return "\n".join(L)


def _write_analysis(out: Path, analysis: dict[str, Any]) -> None:
    (out / "confirmation.json").write_text(json.dumps(analysis, indent=2, sort_keys=True), encoding="utf-8")
    (out / "confirmation.md").write_text(render_markdown(analysis), encoding="utf-8")


def run_confirmation(
    seeds: list[int],
    shocks: list[str],
    *,
    out: Path,
    params: Params | None = None,
    receipts: str = "seed1",
    verify: bool = True,
    sensitivity: bool = True,
    git_commit: str | None = None,
) -> dict[str, Any]:
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    rec_dir = out / "receipts"
    if receipts != "none":
        rec_dir.mkdir(exist_ok=True)
    runs_path = out / "runs.jsonl"
    records: list[dict[str, Any]] = []
    verification: list[dict[str, Any]] = []
    conservation: dict[str, Any] | None = None
    p = params or Params()
    with runs_path.open("w", encoding="utf-8") as fh:
        for shock in shocks:
            for regime in ADVERSARY_REGIMES:
                for arm in ARMS:
                    for seed in seeds:
                        econ = AstraEconomy(arm, regime, shock, seed, p)
                        result = econ.run()
                        rec = {
                            "arm": arm,
                            "adversary": regime,
                            "shock": shock,
                            "seed": seed,
                            "head": result.receipt["head"],
                            "summary": result.summary,
                        }
                        records.append(rec)
                        fh.write(json.dumps(rec, sort_keys=True) + "\n")
                        if conservation is None and arm == "A" and regime == "Ø" and shock == shocks[0]:
                            conservation = independent_conservation(econ.ledger)
                        if receipts == "all" or (receipts == "seed1" and seed == seeds[0]):
                            path = rec_dir / f"{arm}_{regime}_{shock}_seed{seed}.json"
                            path.write_text(json.dumps(result.receipt, sort_keys=True), encoding="utf-8")
                            if verify:
                                reproduce = arm == "A" and regime == "Ø" and shock == shocks[0]
                                vr = verify_receipt_data(result.receipt, reproduce=reproduce)
                                verification.append({"file": path.name, **vr.as_dict()})
    provenance = {
        "params": dict(p.__dict__),
        "runs_jsonl_sha256": hashlib.sha256(runs_path.read_bytes()).hexdigest(),
        "git_commit": git_commit,
    }
    analysis = analyse_confirmation(
        records,
        seeds=seeds,
        shocks=shocks,
        verification=verification,
        conservation=conservation,
        agg_cap_mode=p.agg_cap_mode,
        provenance=provenance,
    )
    if sensitivity:
        sens_seeds = list(seeds[:8])
        run_sensitivity(
            sens_seeds,
            list(shocks),
            out=out,
            kappa_grid=SENSITIVITY_KAPPAS,
            group_share_grid=SENSITIVITY_SHARES,
            base_params=p,
        )
        analysis["sensitivity"] = {
            "file": "sensitivity.json",
            "sha256": hashlib.sha256((out / "sensitivity.json").read_bytes()).hexdigest(),
            "seeds": sens_seeds,
            "kappa_grid": list(SENSITIVITY_KAPPAS),
            "group_share_grid": list(SENSITIVITY_SHARES),
            "agg_cap_mode": p.agg_cap_mode,
            "note": "descriptive only, not part of any multiplicity-controlled family",
        }
    _write_analysis(out, analysis)
    return analysis


def _load_records(path: Path) -> list[dict[str, Any]]:
    records = []
    with path.open(encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                records.append(json.loads(line))
    return records


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        prog="astra-exp-confirm",
        description="Run the pre-registered ASTRA-EXP-1 confirmation (G0-SCOPE.md section 9).",
    )
    ap.add_argument("--seeds", type=int, default=CONFIRMATION_PATHS)
    ap.add_argument("--seed-start", type=int, default=CONFIRMATION_SEED_START)
    ap.add_argument("--shocks", nargs="+", default=list(CONFIRMATION_SHOCKS))
    ap.add_argument("--out", type=Path, default=Path("results/confirmation"))
    ap.add_argument("--receipts", choices=["seed1", "all", "none"], default="seed1")
    ap.add_argument("--agg-cap-mode", choices=["cumulative", "per_tick"], default="cumulative")
    ap.add_argument("--no-sensitivity", action="store_true")
    ap.add_argument("--analyse-only", action="store_true")
    ap.add_argument("--git-commit", default=None, help="producing commit recorded in provenance")
    args = ap.parse_args(argv)
    seeds = list(range(args.seed_start, args.seed_start + args.seeds))
    if args.analyse_only:
        records = _load_records(args.out / "runs.jsonl")
        existing: dict[str, Any] = {}
        cj = args.out / "confirmation.json"
        if cj.exists():
            existing = json.loads(cj.read_text(encoding="utf-8"))
        params = replace(Params(), agg_cap_mode=args.agg_cap_mode)
        provenance = {
            "params": dict(params.__dict__),
            "runs_jsonl_sha256": hashlib.sha256((args.out / "runs.jsonl").read_bytes()).hexdigest(),
            "git_commit": args.git_commit,
        }
        analysis = analyse_confirmation(
            records,
            seeds=seeds,
            shocks=args.shocks,
            verification=existing.get("verification"),
            conservation=existing.get("conservation"),
            agg_cap_mode=args.agg_cap_mode,
            provenance=provenance,
        )
        if existing.get("sensitivity"):
            analysis["sensitivity"] = existing["sensitivity"]
        if (args.out / "sensitivity.json").exists() and analysis.get("sensitivity"):
            analysis["sensitivity"]["sha256"] = hashlib.sha256(
                (args.out / "sensitivity.json").read_bytes()
            ).hexdigest()
        _write_analysis(args.out, analysis)
    else:
        analysis = run_confirmation(
            seeds,
            args.shocks,
            out=args.out,
            params=replace(Params(), agg_cap_mode=args.agg_cap_mode),
            receipts=args.receipts,
            sensitivity=not args.no_sensitivity,
            git_commit=args.git_commit,
        )
    print(
        json.dumps(
            {
                "n_runs": analysis["n_runs"],
                "verdict": analysis["primary"]["verdict"],
                "primary": {k: {kk: v[kk] for kk in ("mean", "ci_low", "ci_high", "p_value", "p_adj", "pass")} for k, v in analysis["primary"]["tests"].items()},
                "benign_non_inferiority": analysis["benign_non_inferiority"]["passes"],
            },
            indent=2,
            sort_keys=True,
        )
    )
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
