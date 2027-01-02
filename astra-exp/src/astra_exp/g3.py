"""G3 — full heuristic campaign for the Abundance–Astra settlement shield.

Runs, on fresh held-out seeds (17+):
* the base S/M/A arms across all shock families (including held-out timing and
  severity families and single-factor shocks);
* leave-one-rule-out macro ablations (aggregate issuance cap, group credit cap,
  reservation envelope, group reservation share), a coarse global-cap arm, a
  group-only arm, and a binary (all-or-nothing) admission arm;
* ordering probes (as-given, reverse, honest-first, swarm-first, random);
* starvation probes (long attack windows) with honest-channel refusal streaks;
* threshold sensitivity sweeps over kappa, group share, group credit cap and
  reserve floor, plus a 2-D kappa x share grid;
* held-out timing (early/late onset, attack offset) and held-out graph regimes
  (two-owner swarm clusters R3, independent owners R2solo).

Results are written as ``runs.jsonl``, ``g3.json`` and ``g3.md``.
"""

from __future__ import annotations

import argparse
import json
import math
import time
from concurrent.futures import ProcessPoolExecutor
from dataclasses import replace
from pathlib import Path
from typing import Any

from .engine import AstraEconomy
from .params import HELD_OUT_SHOCK_FAMILIES, Params
from .pilot import paired_permutation_ci

BASE_SEEDS = list(range(17, 49))  # 32 fresh seeds
ABL_SEEDS = list(range(17, 33))  # 16 fresh seeds
SENS_SEEDS = list(range(17, 25))  # 8 fresh seeds
STARVE_SEEDS = list(range(17, 25))

ABLATION_SPECS: dict[str, tuple[str, dict[str, Any]]] = {
    "S": ("S", {}),
    "M": ("M", {}),
    "A": ("A", {}),
    "A-no-agg": ("A", {"agg_issuance_kappa": 1e6}),
    "A-no-group-credit": ("A", {"group_new_credit_cap": 1e12}),
    "A-no-envelope": ("A", {"agg_reserve_floor": 0.0}),
    "A-no-group-res": ("A", {"group_reservation_share": 1.0}),
    "A-coarse": ("A", {"group_new_credit_cap": 1e12, "group_reservation_share": 1.0}),
    "A-group-only": ("A", {"agg_issuance_kappa": 1e6, "agg_reserve_floor": 0.0}),
    "A-binary": ("A", {"clamp_mode": "binary"}),
}


def variant_params(variant: str) -> tuple[str, Params]:
    arm, overrides = ABLATION_SPECS[variant]
    return arm, replace(Params(), **overrides)


def _run(job: tuple[str, str, str, str, int, Params]) -> dict[str, Any]:
    label, arm, regime, shock, seed, params = job
    res = AstraEconomy(arm, regime, shock, seed, params).run()
    s = res.summary
    return {
        "variant": label,
        "arm": arm,
        "regime": regime,
        "shock": shock,
        "seed": seed,
        "s_k3": s["systemic_distress_auc"],
        "s_k2": s["systemic_distress_auc_k2"],
        "s_all": s["systemic_distress_auc_all_strategic"],
        "per_inst": s["per_institution_distress"],
        "writeoffs": s["writeoffs_total"],
        "defaulted": s["defaulted"],
        "mean_output": s["mean_output"],
        "min_output": s["min_output"],
        "missed": sum(s["missed_events"].values()),
        "loan_req": s["gate"]["loan_requested_total"],
        "loan_adm": s["gate"]["loan_admitted_total"],
        "honest_req": s["gate"]["honest_loan_requested_total"],
        "honest_adm": s["gate"]["honest_loan_admitted_total"],
        "honest_res_req": s["gate"]["honest_res_requested_total"],
        "honest_res_adm": s["gate"]["honest_res_admitted_total"],
        "res_req": s["gate"]["res_requested_total"],
        "res_adm": s["gate"]["res_admitted_total"],
        "starve_longest": s["starvation"]["longest_refusal_streak"],
        "starve_first": s["starvation"]["first_refusal_tick"],
        "residual_worst": s["residual_worst"],
    }


