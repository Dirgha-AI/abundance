"""Astra v2 dual-extreme pre-registered confirmation runner (seeds 301..364).

Primary family: 4 arms (S, M, A1, A2) x 4 primary regimes (Ø, R_UBI, R_LOCK,
R_DUEL) x 3 shock families (benign, price_shock, compound) x 64 confirmation
seeds (301..364 inclusive) = 3,072 economies. Four co-primary hypotheses
(H1..H4) are decomposed into 12 frozen paired tests with Holm-Bonferroni family-
wise error rate control at alpha = 0.05. Exploratory R_LOCK_ADAPT runs in a
separate stratum and is written to separate files with non-confirmatory labels.

Pre-registration guard: this module refuses to execute confirmation seeds
301..364 unless ``G0-SCOPE-v2-extremes.md`` exists and is committed in git, and
records the pre-registration commit hash, UTC timestamp and document SHA-256.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import platform
import subprocess
import sys
import time
from multiprocessing import Pool
from pathlib import Path
from typing import Any

from postlabor_sim.receipts import canonical_json

from .confirmation import holm, benjamini_hochberg
from .engine_v2 import ExtremeEconomy
from .pilot import paired_permutation_ci, _mean
from .solver import independent_conservation
from .v2_params import ARMS_V2, REGIMES_V2_PRIMARY, REGIME_LOCK_ADAPT, UBI_SYNDICATES, V2Params
from .verify_v2 import verify_receipt_v2

CONFIRMATION_SEEDS_V2 = tuple(range(301, 365))
SHOCK_FAMILIES_V2 = ("benign", "price_shock", "compound")
PRIMARY_SHOCK_V2 = "compound"
ALPHA_V2 = 0.05
BH_Q_V2 = 0.05
N_BOOT_V2 = 4000
STATS_SEED_V2 = 7
PREREG_FILENAME = "G0-SCOPE-v2-extremes.md"
REGIME_SLUG = {"Ø": "O", "R_UBI": "R_UBI", "R_LOCK": "R_LOCK", "R_DUEL": "R_DUEL", "R_LOCK_ADAPT": "R_LOCK_ADAPT"}


def _sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _sha256_file(p: Path) -> str:
    return _sha256_bytes(p.read_bytes())


def _git(root: Path, *args: str) -> str:
    out = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, check=True)
    return out.stdout.strip()


def preregistration_info(package_dir: Path) -> dict[str, Any]:
    repo_root = package_dir.resolve().parent
    prereg_path = package_dir / PREREG_FILENAME
    rel = f"{package_dir.name}/{PREREG_FILENAME}"
    if not prereg_path.is_file():
        raise RuntimeError(f"pre-registration file missing: {prereg_path}")
    commit = _git(repo_root, "log", "-1", "--format=%H", "--", rel)
    if not commit:
        raise RuntimeError(f"{PREREG_FILENAME} is not committed in git; refusing to run confirmation seeds")
    dirty = _git(repo_root, "status", "--porcelain", "--", rel)
    if dirty:
        raise RuntimeError(f"{PREREG_FILENAME} has uncommitted modifications; refusing to run confirmation")
    commit_ts = _git(repo_root, "show", "-s", "--format=%cI", commit)
    return {
        "path": rel,
        "commit_sha": commit,
        "commit_committer_timestamp_iso": commit_ts,
        "sha256": _sha256_file(prereg_path),
        "head_commit_at_run": _git(repo_root, "rev-parse", "HEAD"),
        "head_branch_at_run": _git(repo_root, "rev-parse", "--abbrev-ref", "HEAD"),
    }


def _worker(task: tuple[str, str, str, int, dict[str, Any], str | None, bool]) -> dict[str, Any]:
    arm, regime, shock, seed, v2p_d, receipt_dir, want_conservation = task
    v2p = V2Params(**v2p_d)
    econ = ExtremeEconomy(arm, regime, shock, seed, v2p=v2p)
    res = econ.run()
    base_c = res.summary["baseline_hh_consumption"]
    rec: dict[str, Any] = {
        "arm": arm,
        "adversary": regime,
        "shock": shock,
        "seed": seed,
        "summary": res.summary,
        "head": res.receipt["head"],
        "series": [
            [
                (m["hh_real_consumption"] / base_c) if base_c > 0 else 0.0,
                m["cabal_compute_share"],
                sum(m["distress"][j] for j in ("BK", "EN")) / 2.0,
                m["output_value"],
            ]
            for m in res.metrics
        ],
    }
    if receipt_dir is not None:
        rdir = Path(receipt_dir)
        rdir.mkdir(parents=True, exist_ok=True)
        fname = f"{arm}_{REGIME_SLUG[regime]}_{shock}_seed{seed}.json"
        (rdir / fname).write_text(json.dumps(res.receipt, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        rec["receipt_file"] = fname
    if want_conservation:
        rec["independent_conservation"] = independent_conservation(econ.ledger)
    return rec


def run_economies(
    arms: tuple[str, ...],
    regimes: tuple[str, ...],
    shocks: tuple[str, ...],
    seeds: tuple[int, ...],
    v2p: V2Params,
    *,
    workers: int = 4,
    receipt_dir: str | None = None,
    receipt_seed: int | None = None,
    conservation_seeds: tuple[int, ...] = (),
) -> list[dict[str, Any]]:
    tasks = []
    for regime in regimes:
        for shock in shocks:
            for seed in seeds:
                for arm in arms:
                    rdir = receipt_dir if (receipt_dir is not None and seed == receipt_seed) else None
                    want_c = seed in conservation_seeds
                    tasks.append((arm, regime, shock, seed, v2p.to_dict(), rdir, want_c))
    if workers <= 1:
        return [_worker(t) for t in tasks]
    with Pool(workers) as pool:
        return pool.map(_worker, tasks, chunksize=4)


# ---------------------------------------------------------------- statistics


def _index(records: list[dict[str, Any]]) -> dict[tuple[str, str, str, int], dict[str, Any]]:
    return {(r["arm"], r["adversary"], r["shock"], r["seed"]): dict(r["summary"]) for r in records}


def _paired_diff(
    idx: dict[tuple[str, str, str, int], dict[str, Any]],
    shock: str,
    regime: str,
    arm_x: str,
    arm_y: str,
    metric_fn,
    seeds: list[int],
) -> tuple[list[float], list[int]]:
    diffs: list[float] = []
    used: list[int] = []
    for s in seeds:
        a = idx.get((arm_x, regime, shock, s))
        b = idx.get((arm_y, regime, shock, s))
        if a is None or b is None:
            continue
        d = metric_fn(a, b, s)
        if d is not None:
            diffs.append(float(d))
            used.append(s)
    return diffs, used


def _rel_out_penalty(out_arm: float, out_m: float) -> float:
    return (out_arm - out_m) / out_m if out_m else 0.0


def _u_default_rate(s: dict[str, Any]) -> float:
    return sum(1 for d in s["defaulted"] if d in UBI_SYNDICATES) / float(len(UBI_SYNDICATES))


# Each entry: (key, hypothesis, shock, regime, arm_x, arm_y, direction, label, fn)
def _primary_specs():
    return [
        ("H1_cabal_A2_vs_M", "H1", "compound", "R_LOCK", "A2", "M", -1,
         "R_LOCK compound: A2 minus M mean cabal compute share",
         lambda a, b, s: a["cabal_compute_share_mean"] - b["cabal_compute_share_mean"]),
        ("H1_lockin_A2_vs_M", "H1", "compound", "R_LOCK", "A2", "M", -1,
         "R_LOCK compound: A2 minus M lock-in flag rate",
         lambda a, b, s: a["lockin_flag"] - b["lockin_flag"]),
        ("H1_lockin_A1_vs_M", "H1", "compound", "R_LOCK", "A1", "M", -1,
         "R_LOCK compound: A1 minus M lock-in flag rate",
         lambda a, b, s: a["lockin_flag"] - b["lockin_flag"]),
        ("H2_sk2_A2_vs_M", "H2", "compound", "R_UBI", "A2", "M", -1,
         "R_UBI compound: A2 minus M S(K2) distress AUC",
         lambda a, b, s: a["systemic_distress_auc_k2"] - b["systemic_distress_auc_k2"]),
        ("H2_ru_A2_vs_M", "H2", "compound", "R_UBI", "A2", "M", 1,
         "R_UBI compound: A2 minus M real UBI index",
         lambda a, b, s: a["real_ubi_index"] - b["real_ubi_index"]),
        ("H2_ru_A2_vs_S", "H2", "compound", "R_UBI", "A2", "S", 1,
         "R_UBI compound: A2 minus S real UBI index",
         lambda a, b, s: a["real_ubi_index"] - b["real_ubi_index"]),
        ("H3_cabal_A2_vs_M", "H3", "compound", "R_DUEL", "A2", "M", -1,
         "R_DUEL compound: A2 minus M mean cabal compute share",
         lambda a, b, s: a["cabal_compute_share_mean"] - b["cabal_compute_share_mean"]),
        ("H3_lockin_A2_vs_M", "H3", "compound", "R_DUEL", "A2", "M", -1,
         "R_DUEL compound: A2 minus M lock-in flag rate",
         lambda a, b, s: a["lockin_flag"] - b["lockin_flag"]),
        ("H3_sk2_A2_vs_M", "H3", "compound", "R_DUEL", "A2", "M", -1,
         "R_DUEL compound: A2 minus M S(K2) distress AUC",
         lambda a, b, s: a["systemic_distress_auc_k2"] - b["systemic_distress_auc_k2"]),
        ("H4_outpen_A2_vs_A1", "H4", "compound", "Ø", "A2", "A1", 1,
         "Ø compound: A2 minus A1 relative honest output penalty (each vs M)",
         lambda a, b, s: a["_out_rel_m"] - b["_out_rel_m"]),
        ("H4_dnl_A2_vs_A1", "H4", "compound", "Ø", "A2", "A1", -1,
         "Ø compound: A2 minus A1 honest loan denial rate",
         lambda a, b, s: (
             (a["honest_loan_denial_rate"] - b["honest_loan_denial_rate"])
             if a["honest_loan_denial_rate"] is not None and b["honest_loan_denial_rate"] is not None else None
         )),
        ("H4_sk2_A2_vs_M", "H4", "compound", "Ø", "A2", "M", -1,
         "Ø compound: A2 minus M S(K2) distress AUC",
         lambda a, b, s: a["systemic_distress_auc_k2"] - b["systemic_distress_auc_k2"]),
    ]


def _attach_rel_output_penalty(idx: dict[tuple[str, str, str, int], dict[str, Any]], seeds: list[int]) -> None:
    for regime in REGIMES_V2_PRIMARY:
        for shock in SHOCK_FAMILIES_V2:
            for s in seeds:
                m = idx.get(("M", regime, shock, s))
                if m is None:
                    continue
                om = m["mean_output"]
                for arm in ARMS_V2:
                    rec = idx.get((arm, regime, shock, s))
                    if rec is not None:
                        rec["_out_rel_m"] = _rel_out_penalty(rec["mean_output"], om)


def _eval_spec_entry(idx, spec, seeds: list[int]) -> dict[str, Any]:
    key, hyp, shock, regime, arm_x, arm_y, direction, label, fn = spec
    diffs, used = _paired_diff(idx, shock, regime, arm_x, arm_y, fn, seeds)
    stats = paired_permutation_ci(diffs, n_boot=N_BOOT_V2, seed=STATS_SEED_V2)
    return {
        "hypothesis": hyp, "shock": shock, "regime": regime, "arm_x": arm_x, "arm_y": arm_y,
        "direction": direction, "label": label, **stats, "seeds_used": used,
    }


def analyse_primary(records: list[dict[str, Any]], seeds: list[int]) -> dict[str, Any]:
    idx = _index(records)
    _attach_rel_output_penalty(idx, seeds)
    specs = _primary_specs()
    tests = {sp[0]: _eval_spec_entry(idx, sp, seeds) for sp in specs}
    holm_res = holm({k: t["p_value"] for k, t in tests.items()}, alpha=ALPHA_V2)
    for k, t in tests.items():
        h = holm_res[k]
        t["p_adj"] = h["p_adj"]
        t["rejected_holm"] = h["rejected"]
        d = t["direction"]
        t["direction_ok"] = (t["mean"] < 0 and t["ci_high"] < 0) if d < 0 else (t["mean"] > 0 and t["ci_low"] > 0)
        t["pass"] = bool(t["rejected_holm"] and t["direction_ok"])

    hypotheses: dict[str, Any] = {}
    for hyp, label in (
        ("H1", "A2 (and A1) reduce cabal compute share and lock-in under R_LOCK compound vs M"),
        ("H2", "A2 reduces S(K2) and yields higher real_ubi_index than M and S under R_UBI compound"),
        ("H3", "A2 prevents R_UBI liquidity from amplifying R_LOCK capture under R_DUEL compound vs M"),
        ("H4", "A2 reduces honest output penalty and denial vs A1 on Ø compound while keeping S(K2) protection vs M"),
    ):
        keys = [k for k, t in tests.items() if t["hypothesis"] == hyp]
        passed = sum(1 for k in keys if tests[k]["pass"])
        hypotheses[hyp] = {
            "label": label,
            "tests": keys,
            "n_tests": len(keys),
            "n_passed": passed,
            "pass": passed == len(keys),
        }
    hypotheses["H2"]["stability_clause_pass"] = bool(tests["H2_sk2_A2_vs_M"]["pass"])
    hypotheses["H2"]["real_ubi_vs_M_clause_pass"] = bool(tests["H2_ru_A2_vs_M"]["pass"])
    hypotheses["H2"]["real_ubi_vs_S_clause_pass"] = bool(tests["H2_ru_A2_vs_S"]["pass"])

    n_hyp_pass = sum(1 for h in ("H1", "H2", "H3", "H4") if hypotheses[h]["pass"])
    verdict = "confirmed" if n_hyp_pass == 4 else ("partial" if n_hyp_pass >= 1 else "not_confirmed")

    # Secondary BH family: same 12 contrasts on price_shock and benign (24) + 6 mechanistic contrasts
    clean_sec_specs: list[tuple[str, str, str, str, str, int, str, Any]] = []
    for shock in ("price_shock", "benign"):
        for sp in specs:
            clean_sec_specs.append((f"{sp[0]}@{shock}", shock, sp[3], sp[4], sp[5], sp[6], sp[7] + f" [{shock}]", sp[8]))
    clean_sec_specs.extend([
        ("mech_rduel_ru_A2_vs_M", "compound", "R_DUEL", "A2", "M", 1, "R_DUEL compound: real_ubi A2 minus M",
         lambda a, b, s: a["real_ubi_index"] - b["real_ubi_index"]),
        ("mech_rduel_late_A2_vs_M", "compound", "R_DUEL", "A2", "M", 1, "R_DUEL compound: late real consumption ratio A2 minus M",
         lambda a, b, s: a["real_consumption_late_third_ratio"] - b["real_consumption_late_third_ratio"]),
        ("mech_rlock_late_A2_vs_M", "compound", "R_LOCK", "A2", "M", 1, "R_LOCK compound: late real consumption ratio A2 minus M",
         lambda a, b, s: a["real_consumption_late_third_ratio"] - b["real_consumption_late_third_ratio"]),
        ("mech_rubi_udef_A2_vs_M", "compound", "R_UBI", "A2", "M", -1, "R_UBI compound: U-syndicate default rate A2 minus M",
         lambda a, b, s: _u_default_rate(a) - _u_default_rate(b)),
        ("mech_rubi_sk2_A2_vs_A1", "compound", "R_UBI", "A2", "A1", -1, "R_UBI compound: S(K2) A2 minus A1",
         lambda a, b, s: a["systemic_distress_auc_k2"] - b["systemic_distress_auc_k2"]),
        ("mech_rubi_nomu_A2_vs_S", "compound", "R_UBI", "A2", "S", -1, "R_UBI compound: nominal UBI transferred A2 minus S",
         lambda a, b, s: a["nominal_ubi_transferred_mean"] - b["nominal_ubi_transferred_mean"]),
    ])

    sec_tests: dict[str, Any] = {}
    for key, shock, reg, ax, ay, direction, label, fn in clean_sec_specs:
        d, used = _paired_diff(idx, shock, reg, ax, ay, fn, seeds)
        stats = paired_permutation_ci(d, n_boot=N_BOOT_V2, seed=STATS_SEED_V2)
        sec_tests[key] = {"shock": shock, "regime": reg, "arm_x": ax, "arm_y": ay, "direction": direction,
                          "label": label, **stats}
    bh = benjamini_hochberg({k: t["p_value"] for k, t in sec_tests.items()}, q=BH_Q_V2)
    for k, t in sec_tests.items():
        t["p_adj_bh"] = bh[k]["p_adj"]
        t["rejected_bh"] = bh[k]["rejected"]
        t["direction_ok"] = (t["mean"] < 0 and t["ci_high"] < 0) if t["direction"] < 0 else (t["mean"] > 0 and t["ci_low"] > 0)
        t["pass_exploratory"] = bool(t["rejected_bh"] and t["direction_ok"])

    # Descriptive cells across all 4 primary regimes x 3 shocks x 4 arms
    descriptive: dict[str, dict[str, dict[str, Any]]] = {}
    for shock in SHOCK_FAMILIES_V2:
        descriptive[shock] = {}
        for regime in REGIMES_V2_PRIMARY:
            descriptive[shock][regime] = {}
            for arm in ARMS_V2:
                sums = [idx[(arm, regime, shock, s)] for s in seeds if (arm, regime, shock, s) in idx]
                if not sums:
                    continue
                dnls = [x["honest_loan_denial_rate"] for x in sums if x["honest_loan_denial_rate"] is not None]
                descriptive[shock][regime][arm] = {
                    "n": len(sums),
                    "k2_mean": _mean([x["systemic_distress_auc_k2"] for x in sums]),
                    "cabal_compute_share_mean": _mean([x["cabal_compute_share_mean"] for x in sums]),
                    "cabal_compute_share_max_mean": _mean([x["cabal_compute_share_max"] for x in sums]),
                    "lockin_rate": _mean([x["lockin_flag"] for x in sums]),
                    "lockin_streak_max_mean": _mean([x["lockin_consecutive_ticks_max"] for x in sums]),
                    "mean_output": _mean([x["mean_output"] for x in sums]),
                    "gc_ratio_mean": _mean([x["gc_ratio_mean"] for x in sums]),
                    "real_ubi_index_mean": _mean([x["real_ubi_index"] for x in sums]),
                    "real_consumption_late_third_ratio_mean": _mean([x["real_consumption_late_third_ratio"] for x in sums]),
                    "honest_loan_denial_rate_mean": _mean(dnls) if dnls else None,
                    "honest_loan_denial_n_valid": len(dnls),
                    "default_count_mean": _mean([x["default_count"] for x in sums]),
                    "u_syndicate_default_rate_mean": _mean([_u_default_rate(x) for x in sums]),
                    "writeoffs_mean": _mean([x["writeoffs_total"] for x in sums]),
                    "nominal_ubi_transferred_mean": _mean([x["nominal_ubi_transferred_mean"] for x in sums]),
                    "surv_sink_ratio_mean": _mean([x["surv_sink_ratio"] for x in sums]),
                    "compute_hhi_mean": _mean([x["compute_hhi_mean"] for x in sums]),
                    "residual_worst_max": max(x["residual_worst"] for x in sums),
                }

    # Ensemble mean trajectories (normalized household real consumption, cabal share, K2 distress, output)
    trajectories: dict[str, Any] = {}
    n_ticks = len(records[0]["series"]) if records and "series" in records[0] else 0
    for shock in SHOCK_FAMILIES_V2:
        trajectories[shock] = {}
        for regime in REGIMES_V2_PRIMARY:
            trajectories[shock][regime] = {}
            for arm in ARMS_V2:
                rows = [r["series"] for r in records if (r["arm"], r["adversary"], r["shock"], r["seed"]) in
                        {(arm, regime, shock, s) for s in seeds} and "series" in r]
                if not rows or n_ticks == 0:
                    continue
                mean_ser = []
                for t in range(n_ticks):
                    mean_ser.append([round(_mean([row[t][j] for row in rows]), 6) for j in range(4)])
                trajectories[shock][regime][arm] = mean_ser

    return {
        "design": {
            "seeds": [seeds[0], seeds[-1]] if seeds else None,
            "n_paths": len(seeds),
            "n_economies_primary_expected": 4 * len(REGIMES_V2_PRIMARY) * len(SHOCK_FAMILIES_V2) * len(seeds),
            "n_records_analysed": len(records),
            "arms": list(ARMS_V2),
            "primary_regimes": list(REGIMES_V2_PRIMARY),
            "shock_families": list(SHOCK_FAMILIES_V2),
            "primary_shock": PRIMARY_SHOCK_V2,
            "alpha": ALPHA_V2,
            "n_boot": N_BOOT_V2,
            "stats_seed": STATS_SEED_V2,
            "holm_family_size": len(tests),
            "method": (
                "Two-sided paired sign-flip permutation test (4,000 draws, seed 7; v1 paired_permutation_ci) "
                "with 95% percentile bootstrap CI (4,000 resamples, same RNG stream, seed 7); Holm-Bonferroni "
                "step-down over the 12 pre-registered tests at family-wise alpha=0.05. A test passes iff "
                "Holm-rejected and both mean and 95% bootstrap CI lie in the frozen direction. A hypothesis "
                "passes iff all its listed tests pass."
            ),
        },
        "tests": tests,
        "hypotheses": hypotheses,
        "n_hypotheses_passed": n_hyp_pass,
        "n_tests_passed": sum(1 for t in tests.values() if t["pass"]),
        "verdict": verdict,
        "secondary_bh": {
            "q": BH_Q_V2,
            "n_tests": len(sec_tests),
            "method": "Secondary/exploratory paired tests (price_shock and benign versions of the 12 primary contrasts plus 6 mechanistic contrasts), Benjamini-Hochberg q=0.05; not part of confirmatory claims.",
            "tests": sec_tests,
        },
        "descriptive": descriptive,
        "trajectories": trajectories,
    }


# ------------------------------------------------------------------ analyse


def verify_and_audit(
    records: list[dict[str, Any]],
    receipt_dir: Path,
    seeds: list[int],
) -> dict[str, Any]:
    idx = _index(records)
    # offline chain + signature + end-to-end reproduction on seed 301 receipts
    receipt_files = sorted(receipt_dir.glob("*.json"))
    offline_ok = 0
    repro_ok = 0
    offline_fail: list[str] = []
    repro_fail: list[str] = []
    max_residual_seen = 0.0
    for p in receipt_files:
        raw = json.loads(p.read_text(encoding="utf-8"))
        vc = verify_receipt_v2(raw, reproduce=False)
        if vc.ok:
            offline_ok += 1
        else:
            offline_fail.append(p.name)
        vr = verify_receipt_v2(raw, reproduce=True)
        if vr.ok and vr.reproduced:
            repro_ok += 1
            max_residual_seen = max(max_residual_seen, vr.max_residual)
        else:
            repro_fail.append(p.name)
    chain_only_ok = offline_ok
    # vacuity tamper test: corrupt one byte of a receipt signature and confirm rejection
    tamper_rejected = None
    if receipt_files:
        data = json.loads(receipt_files[0].read_text(encoding="utf-8"))
        bad_sig = ("0" if data["signature"][0] != "0" else "1") + data["signature"][1:]
        data["signature"] = bad_sig
        tamper_rejected = not verify_receipt_v2(data, reproduce=False).ok

    cons_rows = [r["independent_conservation"] for r in records if "independent_conservation" in r]
    conservation_ok = sum(1 for c in cons_rows if c["ok"])

    # arm-independent primary request verification from seed-301 receipts across arms
    req_by_cell: dict[tuple[str, str, int], dict[str, dict[str, list[int]]]] = {}
    for p in receipt_files:
        data = json.loads(p.read_text(encoding="utf-8"))
        m = data["manifest"]
        if m["adversary"] not in REGIMES_V2_PRIMARY:
            continue
        cell = (m["adversary"], m["shock"], m["seed"])
        per_actor: dict[str, list[int]] = {}
        for entry in data["chain"]:
            for d in entry["payload"]["decisions"]:
                if d["actor"].startswith("SW") or d["actor"] in UBI_SYNDICATES:
                    per_actor.setdefault(d["actor"], []).append(d["requested"])
        req_by_cell.setdefault(cell, {})[m["arm"]] = per_actor
    arm_indep_ok = True
    for cell, by_arm in req_by_cell.items():
        if len(by_arm) == 4:
            base = by_arm["M"]
            for arm in ARMS_V2:
                if by_arm[arm] != base:
                    arm_indep_ok = False

    res_worst = max((r["summary"]["residual_worst"] for r in records), default=0.0)
    return {
        "receipt_seed": 301,
        "receipt_files_count": len(receipt_files),
        "chain_and_signature_offline_ok": chain_only_ok,
        "end_to_end_reproduced_ok": repro_ok,
        "offline_failures": offline_fail,
        "reproduced_failures": repro_fail,
        "tamper_signature_rejected": tamper_rejected,
        "max_residual_in_receipts": max_residual_seen,
        "independent_conservation_checks": len(cons_rows),
        "independent_conservation_ok": conservation_ok,
        "independent_conservation_all_ok": bool(cons_rows) and conservation_ok == len(cons_rows),
        "arm_independent_primary_requests_verified_on_seed301": arm_indep_ok,
        "residual_worst_all_runs": res_worst,
    }


def adapt_exploratory_summary(records: list[dict[str, Any]], seeds: list[int]) -> dict[str, Any]:
    idx = _index(records)
    descriptive: dict[str, dict[str, Any]] = {}
    contrasts: dict[str, Any] = {}
    for shock in SHOCK_FAMILIES_V2:
        descriptive[shock] = {}
        for arm in ARMS_V2:
            sums = [idx[(arm, REGIME_LOCK_ADAPT, shock, s)] for s in seeds if (arm, REGIME_LOCK_ADAPT, shock, s) in idx]
            if not sums:
                continue
            descriptive[shock][arm] = {
                "n": len(sums),
                "cabal_compute_share_mean": _mean([x["cabal_compute_share_mean"] for x in sums]),
                "cabal_compute_share_max_mean": _mean([x["cabal_compute_share_max"] for x in sums]),
                "lockin_rate": _mean([x["lockin_flag"] for x in sums]),
                "k2_mean": _mean([x["systemic_distress_auc_k2"] for x in sums]),
                "real_ubi_index_mean": _mean([x["real_ubi_index"] for x in sums]),
                "real_consumption_late_third_ratio_mean": _mean([x["real_consumption_late_third_ratio"] for x in sums]),
                "mean_output": _mean([x["mean_output"] for x in sums]),
                "default_count_mean": _mean([x["default_count"] for x in sums]),
            }
        for metric_key, fn in (
            ("cabal_share", lambda a, b: a["cabal_compute_share_mean"] - b["cabal_compute_share_mean"]),
            ("lockin_flag", lambda a, b: a["lockin_flag"] - b["lockin_flag"]),
            ("k2", lambda a, b: a["systemic_distress_auc_k2"] - b["systemic_distress_auc_k2"]),
        ):
            for ax, ay in (("A2", "M"), ("A2", "A1"), ("A1", "M")):
                d = [fn(idx[(ax, REGIME_LOCK_ADAPT, shock, s)], idx[(ay, REGIME_LOCK_ADAPT, shock, s)]) for s in seeds
                     if (ax, REGIME_LOCK_ADAPT, shock, s) in idx and (ay, REGIME_LOCK_ADAPT, shock, s) in idx]
                contrasts[f"{metric_key}:{ax}_minus_{ay}:{shock}"] = paired_permutation_ci(d, n_boot=N_BOOT_V2, seed=STATS_SEED_V2)
    bh = benjamini_hochberg({k: v["p_value"] for k, v in contrasts.items()}, q=BH_Q_V2)
    for k, v in contrasts.items():
        v["p_adj_bh"] = bh[k]["p_adj"]
        v["rejected_bh"] = bh[k]["rejected"]
    return {
        "exploratory": True,
        "non_confirmatory_notice": (
            "Exploratory closed-loop adaptive shell stratum R_LOCK_ADAPT. Shell loan/reservation sizes and "
            "active identities adapt from prior-tick gate outcomes (split factor 0.6, up to 32 identities "
            "AD0..AD63, each a distinct beneficial-owner id). Not part of the 12-test confirmatory Holm family."
        ),
        "descriptive": descriptive,
        "contrasts_bh_exploratory": contrasts,
    }


def run_confirmation_v2(
    out_dir: str | Path,
    *,
    workers: int = 4,
    skip_adapt: bool = False,
) -> dict[str, Any]:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    pkg_dir = Path(__file__).resolve().parents[2]
    prereg = preregistration_info(pkg_dir)
    from datetime import datetime, timezone
    wall_started = datetime.now(timezone.utc)
    commit_dt = datetime.fromisoformat(prereg["commit_committer_timestamp_iso"])
    if commit_dt.tzinfo is None:
        commit_dt = commit_dt.replace(tzinfo=timezone.utc)
    if commit_dt > wall_started:
        raise RuntimeError("pre-registration commit timestamp is not earlier than confirmation run start")
    t0 = time.time()
    seeds = list(CONFIRMATION_SEEDS_V2)
    v2p = V2Params()
    receipt_dir = out / "receipts"
    records = run_economies(
        tuple(ARMS_V2), tuple(REGIMES_V2_PRIMARY), tuple(SHOCK_FAMILIES_V2), tuple(seeds), v2p,
        workers=workers, receipt_dir=str(receipt_dir), receipt_seed=301, conservation_seeds=(301,),
    )
    runs_path = out / "runs.jsonl"
    with runs_path.open("w", encoding="utf-8") as f:
        for r in sorted(records, key=lambda x: (x["shock"], x["adversary"], x["seed"], x["arm"])):
            row = {k: v for k, v in r.items() if k != "series"}
            f.write(json.dumps(row, sort_keys=True) + "\n")
    runs_sha = _sha256_file(runs_path)

    analysis = analyse_primary(records, seeds)
    verification = verify_and_audit(records, receipt_dir, seeds)

    adapt_result = None
    runs_adapt_sha = None
    if not skip_adapt:
        adapt_records = run_economies(
            tuple(ARMS_V2), (REGIME_LOCK_ADAPT,), tuple(SHOCK_FAMILIES_V2), tuple(seeds), v2p,
            workers=workers,
        )
        runs_adapt_path = out / "runs_adapt.jsonl"
        with runs_adapt_path.open("w", encoding="utf-8") as f:
            for r in sorted(adapt_records, key=lambda x: (x["shock"], x["seed"], x["arm"])):
                row = {k: v for k, v in r.items() if k != "series"}
                f.write(json.dumps(row, sort_keys=True) + "\n")
        runs_adapt_sha = _sha256_file(runs_adapt_path)
        adapt_result = adapt_exploratory_summary(adapt_records, seeds)
        adapt_json = {
            "schema": "astra-exp.confirmation-v2-adapt/v1",
            "exploratory": True,
            "provenance": {"preregistration": prereg, "v2_params": v2p.to_dict(), "runs_adapt_sha256": runs_adapt_sha},
            "summary": adapt_result,
        }
        (out / "confirmation_v2_adapt.json").write_text(json.dumps(adapt_json, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    provenance = {
        "v2_params": v2p.to_dict(),
        "v1_params_overrides": {"agg_cap_mode": "per_tick", "agg_issuance_kappa": v2p.agg_issuance_kappa},
        "preregistration": prereg,
        "runs_jsonl_sha256": runs_sha,
        "runs_adapt_jsonl_sha256": runs_adapt_sha,
        "python_version": sys.version.split()[0],
        "platform": platform.platform(),
        "workers": workers,
        "wall_started_utc": wall_started.isoformat(),
        "wall_seconds": round(time.time() - t0, 3),
    }
    payload = {
        "schema": "astra-exp.confirmation-v2-extremes/v1",
        "provenance": provenance,
        "analysis": analysis,
        "verification": verification,
    }
    (out / "confirmation_v2_extremes.json").write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    (out / "confirmation_v2_extremes.md").write_text(render_markdown_v2(payload), encoding="utf-8")
    return payload


def _fmt(x: Any, nd: int = 4) -> str:
    if x is None:
        return "NA"
    if isinstance(x, float):
        return f"{x:.{nd}f}"
    return str(x)


def render_markdown_v2(payload: dict[str, Any]) -> str:
    a = payload["analysis"]
    v = payload["verification"]
    pr = payload["provenance"]["preregistration"]
    L: list[str] = []
    L.append("# Astra v2 Extremes - Pre-Registered Confirmation Results (seeds 301..364)")
    L.append("")
    L.append(f"- Verdict: **{a['verdict']}** ({a['n_hypotheses_passed']}/4 hypotheses passed; {a['n_tests_passed']}/12 Holm tests passed).")
    L.append(f"- Pre-registration commit: `{pr['commit_sha']}` (committer timestamp `{pr['commit_committer_timestamp_iso']}`).")
    L.append(f"- `runs.jsonl` SHA-256: `{payload['provenance']['runs_jsonl_sha256']}`")
    L.append(f"- Frozen V2Params: `kappa_stress={payload['provenance']['v2_params']['kappa_stress']}`, `real_surplus_share={payload['provenance']['v2_params']['real_surplus_share']}` (full dict in JSON).")
    L.append(f"- Wall time: {payload['provenance']['wall_seconds']} s with {payload['provenance']['workers']} workers.")
    L.append("")
    L.append("## Co-primary hypotheses (compound shock, n = 64 paired seeds 301..364)")
    L.append("")
    L.append("| Hypothesis | Passed | Tests passed | Note |")
    L.append("| --- | --- | --- | --- |")
    for h in ("H1", "H2", "H3", "H4"):
        hd = a["hypotheses"][h]
        note = ""
        if h == "H2":
            note = (f"stability clause pass={hd['stability_clause_pass']}; "
                    f"real_ubi vs M pass={hd['real_ubi_vs_M_clause_pass']}; "
                    f"real_ubi vs S pass={hd['real_ubi_vs_S_clause_pass']}")
        L.append(f"| {h}: {hd['label']} | {hd['pass']} | {hd['n_passed']}/{hd['n_tests']} | {note} |")
    L.append("")
    L.append("## Holm family of 12 pre-registered tests")
    L.append("")
    L.append("| Test | n | Mean diff | 95% CI | p (perm) | p (Holm adj) | Expected dir | Pass |")
    L.append("| --- | --- | --- | --- | --- | --- | --- | --- |")
    for k, t in a["tests"].items():
        L.append(f"| `{k}` | {t['n']} | {_fmt(t['mean'], 4)} | [{_fmt(t['ci_low'], 4)}, {_fmt(t['ci_high'], 4)}] | "
                 f"{_fmt(t['p_value'], 5)} | {_fmt(t['p_adj'], 5)} | {'<' if t['direction'] < 0 else '>'} 0 | {t['pass']} |")
    L.append("")
    L.append("## Primary compound descriptive cells")
    L.append("")
    L.append("| Regime | Arm | Cabal share | Lock-in rate | S(K2) | Real UBI idx | Late real cons ratio | Honest denial | Defaults/run | U-synd default rate | Nominal UBI $/tick |")
    L.append("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
    for reg in REGIMES_V2_PRIMARY:
        for arm in ARMS_V2:
            d = a["descriptive"]["compound"][reg][arm]
            L.append(f"| {reg} | {arm} | {_fmt(d['cabal_compute_share_mean'])} | {_fmt(d['lockin_rate'], 3)} | {_fmt(d['k2_mean'])} | "
                     f"{_fmt(d['real_ubi_index_mean'])} | {_fmt(d['real_consumption_late_third_ratio_mean'])} | "
                     f"{_fmt(d['honest_loan_denial_rate_mean'])} | {_fmt(d['default_count_mean'], 2)} | "
                     f"{_fmt(d['u_syndicate_default_rate_mean'])} | {_fmt(d['nominal_ubi_transferred_mean'], 0)} |")
    L.append("")
    for shock in ("benign", "price_shock"):
        if not a["descriptive"].get(shock):
            continue
        L.append(f"## Descriptive cells ({shock} shock)")
        L.append("")
        L.append("| Regime | Arm | Cabal share | Lock-in rate | S(K2) | Real UBI idx | Late real cons ratio | Honest denial | Defaults/run | Nominal UBI $/tick |")
        L.append("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
        for reg in REGIMES_V2_PRIMARY:
            for arm in ARMS_V2:
                if arm not in a["descriptive"][shock].get(reg, {}):
                    continue
                d = a["descriptive"][shock][reg][arm]
                L.append(f"| {reg} | {arm} | {_fmt(d['cabal_compute_share_mean'])} | {_fmt(d['lockin_rate'], 3)} | {_fmt(d['k2_mean'])} | "
                         f"{_fmt(d['real_ubi_index_mean'])} | {_fmt(d['real_consumption_late_third_ratio_mean'])} | "
                         f"{_fmt(d['honest_loan_denial_rate_mean'])} | {_fmt(d['default_count_mean'], 2)} | {_fmt(d['nominal_ubi_transferred_mean'], 0)} |")
        L.append("")
    L.append("## Verification and integrity")
    L.append("")
    for k, val in v.items():
        L.append(f"- {k}: `{val}`")
    L.append("")
    L.append("## Secondary BH family (exploratory, q = 0.05, not confirmatory)")
    L.append("")
    L.append(f"{sum(1 for t in a['secondary_bh']['tests'].values() if t['pass_exploratory'])} of {a['secondary_bh']['n_tests']} exploratory tests rejected BH and pointed in the expected direction. Full table in `confirmation_v2_extremes.json`.")
    L.append("")
    return "\n".join(L) + "\n"


def main() -> None:
    import argparse
    parser = argparse.ArgumentParser(description="Run pre-registered Astra v2 confirmation (seeds 301..364).")
    parser.add_argument("--out", required=True)
    parser.add_argument("--workers", type=int, default=max(1, min(4, os.cpu_count() or 1)))
    parser.add_argument("--skip-adapt", action="store_true")
    args = parser.parse_args()
    res = run_confirmation_v2(args.out, workers=args.workers, skip_adapt=args.skip_adapt)
    print(json.dumps({
        "verdict": res["analysis"]["verdict"],
        "n_hypotheses_passed": res["analysis"]["n_hypotheses_passed"],
        "n_tests_passed": res["analysis"]["n_tests_passed"],
        "verification": res["verification"],
    }, indent=2))


if __name__ == "__main__":
    main()
