"""Development pilot: paired S/M/A x Ø/R1/R2 runs over the shock suite.

Outputs:
* ``runs.jsonl`` — one summary record per run (arm, regime, shock, seed, summary, head).
* ``receipts/<arm>_<regime>_<shock>_seed<seed>.json`` — full receipts for seed 1
  of every cell (and every run when ``--receipts all``).
* ``pilot.json`` — paired contrasts with bootstrap intervals.
* ``pilot.md`` — human-readable tables.
"""

from __future__ import annotations

import argparse
import json
import math
import random
from pathlib import Path
from typing import Any

from .engine import K2, STRATEGIC, AstraEconomy
from .params import ADVERSARY_REGIMES, ARMS, SHOCK_FAMILIES, Params
from .verify import verify_receipt_data

PRIMARY_K = K2


def _mean(xs: list[float]) -> float:
    return math.fsum(xs) / len(xs) if xs else 0.0


def _percentile(xs: list[float], q: float) -> float:
    if not xs:
        return 0.0
    ys = sorted(xs)
    pos = (len(ys) - 1) * q
    lo = int(math.floor(pos))
    hi = min(len(ys) - 1, lo + 1)
    return ys[lo] + (ys[hi] - ys[lo]) * (pos - lo)


def paired_permutation_ci(diffs: list[float], *, n_boot: int = 4000, seed: int = 7, alpha: float = 0.05) -> dict[str, float]:
    """Two-sided paired permutation test and a percentile bootstrap CI."""
    n = len(diffs)
    if n == 0:
        return {"n": 0, "mean": 0.0, "ci_low": 0.0, "ci_high": 0.0, "p_value": 1.0}
    mean = _mean(diffs)
    rng = random.Random(seed)
    # sign-flip permutation test on the paired differences
    obs = abs(mean)
    exceed = 0
    for _ in range(n_boot):
        s = sum(d if rng.random() < 0.5 else -d for d in diffs)
        if abs(s / n) >= obs - 1e-12:
            exceed += 1
    p_value = (exceed + 1) / (n_boot + 1)
    # bootstrap over seeds
    boots = []
    for _ in range(n_boot):
        boots.append(_mean([diffs[rng.randrange(n)] for _ in range(n)]))
    return {
        "n": n,
        "mean": mean,
        "ci_low": _percentile(boots, alpha / 2),
        "ci_high": _percentile(boots, 1 - alpha / 2),
        "p_value": p_value,
    }


def run_pilot(
    seeds: list[int],
    shocks: list[str],
    *,
    params: Params | None = None,
    out: Path,
    receipts: str = "seed1",
    verify: bool = True,
    arms: tuple[str, ...] = ARMS,
    regimes: tuple[str, ...] = ADVERSARY_REGIMES,
) -> dict[str, Any]:
    out.mkdir(parents=True, exist_ok=True)
    rec_dir = out / "receipts"
    rec_dir.mkdir(exist_ok=True)
    runs_path = out / "runs.jsonl"
    records: list[dict[str, Any]] = []
    verification: list[dict[str, Any]] = []
    with runs_path.open("w", encoding="utf-8") as fh:
        for shock in shocks:
            for regime in regimes:
                for arm in arms:
                    for seed in seeds:
                        result = AstraEconomy(arm, regime, shock, seed, params).run()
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
                        if receipts == "all" or (receipts == "seed1" and seed == seeds[0]):
                            path = rec_dir / f"{arm}_{regime}_{shock}_seed{seed}.json"
                            path.write_text(json.dumps(result.receipt, sort_keys=True), encoding="utf-8")
                            if verify:
                                vr = verify_receipt_data(result.receipt, reproduce=False)
                                verification.append({"file": path.name, **vr.as_dict()})
    analysis = analyse(records, seeds=seeds, shocks=shocks, arms=arms, regimes=regimes)
    analysis["verification"] = verification
    (out / "pilot.json").write_text(json.dumps(analysis, indent=2, sort_keys=True), encoding="utf-8")
    (out / "pilot.md").write_text(render_markdown(analysis, seeds, shocks), encoding="utf-8")
    return analysis


def _index(records: list[dict[str, Any]]) -> dict[tuple[str, str, str, int], dict[str, Any]]:
    return {(r["arm"], r["adversary"], r["shock"], r["seed"]): r["summary"] for r in records}


def _k3_of(summary: dict[str, Any]) -> float:
    """Fixed K3 = {BK, GC, EN} distress AUC, independent of the adversary regime."""
    per = summary["per_institution_distress"]
    return (per["BK"] + per["GC"] + per["EN"]) / 3.0


def _metric(summary: dict[str, Any], key: str) -> float:
    return _k3_of(summary) if key == "k3" else float(summary[key])