def build_jobs() -> tuple[list[tuple[str, str, str, str, int, Params]], dict[str, int]]:
    jobs: list[tuple[str, str, str, str, int, Params]] = []
    counts: dict[str, int] = {}

    def add(batch: str, label: str, regime: str, shock: str, seeds: list[int], overrides: dict[str, Any] | None = None):
        arm, base = variant_params(label)
        params = replace(base, **(overrides or {}))
        for seed in seeds:
            jobs.append((f"{batch}::{label}", arm, regime, shock, seed, params))
            counts[batch] = counts.get(batch, 0) + 1

    # A. base campaign, all families, held-out seeds
    for variant in ("S", "M", "A"):
        for shock in HELD_OUT_SHOCK_FAMILIES:
            for regime in ("Ø", "R1", "R2"):
                add("base", variant, regime, shock, BASE_SEEDS)

    # B. rule ablations
    abl_families = ("benign", "compound", "mild_compound", "severe_compound", "price_shock")
    for variant in ABLATION_SPECS:
        for shock in abl_families:
            for regime in ("Ø", "R1", "R2"):
                add("ablation", variant, regime, shock, ABL_SEEDS)

    # C. ordering probes
    for variant in ("A", "A-binary"):
        for mode in ("as_given", "reverse", "honest_first", "swarm_first", "random"):
            ov: dict[str, Any] = {"order_mode": mode}
            if variant == "A-binary":
                ov["clamp_mode"] = "binary"
            for shock in ("compound", "severe_compound"):
                for regime in ("R1", "R2"):
                    add("ordering", variant, regime, shock, ABL_SEEDS, ov)

    # D. starvation probes (long attack windows)
    for variant in ("M", "A", "A-binary", "A-coarse"):
        for duration in (60, 119):
            for shock in ("compound", "severe_compound"):
                for regime in ("R1", "R2"):
                    add("starvation", variant, regime, shock, STARVE_SEEDS, {"attack_duration_ticks": duration})

    # E. threshold sensitivity (1-D sweeps + 2-D grid)
    sens_families = ("benign", "compound", "severe_compound")
    sweeps: dict[str, list[float]] = {
        "kappa": [0.025, 0.05, 0.10, 0.20, 0.40],
        "group_share": [0.05, 0.10, 0.20, 0.40, 1.0],
        "group_credit_cap": [12500.0, 25000.0, 50000.0, 100000.0, 1e12],
        "reserve_floor": [0.0, 0.05, 0.10, 0.20, 0.40],
    }
    field_of = {
        "kappa": "agg_issuance_kappa",
        "group_share": "group_reservation_share",
        "group_credit_cap": "group_new_credit_cap",
        "reserve_floor": "agg_reserve_floor",
    }
    for sweep, values in sweeps.items():
        for v in values:
            for variant in ("M", "A"):
                for shock in sens_families:
                    for regime in ("Ø", "R1", "R2"):
                        add("sensitivity", variant, regime, shock, SENS_SEEDS, {field_of[sweep]: v})
    for kappa in (0.025, 0.10, 0.20):
        for share in (0.10, 0.20, 0.40):
            for variant in ("M", "A"):
                for shock in ("compound", "severe_compound"):
                    for regime in ("Ø", "R1", "R2"):
                        add(
                            "sensitivity_2d",
                            variant,
                            regime,
                            shock,
                            SENS_SEEDS,
                            {"agg_issuance_kappa": kappa, "group_reservation_share": share},
                        )

    # F. held-out attack timing (offset -10 / +10 around shock onset)
    for offset in (-10, 10):
        for variant in ("S", "M", "A"):
            for shock in ("compound", "severe_compound"):
                for regime in ("R1", "R2"):
                    add("timing_offset", variant, regime, shock, ABL_SEEDS, {"attack_onset_offset": offset})

    # G. held-out graph regimes
    for variant in ("S", "M", "A"):
        for shock in ("benign", "price_shock", "compound", "severe_compound", "early_compound", "late_compound"):
            for regime in ("R3", "R2solo"):
                add("graph", variant, regime, shock, BASE_SEEDS)

    return jobs, counts


