#!/usr/bin/env python3
"""Generate the paper figures from the two pre-registered confirmation JSON files.

Reads results/confirmation_per_tick/confirmation.json (corrected per-tick rule,
seeds 201-264) and results/confirmation/confirmation.json (cumulative-budget
variant, seeds 101-164) relative to this script and writes PNG and SVG files
next to it. Every plotted value comes from those JSON files; nothing is typed
in by hand except labels and axis layout.
"""
import json
import sys
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
PT = json.load(open(ROOT / "results/confirmation_per_tick/confirmation.json"))
CU = json.load(open(ROOT / "results/confirmation/confirmation.json"))

ARM_COLOR = {"S": "#8a8f98", "M": "#c9852f", "A": "#2f6f8f"}
PT_COLOR = "#1f3b57"
CU_COLOR = "#b5651d"
SHOCK_LABEL = {"benign": "Benign", "price_shock": "Price shock", "compound": "Compound"}
REGIMES = ["Ø", "R1", "R2"]
ARMS = ["S", "M", "A"]

plt.rcParams.update({
    "font.family": "DejaVu Sans",
    "font.size": 9,
    "axes.titlesize": 9.5,
    "axes.labelsize": 8.5,
    "axes.spines.top": False,
    "axes.spines.right": False,
    "figure.dpi": 200,
})


def save(fig, stem):
    fig.savefig(HERE / f"{stem}.png", bbox_inches="tight", facecolor="white")
    fig.savefig(HERE / f"{stem}.svg", bbox_inches="tight", facecolor="white")
    plt.close(fig)
    print("wrote", HERE / f"{stem}.png", HERE / f"{stem}.svg")


# --- Figure 1: forest plot, both confirmations, separate units per panel ---
AUC_ROWS = [
    ("tau_adv:compound:R1", "primary", "Co-primary: compound, R1"),
    ("tau_adv:compound:R2", "primary", "Co-primary: compound, R2"),
    ("tau_adv:price_shock:R1", "secondary", "Secondary: price_shock, R1"),
    ("tau_adv:price_shock:R2", "secondary", "Secondary: price_shock, R2"),
    ("tau_adv:benign:R1", "secondary", "Secondary: benign, R1"),
    ("tau_adv:benign:R2", "secondary", "Secondary: benign, R2"),
    ("parent_A_minus_M:compound:Ø:K2", "secondary", "Secondary: parent A-M, compound Ø, K2"),
    ("parent_A_minus_M:compound:Ø:K3", "secondary", "Secondary: parent A-M, compound Ø, K3"),
]
OUT_ROWS = [
    ("relative_output_A_minus_M:compound:Ø", "Relative output, compound Ø"),
    ("relative_output_A_minus_M:price_shock:Ø", "Relative output, price_shock Ø"),
]


def get_test(d, key, kind):
    if kind == "primary":
        return d["primary"]["tests"][key]
    return d["secondary"]["tests"][key]


fig, (ax_a, ax_b) = plt.subplots(
    1, 2, figsize=(10.4, 4.6), gridspec_kw={"width_ratios": [1.55, 1.0]}
)

# Panel A: distress-fraction differences
y = np.arange(len(AUC_ROWS))[::-1]
for d, color, marker, offset, name in [
    (PT, PT_COLOR, "o", 0.16, "Corrected per-tick rule, seeds 201-264 (n = 64)"),
    (CU, CU_COLOR, "s", -0.16, "Cumulative-budget variant, seeds 101-164 (n = 64)"),
]:
    for yi, (key, kind, _) in zip(y, AUC_ROWS):
        t = get_test(d, key, kind)
        ax_a.plot([t["ci_low"], t["ci_high"]], [yi + offset, yi + offset], color=color, lw=1.5, solid_capstyle="butt")
        ax_a.plot([t["mean"]], [yi + offset], marker=marker, color=color, ms=5, label=name if yi == y[0] else None)
ax_a.axvline(0.0, color="#999999", lw=0.9, ls="--")
ax_a.set_yticks(y)
ax_a.set_yticklabels([r[2] for r in AUC_ROWS], fontsize=8)
ax_a.set_xlim(-0.41, 0.03)
ax_a.set_xticks([-0.4, -0.3, -0.2, -0.1, 0.0])
ax_a.set_xlabel("Distress-fraction difference (95% CI)")
ax_a.set_title("A. Co-primary and secondary AUC contrasts")
ax_a.grid(axis="x", color="#e6e6e6", lw=0.6)
ax_a.set_axisbelow(True)

# Panel B: relative output differences in percent
yb = np.arange(len(OUT_ROWS))[::-1]
for d, color, marker, offset, name in [
    (PT, PT_COLOR, "o", 0.14, "Per-tick (201-264)"),
    (CU, CU_COLOR, "s", -0.14, "Cumulative (101-164)"),
]:
    for yi, (key, _) in zip(yb, OUT_ROWS):
        t = get_test(d, key, "secondary")
        m, lo, hi = 100 * t["mean"], 100 * t["ci_low"], 100 * t["ci_high"]
        ax_b.plot([lo, hi], [yi + offset, yi + offset], color=color, lw=1.5, solid_capstyle="butt")
        ax_b.plot([m], [yi + offset], marker=marker, color=color, ms=5, label=name if yi == yb[0] else None)
        ax_b.text(hi + 0.9, yi + offset, f"{m:+.2f}%", va="center", ha="left", fontsize=7, color=color)