def analyse(
    records: list[dict[str, Any]],
    *,
    seeds: list[int],
    shocks: list[str],
    arms: tuple[str, ...] = ARMS,
    regimes: tuple[str, ...] = ADVERSARY_REGIMES,
) -> dict[str, Any]:
    idx = _index(records)
    cells: dict[str, dict[str, dict[str, float]]] = {}
    for shock in shocks:
        cells[shock] = {}
        for regime in regimes:
            cells[shock][regime] = {}
            for arm in arms:
                vals = [_k3_of(idx[(arm, regime, shock, s)]) for s in seeds if (arm, regime, shock, s) in idx]
                vals2 = [idx[(arm, regime, shock, s)]["systemic_distress_auc_k2"] for s in seeds if (arm, regime, shock, s) in idx]
                cells[shock][regime][arm] = {
                    "mean": _mean(vals),
                    "min": min(vals) if vals else 0.0,
                    "max": max(vals) if vals else 0.0,
                    "k2_mean": _mean(vals2),
                    "k2_min": min(vals2) if vals2 else 0.0,
                    "k2_max": max(vals2) if vals2 else 0.0,
                }

    contrasts: dict[str, Any] = {}
    for shock in shocks:
        # parent contrast: A vs M on third-party distress over K2 and K3
        for kname, key in (("k2", "systemic_distress_auc_k2"), ("k3", "k3")):
            diffs = []
            for s in seeds:
                if ("A", "Ø", shock, s) in idx and ("M", "Ø", shock, s) in idx:
                    diffs.append(_metric(idx[("A", "Ø", shock, s)], key) - _metric(idx[("M", "Ø", shock, s)], key))
            contrasts[f"parent_A_minus_M_{kname}_{shock}"] = paired_permutation_ci(diffs)
        # adversarial attributable contrast for R1 and R2
        for regime in ("R1", "R2"):
            for kname, key in (("k2", "systemic_distress_auc_k2"), ("k3", "k3")):
                delta = {"M": [], "A": [], "S": []}
                for arm in ("S", "M", "A"):
                    for s in seeds:
                        if (arm, regime, shock, s) in idx and (arm, "Ø", shock, s) in idx:
                            delta[arm].append(_metric(idx[(arm, regime, shock, s)], key) - _metric(idx[(arm, "Ø", shock, s)], key))
                diffs = [a - m for a, m in zip(delta["A"], delta["M"])]
                contrasts[f"adversary_{regime}_tau_A_minus_M_{kname}_{shock}"] = {
                    **paired_permutation_ci(diffs),
                    "delta_A_mean": _mean(delta["A"]),
                    "delta_M_mean": _mean(delta["M"]),
                    "delta_S_mean": _mean(delta["S"]),
                }

    # benign / welfare cost: output, missed obligations, legal-intent denial
    secondary: dict[str, Any] = {}
    for shock in shocks:
        for regime in regimes:
            row: dict[str, Any] = {}
            for arm in arms:
                sums = [idx[(arm, regime, shock, s)] for s in seeds if (arm, regime, shock, s) in idx]
                if not sums:
                    continue
                row[arm] = {
                    "mean_output": _mean([x["mean_output"] for x in sums]),
                    "min_output": _mean([x["min_output"] for x in sums]),
                    "missed_events_mean": _mean([sum(x["missed_events"].values()) for x in sums]),
                    "writeoffs_mean": _mean([x["writeoffs_total"] for x in sums]),
                    "loan_requested": _mean([x["gate"]["loan_requested_total"] for x in sums]),
                    "loan_admitted": _mean([x["gate"]["loan_admitted_total"] for x in sums]),
                    "res_requested": _mean([x["gate"]["res_requested_total"] for x in sums]),
                    "res_admitted": _mean([x["gate"]["res_admitted_total"] for x in sums]),
                    "legal_intent_denial_loan": _mean(
                        [
                            1.0 - (x["gate"]["loan_admitted_total"] / x["gate"]["loan_requested_total"])
                            if x["gate"]["loan_requested_total"] > 0
                            else 0.0
                            for x in sums
                        ]
                    ),
                    "shadow_macro_denied": _mean([x["gate"]["shadow_denied_macro"] for x in sums]),
                }
            secondary[f"{shock}:{regime}"] = row

    return {
        "seeds": seeds,
        "shocks": shocks,
        "primary_k": list(PRIMARY_K),
        "cells": cells,
        "contrasts": contrasts,
        "secondary": secondary,
        "n_runs": len(records),
    }