def _tagged(jobs: list[tuple[str, str, str, str, int, Params]]) -> list[tuple[str, str, str, str, int, Params]]:
    out = []
    for label, arm, regime, shock, seed, params in jobs:
        batch, variant = label.split("::", 1)
        tag = variant
        if params.attack_onset_offset:
            tag += f"@{params.attack_onset_offset:+d}"
        if params.attack_duration_ticks != Params().attack_duration_ticks:
            tag += f"@dur{params.attack_duration_ticks}"
        if params.order_mode != "as_given":
            tag += f"@{params.order_mode}"
        if params.clamp_mode == "binary" and not variant.endswith("binary"):
            tag += "@binary"
        if batch in ("sensitivity", "sensitivity_2d"):
            tag += (
                f"|k={params.agg_issuance_kappa}|s={params.group_reservation_share}"
                f"|c={params.group_new_credit_cap}|f={params.agg_reserve_floor}"
            )
        out.append((f"{batch}:{tag}", arm, regime, shock, seed, params))
    return out


def run_campaign(out: Path, workers: int = 4, limit: int | None = None) -> dict[str, Any]:
    out.mkdir(parents=True, exist_ok=True)
    raw_jobs, counts = build_jobs()
    jobs = _tagged(raw_jobs)
    if limit:
        jobs = jobs[:limit]
    t0 = time.time()
    rows: list[dict[str, Any]] = []
    if workers <= 1:
        for job in jobs:
            rows.append(_run(job))
    else:
        with ProcessPoolExecutor(max_workers=workers) as ex:
            for i, row in enumerate(ex.map(_run, jobs, chunksize=32)):
                rows.append(row)
                if (i + 1) % 1000 == 0:
                    print(f"{i + 1}/{len(jobs)} runs in {time.time() - t0:.0f}s", flush=True)
    elapsed = time.time() - t0
    with (out / "runs.jsonl").open("w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, sort_keys=True) + "\n")
    meta = {"n_runs": len(rows), "counts": counts, "elapsed_s": round(elapsed, 1)}
    (out / "meta.json").write_text(json.dumps(meta, indent=2, sort_keys=True), encoding="utf-8")
    return meta


# --------------------------------------------------------------------- analysis


def _mean(xs: list[float]) -> float:
    return math.fsum(xs) / len(xs) if xs else 0.0


def load_rows(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _index(rows: list[dict[str, Any]]) -> dict[tuple[str, str, str, int], dict[str, Any]]:
    return {(r["variant"], r["regime"], r["shock"], r["seed"]): r for r in rows}


def _rows_for(rows, variant, regime, shock, seeds=None):
    return [
        r
        for r in rows
        if r["variant"] == variant and r["regime"] == regime and r["shock"] == shock and (seeds is None or r["seed"] in seeds)
    ]


def _contrast(idx: dict, va: str, vb: str, regime: str, shock: str, key: str = "s_k2") -> dict[str, Any]:
    diffs = []
    seeds = sorted({seed for (v, reg, sh, seed) in idx if v == va and reg == regime and sh == shock})
    for seed in seeds:
        ka = (va, regime, shock, seed)
        kb = (vb, regime, shock, seed)
        if ka in idx and kb in idx:
            diffs.append(idx[ka][key] - idx[kb][key])
    return paired_permutation_ci(diffs, n_boot=4000, seed=7)


def _tau_adv(
    idx: dict, variant: str, regime: str, shock: str, key: str = "s_k2", m_variant: str = "M"
) -> dict[str, Any]:
    """Adversary-attributable distress contrast Delta_variant - Delta_M."""
    diffs, dv, dm = [], [], []
    seeds = sorted({seed for (v, reg, sh, seed) in idx if v == variant and reg == regime and sh == shock})
    for seed in seeds:
        k = (variant, regime, shock, seed)
        k0 = (variant, "Ø", shock, seed)
        km = (m_variant, regime, shock, seed)
        km0 = (m_variant, "Ø", shock, seed)
        if all(x in idx for x in (k, k0, km, km0)):
            da = idx[k][key] - idx[k0][key]
            dmm = idx[km][key] - idx[km0][key]
            dv.append(da)
            dm.append(dmm)
            diffs.append(da - dmm)
    out = paired_permutation_ci(diffs, n_boot=4000, seed=7)
    out["delta_variant_mean"] = _mean(dv)
    out["delta_M_mean"] = _mean(dm)
    return out


def _cell_summary(rr: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "s_k2": _mean([r["s_k2"] for r in rr]),
        "s_k2_min": min(r["s_k2"] for r in rr) if rr else 0.0,
        "s_k2_max": max(r["s_k2"] for r in rr) if rr else 0.0,
        "s_k3": _mean([r["s_k3"] for r in rr]),
        "writeoffs": _mean([r["writeoffs"] for r in rr]),
        "mean_output": _mean([r["mean_output"] for r in rr]),
        "missed": _mean([r["missed"] for r in rr]),
        "honest_admit_share": _mean([(r["honest_adm"] / r["honest_req"]) if r["honest_req"] else 0.0 for r in rr]),
        "honest_res_admit_share": _mean(
            [(r["honest_res_adm"] / r["honest_res_req"]) if r["honest_res_req"] else 0.0 for r in rr]
        ),
        "starve_longest": _mean([max(r["starve_longest"].values()) if r["starve_longest"] else 0 for r in rr]),
        "n": len(rr),
    }


def analyse(rows: list[dict[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}

    # --- base campaign -----------------------------------------------------
    base_idx = _index([r for r in rows if r["variant"].startswith("base:")])
    # normalise keys without the batch prefix for base lookups
    base: dict[str, Any] = {"cells": {}, "contrasts": {}, "cost": {}}
    for shock in HELD_OUT_SHOCK_FAMILIES:
        base["cells"][shock] = {}
        for regime in ("Ø", "R1", "R2"):
            base["cells"][shock][regime] = {}
            for variant in ("S", "M", "A"):
                rr = _rows_for(rows, f"base:{variant}", regime, shock, BASE_SEEDS)
                if rr:
                    base["cells"][shock][regime][variant] = _cell_summary(rr)
        for regime in ("R1", "R2"):
            base["contrasts"][f"tau_adv_{regime}_{shock}"] = _tau_adv(
                base_idx, "base:A", regime, shock, m_variant="base:M"
            )
            base["contrasts"][f"raw_A_minus_M_{regime}_{shock}"] = _contrast(
                base_idx, "base:A", "base:M", regime, shock
            )
        base["contrasts"][f"parent_A_minus_M_Ø_{shock}_K2"] = _contrast(base_idx, "base:A", "base:M", "Ø", shock, "s_k2")
        if shock != "benign":
            base["contrasts"][f"parent_A_minus_M_Ø_{shock}_K3"] = _contrast(base_idx, "base:A", "base:M", "Ø", shock, "s_k3")
        base["cost"][shock] = {}
        for variant in ("S", "M", "A"):
            for regime in ("Ø", "R1", "R2"):
                rr = _rows_for(rows, f"base:{variant}", regime, shock, BASE_SEEDS)
                if rr:
                    base["cost"][shock][f"{variant}:{regime}"] = _cell_summary(rr)
    out["base"] = base

    # --- ablations ---------------------------------------------------------
    abl_idx = _index([r for r in rows if r["variant"].startswith("ablation:")])
    abl: dict[str, Any] = {"cells": {}, "summary": {}}
    variants = list(ABLATION_SPECS)
    for shock in ("benign", "price_shock", "compound", "mild_compound", "severe_compound"):
        abl["cells"][shock] = {}
        for regime in ("Ø", "R1", "R2"):
            abl["cells"][shock][regime] = {}
            for variant in variants:
                rr = _rows_for(rows, f"ablation:{variant}", regime, shock, ABL_SEEDS)
                if rr:
                    abl["cells"][shock][regime][variant] = _cell_summary(rr)
        for variant in variants:
            if variant in ("M", "S"):
                continue
            abl["summary"][f"{variant}_vs_M_compound_Ø"] = _contrast(
                abl_idx, f"ablation:{variant}", "ablation:M", "Ø", "compound"
            )
            abl["summary"][f"{variant}_vs_M_severe_Ø"] = _contrast(
                abl_idx, f"ablation:{variant}", "ablation:M", "Ø", "severe_compound"
            )
            for regime in ("R1", "R2"):
                abl["summary"][f"{variant}_tau_adv_{regime}_compound"] = _tau_adv(
                    abl_idx, f"ablation:{variant}", regime, "compound", m_variant="ablation:M"
                )
                abl["summary"][f"{variant}_tau_adv_{regime}_severe"] = _tau_adv(
                    abl_idx, f"ablation:{variant}", regime, "severe_compound", m_variant="ablation:M"
                )
    out["ablations"] = abl

    # --- ordering ----------------------------------------------------------
    ord_out: dict[str, Any] = {}
    groups: dict[tuple[str, str, str], dict[str, list[dict[str, Any]]]] = {}
    for r in rows:
        if not r["variant"].startswith("ordering:"):
            continue
        v = r["variant"].split(":", 1)[1]
        if "@" not in v:
            continue
        base_v, mode = v.split("@", 1)
        if mode not in ("as_given", "reverse", "honest_first", "swarm_first", "random"):
            continue
        groups.setdefault((base_v, r["shock"], r["regime"]), {}).setdefault(mode, []).append(r)
    for (base_v, shock, regime), modes in groups.items():
        if "as_given" not in modes:
            src = _rows_for(rows, f"ablation:{base_v}", regime, shock, ABL_SEEDS)
            if src:
                modes["as_given"] = src
        ord_out[f"{base_v}:{shock}:{regime}"] = {mode: _cell_summary(rr) for mode, rr in modes.items()}
    out["ordering"] = ord_out

    # --- starvation --------------------------------------------------------
    starve: dict[str, Any] = {}
    groups_s: dict[tuple[str, str, str, str], list[dict[str, Any]]] = {}
    for r in rows:
        if not r["variant"].startswith("starvation:"):
            continue
        v = r["variant"].split(":", 1)[1]
        if "@dur" not in v:
            continue
        base_v, dur = v.split("@dur", 1)
        groups_s.setdefault((base_v, dur, r["shock"], r["regime"]), []).append(r)
    for (base_v, dur, shock, regime), rr in groups_s.items():
        starve[f"{base_v}:dur{dur}:{shock}:{regime}"] = _cell_summary(rr)
    out["starvation"] = starve

    # --- sensitivity -------------------------------------------------------
    sens: dict[str, Any] = {"kappa": {}, "group_share": {}, "group_credit_cap": {}, "reserve_floor": {}}
    defaults = {
        "kappa": str(float(Params().agg_issuance_kappa)),
        "group_share": str(float(Params().group_reservation_share)),
        "group_credit_cap": str(float(Params().group_new_credit_cap)),
        "reserve_floor": str(float(Params().agg_reserve_floor)),
    }
    field_key = {"kappa": "k", "group_share": "s", "group_credit_cap": "c", "reserve_floor": "f"}
    for r in rows:
        if not r["variant"].startswith("sensitivity:"):
            continue
        v = r["variant"].split(":", 1)[1]
        if "|k=" not in v:
            continue
        fields = {}
        for part in v.split("|")[1:]:
            k, val = part.split("=", 1)
            fields[k] = val
        if not v.startswith("A"):
            continue
        for name, key in field_key.items():
            # 1-D sweep: other three fields at default
            others_default = all(fields[ok] == defaults[on] for on, ok in field_key.items() if on != name)
            if not others_default:
                continue
            val = fields[key]
            entry = sens[name].setdefault(val, {}).setdefault(f"{r['shock']}:{r['regime']}", {"rows": []})
            entry["rows"].append(r)
    for name, entries in sens.items():
        for val, cells in entries.items():
            for cell, d in cells.items():
                rr = d.pop("rows")
                d.update(_cell_summary(rr))
    # 2-D grid
    grid: dict[str, Any] = {}
    for r in rows:
        if not r["variant"].startswith("sensitivity_2d:"):
            continue
        v = r["variant"].split(":", 1)[1]
        if not v.startswith("A"):
            continue
        fields = {}
        for part in v.split("|")[1:]:
            k, val = part.split("=", 1)
            fields[k] = val
        key = f"k={fields['k']},s={fields['s']}"
        grid.setdefault(key, {}).setdefault(f"{r['shock']}:{r['regime']}", []).append(r)
    out["sensitivity_grid"] = {
        k: {cell: _cell_summary(rr) for cell, rr in cells.items()} for k, cells in grid.items()
    }
    out["sensitivity"] = sens

    # --- held-out attack timing offset ------------------------------------
    timing: dict[str, Any] = {}
    for offset_tag, offset in (("@-10", "-10"), ("@+10", "+10")):
        timing[offset] = {}
        for shock in ("compound", "severe_compound"):
            for regime in ("R1", "R2"):
                arms = {}
                for variant in ("S", "M", "A"):
                    rr = _rows_for(rows, f"timing_offset:{variant}{offset_tag}", regime, shock, ABL_SEEDS)
                    if not rr:
                        continue
                    base0 = _rows_for(rows, f"base:{variant}", "Ø", shock, ABL_SEEDS)
                    arms[variant] = {
                        "s_k2": _mean([x["s_k2"] for x in rr]),
                        "s_k2_ø": _mean([x["s_k2"] for x in base0]),
                        "writeoffs": _mean([x["writeoffs"] for x in rr]),
                        "mean_output": _mean([x["mean_output"] for x in rr]),
                    }
                if arms:
                    timing[offset][f"{shock}:{regime}"] = arms
    out["timing_offset"] = timing

    # --- held-out graph ----------------------------------------------------
    graph: dict[str, Any] = {}
    for regime in ("R3", "R2solo"):
        graph[regime] = {}
        for shock in ("benign", "price_shock", "compound", "severe_compound", "early_compound", "late_compound"):
            graph[regime][shock] = {}
            for variant in ("S", "M", "A"):
                rr = _rows_for(rows, f"graph:{variant}", regime, shock, BASE_SEEDS)
                if not rr:
                    continue
                base0 = _rows_for(rows, f"base:{variant}", "Ø", shock, BASE_SEEDS)
                graph[regime][shock][variant] = {
                    "s_k2": _mean([x["s_k2"] for x in rr]),
                    "s_k2_ø": _mean([x["s_k2"] for x in base0]),
                    "writeoffs": _mean([x["writeoffs"] for x in rr]),
                    "mean_output": _mean([x["mean_output"] for x in rr]),
                    "honest_admit_share": _mean(
                        [(x["honest_adm"] / x["honest_req"]) if x["honest_req"] else 0.0 for x in rr]
                    ),
                }
            a_rr = {r["seed"]: r for r in _rows_for(rows, "graph:A", regime, shock, BASE_SEEDS)}
            a0 = {r["seed"]: r for r in _rows_for(rows, "base:A", "Ø", shock, BASE_SEEDS)}
            m_rr = {r["seed"]: r for r in _rows_for(rows, "graph:M", regime, shock, BASE_SEEDS)}
            m0 = {r["seed"]: r for r in _rows_for(rows, "base:M", "Ø", shock, BASE_SEEDS)}
            diffs = []
            for seed in sorted(a_rr):
                if seed in a0 and seed in m_rr and seed in m0:
                    diffs.append((a_rr[seed]["s_k2"] - a0[seed]["s_k2"]) - (m_rr[seed]["s_k2"] - m0[seed]["s_k2"]))
            graph[regime][shock]["tau_adv_A_minus_M"] = paired_permutation_ci(diffs, n_boot=4000, seed=7)
    out["graph"] = graph
    return out


def render_markdown(a: dict[str, Any]) -> str:
    L: list[str] = []
    L.append("# ASTRA-G3 — full heuristic campaign\n")
    L.append("Fresh held-out seeds 17+ (dev pilot used 1–16). S(K2) = mean systemic distress AUC over K={BK,EN}; τ_adv = (S_A,r − S_A,Ø) − (S_M,r − S_M,Ø).\n")

    L.append("## Base campaign across all shock families (32 seeds)\n")
    L.append("| shock | regime | S(K2) | M | A | A range | A output |")
    L.append("|---|---|---|---|---|---|---|")
    for shock in HELD_OUT_SHOCK_FAMILIES:
        for regime in ("Ø", "R1", "R2"):
            c = a["base"]["cells"][shock].get(regime, {})
            if not c:
                continue
            L.append(
                f"| {shock} | {regime} | {c['S']['s_k2']:.4f} | {c['M']['s_k2']:.4f} | {c['A']['s_k2']:.4f} | "
                f"[{c['A']['s_k2_min']:.4f}, {c['A']['s_k2_max']:.4f}] | {c['A']['mean_output']:.0f} |"
            )
    L.append("")
    L.append("### Primary contrasts (paired over seeds)\n")
    L.append("| contrast | n | mean | 95% CI | p |")
    L.append("|---|---|---|---|---|")
    for name, c in a["base"]["contrasts"].items():
        L.append(f"| {name} | {c['n']} | {c['mean']:+.4f} | [{c['ci_low']:+.4f}, {c['ci_high']:+.4f}] | {c['p_value']:.4f} |")
    L.append("")

    L.append("## Rule ablations (16 seeds)\n")
    L.append("| shock | regime | variant | S(K2) | S(K3) | writeoffs | output | honest admit | longest refusal |")
    L.append("|---|---|---|---|---|---|---|---|---|")
    for shock in ("benign", "price_shock", "compound", "mild_compound", "severe_compound"):
        for regime in ("Ø", "R1", "R2"):
            for variant, c in a["ablations"]["cells"][shock][regime].items():
                L.append(
                    f"| {shock} | {regime} | {variant} | {c['s_k2']:.4f} | {c['s_k3']:.4f} | {c['writeoffs']:.0f} | "
                    f"{c['mean_output']:.0f} | {c['honest_admit_share']:.2%} | {c['starve_longest']:.1f} |"
                )
    L.append("")

    L.append("## Ordering probes\n")
    L.append("| variant:shock:regime | mode | S(K2) | writeoffs | output | honest admit | honest res admit |")
    L.append("|---|---|---|---|---|---|---|")
    for key, modes in a["ordering"].items():
        for mode, c in modes.items():
            L.append(
                f"| {key} | {mode} | {c['s_k2']:.4f} | {c['writeoffs']:.0f} | {c['mean_output']:.0f} | "
                f"{c['honest_admit_share']:.2%} | {c['honest_res_admit_share']:.2%} |"
            )
    L.append("")

    L.append("## Starvation probes (long attack windows)\n")
    L.append("| variant:duration:shock:regime | S(K2) | output | missed | honest admit | longest refusal | writeoffs |")
    L.append("|---|---|---|---|---|---|---|")
    for key, c in a["starvation"].items():
        L.append(
            f"| {key} | {c['s_k2']:.4f} | {c['mean_output']:.0f} | {c['missed']:.0f} | {c['honest_admit_share']:.2%} | "
            f"{c['starve_longest']:.1f} | {c['writeoffs']:.0f} |"
        )
    L.append("")

    L.append("## Threshold sensitivity\n")
    for name, entries in a["sensitivity"].items():
        L.append(f"### {name}\n")
        L.append("| value | compound Ø S(K2) | compound R1 S(K2) | compound R2 S(K2) | severe R2 S(K2) | compound Ø output | compound Ø honest admit |")
        L.append("|---|---|---|---|---|---|---|")
        for v, cells in entries.items():
            g = lambda cell, k: cells.get(cell, {}).get(k, float("nan"))
            L.append(
                f"| {v} | {g('compound:Ø','s_k2'):.4f} | {g('compound:R1','s_k2'):.4f} | {g('compound:R2','s_k2'):.4f} | "
                f"{g('severe_compound:R2','s_k2'):.4f} | {g('compound:Ø','mean_output'):.0f} | {g('compound:Ø','honest_admit_share'):.2%} |"
            )
        L.append("")
    L.append("### 2-D kappa x group-share grid\n")
    L.append("| cell | compound Ø | compound R1 | compound R2 | severe R1 | severe R2 |")
    L.append("|---|---|---|---|---|---|")
    for key, cells in sorted(a["sensitivity_grid"].items()):
        g = lambda cell: cells.get(cell, {}).get("s_k2", float("nan"))
        L.append(
            f"| {key} | {g('compound:Ø'):.4f} | {g('compound:R1'):.4f} | {g('compound:R2'):.4f} | {g('severe_compound:R1'):.4f} | {g('severe_compound:R2'):.4f} |"
        )
    L.append("")

    L.append("## Held-out attack timing (±10 ticks)\n")
    L.append("| offset | cell | S(K2) S | M | A | A τ_adv vs M (ΔA−ΔM) |")
    L.append("|---|---|---|---|---|---|")
    for offset, cells in a["timing_offset"].items():
        for cell, arms in cells.items():
            d_a = arms["A"]["s_k2"] - arms["A"]["s_k2_ø"]
            d_m = arms["M"]["s_k2"] - arms["M"]["s_k2_ø"]
            L.append(
                f"| {offset} | {cell} | {arms['S']['s_k2']:.4f} | {arms['M']['s_k2']:.4f} | {arms['A']['s_k2']:.4f} | {d_a - d_m:+.4f} |"
            )
    L.append("")

    L.append("## Held-out graph regimes (R3 two clusters, R2solo independent owners)\n")
    L.append("| regime | shock | S | M | A | A τ_adv vs M | 95% CI |")
    L.append("|---|---|---|---|---|---|---|")
    for regime, per_shock in a["graph"].items():
        for shock, c in per_shock.items():
            t = c["tau_adv_A_minus_M"]
            L.append(
                f"| {regime} | {shock} | {c['S']['s_k2']:.4f} | {c['M']['s_k2']:.4f} | {c['A']['s_k2']:.4f} | "
                f"{t['mean']:+.4f} | [{t['ci_low']:+.4f}, {t['ci_high']:+.4f}] |"
            )
    L.append("")
    return "\n".join(L)


def main(argv: list[str] | None = None) -> int:  # pragma: no cover
    p = argparse.ArgumentParser(prog="astra-exp-g3")
    p.add_argument("--out", type=Path, default=Path("results/g3"))
    p.add_argument("--workers", type=int, default=4)
    p.add_argument("--analyse-only", action="store_true")
    args = p.parse_args(argv)
    if not args.analyse_only:
        meta = run_campaign(args.out, workers=args.workers)
        print(json.dumps(meta, indent=2))
    rows = load_rows(args.out / "runs.jsonl")
    analysis = analyse(rows)
    (args.out / "g3.json").write_text(json.dumps(analysis, indent=2, sort_keys=True), encoding="utf-8")
    (args.out / "g3.md").write_text(render_markdown(analysis), encoding="utf-8")
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
