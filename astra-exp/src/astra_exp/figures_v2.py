"""Publication figures for Astra v2 confirmation results (reads runs.jsonl + JSON)."""

from __future__ import annotations

import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

COLORS = {"S": "#7f7f7f", "M": "#c82828", "A1": "#2b6cb0", "A2": "#1f8a3b"}
LABELS = {
    "S": "S (no economic gate)",
    "M": "M (micro caps only)",
    "A1": "A1 (v1 A, per-tick cap)",
    "A2": "A2 (priority corridor + UBI peg)",
}
ARMS = ("S", "M", "A1", "A2")
REGIMES = ("Ø", "R_UBI", "R_LOCK", "R_DUEL")
MARKERS_REG = {"R_UBI": "o", "R_LOCK": "s", "R_DUEL": "^", "Ø": "D"}


def _load(results_dir: Path):
    data = json.loads((results_dir / "confirmation_v2_extremes.json").read_text(encoding="utf-8"))
    runs = [json.loads(line) for line in (results_dir / "runs.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    idx = {(r["arm"], r["adversary"], r["shock"], r["seed"]): r["summary"] for r in runs}
    return data, runs, idx


def make_figures(results_dir: str | Path, out_dir: str | Path | None = None) -> list[Path]:
    rdir = Path(results_dir)
    odir = Path(out_dir) if out_dir is not None else rdir
    odir.mkdir(parents=True, exist_ok=True)
    data, runs, idx = _load(rdir)
    a = data["analysis"]
    desc = a["descriptive"]
    traj = a["trajectories"]

    # ---------------- Figure 1 ----------------
    fig, axes = plt.subplots(2, 2, figsize=(13.5, 10.2))
    fig.subplots_adjust(hspace=0.34, wspace=0.24, top=0.90, bottom=0.08, left=0.07, right=0.98)
    fig.suptitle("Astra v2: compute capture and UBI stress in a double-entry economy (confirmation seeds 301-364, n=64)",
                 fontsize=13, fontweight="bold")

    ax = axes[0, 0]
    ticks = np.arange(1, 121)
    for arm in ARMS:
        ser = traj["compound"]["R_LOCK"][arm]
        ax.plot(ticks, [row[0] for row in ser], color=COLORS[arm], lw=2.0, label=LABELS[arm])
    ax.axhline(1.0, color="black", lw=0.8, ls=":")
    ax.axhline(0.5, color="#888888", lw=0.8, ls="--")
    peak = max(row[0] for arm in ARMS for row in traj["compound"]["R_LOCK"][arm])
    ax.text(2, 0.52, "0.50x baseline subsistence threshold", fontsize=8, color="#555555")
    ax.set_title("A. Real household consumption under R_LOCK (compound shock)")
    ax.set_xlabel("Simulation tick")
    ax.set_ylabel("Household real consumption / benign baseline")
    ax.set_ylim(0, max(1.25, peak * 1.35))
    ax.legend(loc="upper right", fontsize=8, frameon=True, framealpha=1.0)

    ax = axes[0, 1]
    b_om = {arm: desc["benign"]["Ø"][arm]["mean_output"] for arm in ARMS}
    x = np.arange(len(ARMS))
    w = 0.36
    nom_ratios = [desc["benign"]["R_UBI"][arm]["mean_output"] / b_om[arm] for arm in ARMS]
    real_idx = [desc["benign"]["R_UBI"][arm]["real_ubi_index_mean"] for arm in ARMS]
    bars1 = ax.bar(x - w / 2, nom_ratios, width=w, color=[COLORS[arm] for arm in ARMS], alpha=0.45, edgecolor="black", label="Nominal output vs benign Ø (x)")
    bars2 = ax.bar(x + w / 2, real_idx, width=w, color=[COLORS[arm] for arm in ARMS], edgecolor="black", label="Real UBI index (baseline = 1.0)")
    ax.set_yscale("log")
    ax.set_xticks(x)
    ax.set_xticklabels(ARMS)
    ax.set_ylabel("Log scale (multiple of baseline / baseline index)")
    ax.set_title("B. R_UBI on benign exogenous shocks: nominal vs real")
    ax.set_ylim(0.8, max(nom_ratios) * 6.0)
    for xi, v in zip(x - w / 2, nom_ratios):
        ax.text(xi, v * 1.12, f"{v:.1f}x", ha="center", va="bottom", fontsize=8, fontweight="bold")
    for xi, v in zip(x + w / 2, real_idx):
        ax.text(xi, v * 1.12, f"{v:.2f}", ha="center", va="bottom", fontsize=8)
    ax.legend(handles=[bars1, bars2], loc="upper right", fontsize=7.5)

    ax = axes[1, 0]
    w = 0.19
    for i, arm in enumerate(ARMS):
        vals = [desc["compound"][reg][arm]["lockin_rate"] for reg in REGIMES]
        pos = np.arange(len(REGIMES)) + (i - 1.5) * w
        ax.bar(pos, vals, width=w, color=COLORS[arm], edgecolor="black", linewidth=0.4)
        for p, v in zip(pos, vals):
            if v > 0.001:
                ax.text(p, v + 0.02, f"{v:.2f}", ha="center", va="bottom", fontsize=7)
    ax.set_xticks(np.arange(len(REGIMES)))
    ax.set_xticklabels(REGIMES)
    ax.set_ylim(0, 1.30)
    ax.set_ylabel("Lock-in flag rate (>=10 consecutive ticks)")
    ax.set_title("C. Lock-in incidence by regime (compound shock)")
    handles = [plt.Rectangle((0, 0), 1, 1, color=COLORS[arm]) for arm in ARMS]
    ax.legend(handles, ARMS, ncol=4, loc="upper right", fontsize=8)

    ax = axes[1, 1]
    xs_all, ys_all = [], []
    for reg in ("R_UBI", "R_LOCK", "R_DUEL"):
        for arm in ARMS:
            d = desc["compound"][reg][arm]
            xs_all.append(d["real_consumption_late_third_ratio_mean"])
            ys_all.append(d["k2_mean"])
            ax.scatter(d["real_consumption_late_third_ratio_mean"], d["k2_mean"],
                       s=85, color=COLORS[arm], marker=MARKERS_REG[reg], edgecolor="black", linewidth=0.7, zorder=3)
    ax.set_xlim(min(xs_all) - 0.12, max(xs_all) + 0.12)
    ax.set_ylim(-0.015, max(ys_all) * 1.38)
    ax.set_xlabel("Late-third household real consumption / benign baseline (higher is better)")
    ax.set_ylabel("S(K2) systemic distress AUC (lower is better)")
    ax.set_title("D. Late-horizon welfare vs K2 financial distress (compound)")
    reg_handles = [plt.Line2D([0], [0], marker=MARKERS_REG[r], color="w", markerfacecolor="#555555", markeredgecolor="black", markersize=8, label=r) for r in ("R_UBI", "R_LOCK", "R_DUEL")]
    arm_handles = [plt.Line2D([0], [0], marker="o", color="w", markerfacecolor=COLORS[c], markersize=8, label=c) for c in ARMS]
    leg1 = ax.legend(handles=reg_handles, loc="upper left", fontsize=8, title="Regime (shape)", framealpha=1.0)
    ax.add_artist(leg1)
    ax.legend(handles=arm_handles, loc="upper right", ncol=4, fontsize=8, title="Arm (color)", framealpha=1.0)

    p1 = odir / "fig_v2_lockin_vs_ubi.png"
    fig.savefig(p1, dpi=160)
    plt.close(fig)

    # ---------------- Figure 2 ----------------
    fig, axes = plt.subplots(2, 2, figsize=(13.5, 10.0))
    fig.subplots_adjust(hspace=0.34, wspace=0.26, top=0.90, bottom=0.08, left=0.08, right=0.98)
    fig.suptitle("A1 vs A2 frontier: honest-channel access, financial protection and distributional trade-offs",
                 fontsize=13, fontweight="bold")

    ax = axes[0, 0]
    seeds = sorted({r["seed"] for r in runs})
    om = {s: idx[("M", "Ø", "compound", s)]["mean_output"] for s in seeds}
    ax.axvline(0.0, color="black", lw=0.8, ls=":")
    for arm in ARMS:
        xs, ys = [], []
        for s in seeds:
            oa = idx[(arm, "Ø", "compound", s)]["mean_output"]
            d = idx[(arm, "Ø", "compound", s)]["honest_loan_denial_rate"]
            if om[s] > 0 and d is not None:
                xs.append((oa - om[s]) / om[s] * 100.0)
                ys.append(d)
        mx, my = float(np.mean(xs)), float(np.mean(ys))
        sx = 1.96 * float(np.std(xs, ddof=1)) / np.sqrt(len(xs)) if len(xs) > 1 else 0.0
        sy = 1.96 * float(np.std(ys, ddof=1)) / np.sqrt(len(ys)) if len(ys) > 1 else 0.0
        ax.errorbar(mx, my, xerr=sx, yerr=sy, fmt="o", color=COLORS[arm], ecolor=COLORS[arm], elinewidth=1.2, capsize=4, markersize=8)
        offsets = {"S": (-95, -32), "M": (14, 22), "A1": (-25, 16), "A2": (10, 10)}
        ax.annotate(f"{arm} ({mx:+.1f}%, {my:.2f})", (mx, my), textcoords="offset points", xytext=offsets[arm], fontsize=8, fontweight="bold")
    ax.set_title("A. Ø compound: nominal GC receipts penalty vs honest loan denial")
    ax.set_xlabel("Mean nominal GC receipts (output_value) change vs M (%)")
    ax.set_ylabel("Honest loan denial rate (lower is better)")
    ax.set_ylim(-0.14, 1.14)
    xy_a2 = ((desc["compound"]["Ø"]["A2"]["mean_output"] / desc["compound"]["Ø"]["M"]["mean_output"] - 1) * 100,
             desc["compound"]["Ø"]["A2"]["honest_loan_denial_rate_mean"])
    xy_a1 = ((desc["compound"]["Ø"]["A1"]["mean_output"] / desc["compound"]["Ø"]["M"]["mean_output"] - 1) * 100,
             desc["compound"]["Ø"]["A1"]["honest_loan_denial_rate_mean"])
    ax.annotate("", xy=xy_a2, xytext=xy_a1, arrowprops=dict(arrowstyle="->", color="#444444", lw=1.2, ls="--"))
    ax.text(0.02, 0.03, "Error bars: 95% CI of the mean over 64 seeds", transform=ax.transAxes, fontsize=8, color="#555555")

    ax = axes[0, 1]
    labels_bar = []
    a1_vals, a2_vals, m_vals = [], [], []
    for reg in ("Ø", "R_UBI", "R_LOCK", "R_DUEL"):
        for shock in ("compound", "price_shock"):
            labels_bar.append(f"{reg} ({shock})")
            a1_vals.append(desc[shock][reg]["A1"]["k2_mean"])
            a2_vals.append(desc[shock][reg]["A2"]["k2_mean"])
            m_vals.append(desc[shock][reg]["M"]["k2_mean"])
    xb = np.arange(len(labels_bar))
    ax.plot(xb, m_vals, color=COLORS["M"], ls=":", marker="x", label="M (reference)")
    ax.plot(xb, a1_vals, color=COLORS["A1"], marker="o", label="A1")
    ax.plot(xb, a2_vals, color=COLORS["A2"], marker="s", lw=2.0, label="A2")
    ax.set_xticks(xb)
    ax.set_xticklabels(labels_bar, fontsize=7.5, rotation=30, ha="right")
    ax.set_ylabel("S(K2) systemic distress AUC (lower is better)")
    ax.set_title("B. S(K2) across regimes and shock families")
    ax.legend(loc="upper right", fontsize=8, framealpha=1.0)
    ax.set_ylim(0, max(m_vals) * 1.32)

    ax = axes[1, 0]
    cats = ["R_UBI\nbenign", "R_UBI\nprice", "R_UBI\ncompound", "R_DUEL\ncompound"]
    keys_c = [("benign", "R_UBI"), ("price_shock", "R_UBI"), ("compound", "R_UBI"), ("compound", "R_DUEL")]
    w = 0.27
    for i, arm in enumerate(("M", "A1", "A2")):
        vals = [desc[s][r][arm]["u_syndicate_default_rate_mean"] for s, r in keys_c]
        pos = np.arange(len(cats)) + (i - 1) * w
        ax.bar(pos, vals, width=w, color=COLORS[arm], edgecolor="black", linewidth=0.4, label=arm)
        for p, v in zip(pos, vals):
            ax.text(p, v + 0.02, f"{v:.2f}", ha="center", va="bottom", fontsize=7)
    ax.set_xticks(np.arange(len(cats)))
    ax.set_xticklabels(cats, fontsize=8)
    ax.set_ylim(0, 1.15)
    ax.set_ylabel("Mean UBI-syndicate default rate (0 to 1)")
    ax.set_title("C. UBI credit-syndicate defaults (Goodhart insolvency)")
    ax.legend(loc="upper right", fontsize=8)

    ax = axes[1, 1]
    for reg in ("Ø", "R_UBI", "R_LOCK", "R_DUEL"):
        for shock in ("compound", "price_shock", "benign"):
            x1 = desc[shock][reg]["A1"]["honest_loan_denial_rate_mean"]
            x2 = desc[shock][reg]["A2"]["honest_loan_denial_rate_mean"]
            y1 = desc[shock][reg]["A1"]["real_ubi_index_mean"]
            y2 = desc[shock][reg]["A2"]["real_ubi_index_mean"]
            if x1 is not None and x2 is not None:
                ax.plot([x1, x2], [y1, y2], color="#666666", lw=0.8, zorder=1)
            if x1 is not None:
                ax.scatter(x1, y1, marker="o", s=55, color=COLORS["A1"], zorder=3)
            if x2 is not None:
                ax.scatter(x2, y2, marker="s", s=55, color=COLORS["A2"], edgecolor="black", zorder=3)
    ax.scatter([], [], marker="o", color=COLORS["A1"], label="A1 (circles)")
    ax.scatter([], [], marker="s", color=COLORS["A2"], edgecolor="black", label="A2 (squares)")
    ax.set_xlabel("Honest loan denial rate (lower is better; points with loan requests)")
    ax.set_ylabel("Real UBI index (mean real consumption / benign baseline)")
    ax.set_title("D. A1-to-A2 shift in denial vs real consumption (all regimes/shocks)")
    ax.legend(loc="upper left", fontsize=8)

    p2 = odir / "fig_v2_a1_vs_a2_frontier.png"
    fig.savefig(p2, dpi=160)
    plt.close(fig)
    return [p1, p2]


if __name__ == "__main__":
    import sys
    paths = make_figures(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None)
    print("\n".join(str(p) for p in paths))