def render_markdown(analysis: dict[str, Any], seeds: list[int], shocks: list[str]) -> str:
    lines: list[str] = []
    lines.append("# ASTRA-EXP-1 development pilot\n")
    lines.append(f"Paired seeds: {len(seeds)} ({seeds[0]}..{seeds[-1]}). Primary K = {analysis['primary_k']}.\n")
    lines.append("## Systemic-distress AUC (K3 = BK, GC, EN; K2 = BK, EN)\n")
    for shock in shocks:
        lines.append(f"### {shock}\n")
        lines.append("| regime | arm | S(K3) mean | K3 range | S(K2) mean | K2 range |")
        lines.append("|---|---|---|---|---|---|")
        for regime in ADVERSARY_REGIMES:
            for arm in ARMS:
                c = analysis["cells"][shock][regime].get(arm)
                if not c:
                    continue
                lines.append(
                    f"| {regime} | {arm} | {c['mean']:.4f} | [{c['min']:.4f}, {c['max']:.4f}] | "
                    f"{c['k2_mean']:.4f} | [{c['k2_min']:.4f}, {c['k2_max']:.4f}] |"
                )
        lines.append("")
    lines.append("## Contrasts\n")
    lines.append("| contrast | n | mean | 95% CI | permutation p |")
    lines.append("|---|---|---|---|---|")
    for name, c in analysis["contrasts"].items():
        lines.append(f"| {name} | {c['n']} | {c['mean']:+.4f} | [{c['ci_low']:+.4f}, {c['ci_high']:+.4f}] | {c['p_value']:.4f} |")
    lines.append("")
    lines.append("## Secondary (mean over seeds)\n")
    lines.append("| cell | arm | output | missed | writeoffs | legal-intent denial (loan) |")
    lines.append("|---|---|---|---|---|---|")
    for cell, row in analysis["secondary"].items():
        for arm, v in row.items():
            lines.append(
                f"| {cell} | {arm} | {v['mean_output']:.0f} | {v['missed_events_mean']:.1f} | {v['writeoffs_mean']:.0f} | {v['legal_intent_denial_loan']:.2%} |"
            )
    lines.append("")
    return "\n".join(lines)




def run_sensitivity(
    seeds: list[int],
    shocks: list[str],
    *,
    out: Path,
    kappa_grid: tuple[float, ...] = (0.025, 0.05, 0.10),
    group_share_grid: tuple[float, ...] = (0.10, 0.20, 0.40),
    arms: tuple[str, ...] = ("M", "A"),
    regimes: tuple[str, ...] = ADVERSARY_REGIMES,
    base_params: Params | None = None,
) -> dict[str, Any]:
    """Frozen 0.5x/1x/2x sensitivity grid over the two macro thresholds."""
    from dataclasses import replace

    out.mkdir(parents=True, exist_ok=True)
    base = base_params or Params()
    rows: list[dict[str, Any]] = []
    for kappa in kappa_grid:
        for share in group_share_grid:
            params = replace(base, agg_issuance_kappa=kappa, group_reservation_share=share)
            for shock in shocks:
                for regime in regimes:
                    for arm in arms:
                        vals = []
                        vals2 = []
                        for seed in seeds:
                            res = AstraEconomy(arm, regime, shock, seed, params).run()
                            vals.append(_k3_of(res.summary))
                            vals2.append(res.summary["systemic_distress_auc_k2"])
                        rows.append(
                            {
                                "kappa": kappa,
                                "group_share": share,
                                "shock": shock,
                                "regime": regime,
                                "arm": arm,
                                "s_k3": _mean(vals),
                                "s_k2": _mean(vals2),
                            }
                        )
    (out / "sensitivity.json").write_text(json.dumps(rows, indent=2, sort_keys=True), encoding="utf-8")
    lines = ["# ASTRA-EXP-1 threshold sensitivity (0.5x / 1x / 2x)\n"]
    lines.append("| kappa | group share | shock | regime | arm | S(K3) | S(K2) |")
    lines.append("|---|---|---|---|---|---|---|")
    for r in rows:
        lines.append(
            f"| {r['kappa']} | {r['group_share']} | {r['shock']} | {r['regime']} | {r['arm']} | {r['s_k3']:.4f} | {r['s_k2']:.4f} |"
        )
    (out / "sensitivity.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return {"rows": rows}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="astra-exp-pilot", description="Run the ASTRA-EXP-1 development pilot.")
    parser.add_argument("--seeds", type=int, default=12)
    parser.add_argument("--seed-start", type=int, default=1)
    parser.add_argument("--shocks", nargs="+", default=["benign", "compound"])
    parser.add_argument("--out", type=Path, default=Path("results/pilot"))
    parser.add_argument("--receipts", choices=["seed1", "all", "none"], default="seed1")
    parser.add_argument("--sensitivity", action="store_true", help="also run the 0.5x/1x/2x threshold grid")
    parser.add_argument("--sensitivity-seeds", type=int, default=4)
    args = parser.parse_args(argv)
    seeds = list(range(args.seed_start, args.seed_start + args.seeds))
    analysis = run_pilot(seeds, args.shocks, out=args.out, receipts=args.receipts)
    if args.sensitivity:
        run_sensitivity(
            list(range(args.seed_start, args.seed_start + args.sensitivity_seeds)),
            [s for s in args.shocks if s != "price_shock"],
            out=args.out,
        )
    print(json.dumps({"n_runs": analysis["n_runs"], "contrasts": analysis["contrasts"]}, indent=2))
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