ax_b.axvline(0.0, color="#999999", lw=0.9, ls="--")
ax_b.set_yticks(yb)
ax_b.set_yticklabels([r[1] for r in OUT_ROWS], fontsize=8)
ax_b.set_xlim(-44, 8)
ax_b.set_xlabel("Relative mean output (A - M) / M, % (95% CI)")
ax_b.set_title("B. Relative output contrasts (Ø arm)")
ax_b.grid(axis="x", color="#e6e6e6", lw=0.6)
ax_b.set_axisbelow(True)

handles, labels = ax_a.get_legend_handles_labels()
fig.legend(handles, labels, loc="upper center", ncol=2, frameon=False, bbox_to_anchor=(0.5, 0.985), fontsize=8)
fig.suptitle("Pre-registered contrasts with 95% percentile bootstrap intervals; all permutation p-values sit at the 1/4,001 floor", y=1.075, fontsize=9.5)
fig.tight_layout(rect=(0, 0, 1, 0.93))
save(fig, "fig1_forest_contrasts")

# --- Figure 2: per-institution distress decomposition, all shocks and regimes ---
fig, axes = plt.subplots(3, 3, figsize=(10.2, 8.0), sharey=True)
insts = ["BK", "EN", "GC", "CO"]
xi = np.arange(len(insts))
w = 0.26
for i, shock in enumerate(["benign", "price_shock", "compound"]):
    for j, reg in enumerate(REGIMES):
        ax = axes[i, j]
        for k, arm in enumerate(ARMS):
            vals = [PT["descriptive"][shock][reg][arm]["per_institution_distress"][inst] for inst in insts]
            ax.bar(xi + (k - 1) * w, vals, width=w, color=ARM_COLOR[arm], label=f"Arm {arm}")
        ax.set_xticks(xi)
        ax.set_xticklabels(["BK", "EN", "GC", "CO"], fontsize=7.5)
        ax.set_ylim(0, 0.85)
        ax.grid(axis="y", color="#e6e6e6", lw=0.6)
        ax.set_axisbelow(True)
        ax.axvline(1.5, color="#bbbbbb", lw=0.8, ls=":")
        if i == 0:
            ax.set_title({"Ø": "No adversary (Ø)", "R1": "Rogue institution (R1)", "R2": "8-identity swarm (R2)"}[reg])
        if j == 0:
            ax.set_ylabel(f"{SHOCK_LABEL[shock]}\nmean distress fraction")
handles, labels = axes[0, 0].get_legend_handles_labels()
fig.legend(handles, labels, loc="upper center", ncol=3, frameon=False, bbox_to_anchor=(0.5, 0.985))
fig.suptitle("Per-institution distress by shock, regime and arm (corrected per-tick rule, seeds 201-264; mean over 120 ticks)", y=1.025, fontsize=9.5)
fig.tight_layout(rect=(0, 0, 1, 0.955))
save(fig, "fig2_institution_distress")

# --- Figure 3: honest-channel cost versus protection on the Ø arm ---
shocks = ["price_shock", "compound"]
series = [
    ("M", PT, "M, per-tick", "#c9852f", None, 1.0),
    ("A", PT, "A, per-tick", "#2f6f8f", None, 1.0),
    ("M", CU, "M, cumulative", "#e2b877", "//", 1.0),
    ("A", CU, "A, cumulative", "#8fbdd2", "//", 1.0),
]
panels = [
    ("writeoffs_mean", "A. Protection: bank write-offs ($)", "Dollars per run", "{:,.0f}"),
    ("missed_events_mean", "B. Missed obligations", "Events per run", "{:.1f}"),
    ("legal_intent_denial_loan", "C. Honest loan denial (%)", "Denied share of requested (%)", "{:.2f}%"),
    ("mean_output", "D. Mean output (nominal)", "Dollars per tick", "{:,.0f}"),
]
fig, axes = plt.subplots(1, 4, figsize=(11.2, 3.2))
xs = np.arange(len(shocks))
for ax, (field, title, ylabel, fmt) in zip(axes, panels):
    all_vals = []
    for arm, d, name, color, hatch, scale in series:
        for shock in shocks:
            v = d["descriptive"][shock]["Ø"][arm][field]
            all_vals.append(100 * v if field == "legal_intent_denial_loan" else v)
    top = max(all_vals) if all_vals else 1.0
    top = top if top > 0 else 1.0
    ax.set_ylim(0, top * 1.36)
    for idx, (arm, d, name, color, hatch, scale) in enumerate(series):
        vals = []
        for shock in shocks:
            v = d["descriptive"][shock]["Ø"][arm][field]
            vals.append(100 * v if field == "legal_intent_denial_loan" else v)
        xpos = xs + (idx - 1.5) * 0.2
        bars = ax.bar(xpos, vals, width=0.2, color=color, edgecolor="#666666" if hatch else color,
                      linewidth=0.5, hatch=hatch, label=name)
        for b, v in zip(bars, vals):
            ax.text(b.get_x() + b.get_width() / 2, v + top * 0.015, fmt.format(v),
                    ha="center", va="bottom", fontsize=6.2, rotation=90)
    ax.set_xticks(xs)
    ax.set_xticklabels([SHOCK_LABEL[s] for s in shocks], fontsize=8)
    ax.set_title(title)
    ax.set_ylabel(ylabel)
    ax.grid(axis="y", color="#e6e6e6", lw=0.6)
    ax.set_axisbelow(True)
handles, labels = axes[0].get_legend_handles_labels()
fig.legend(handles, labels, loc="upper center", ncol=4, frameon=False, bbox_to_anchor=(0.5, 0.995), fontsize=8)
fig.suptitle("Honest-channel cost and protection on the Ø arm (no adversary): per-tick rule (201-264) and cumulative variant (101-164)", y=1.075, fontsize=9.5)
fig.tight_layout(rect=(0, 0, 1, 0.93), w_pad=1.8)
save(fig, "fig3_honest_cost")
