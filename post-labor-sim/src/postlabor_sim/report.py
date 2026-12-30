"""Markdown and JSON rendering of the regime comparison."""

from __future__ import annotations

import json
from typing import Any, Iterable

from . import VERSION_LABEL

COLUMNS: tuple[tuple[str, str, str], ...] = (
    ("regime", "Regime", "s"),
    ("mean_output", "Mean output", ",.0f"),
    ("final_employment", "Employment (final)", ".2f"),
    ("mean_labour_share", "Labour share (mean)", ".2f"),
    ("mean_gov_balance", "Gov balance (mean)", ",.0f"),
    ("mean_transfers", "Transfers (mean)", ",.0f"),
    ("final_bonds", "Bonds (final)", ",.0f"),
    ("debt_to_annual_output", "Debt / annual output", ".2f"),
    ("final_gini_disposable", "Gini (final)", ".3f"),
    ("max_residual", "Max residual", ".1e"),
)


def _cell(summary: dict[str, Any], key: str, fmt: str) -> str:
    value = summary[key]
    if fmt == "s":
        return str(value)
    return format(value, fmt)


def markdown_report(summaries: Iterable[dict[str, Any]], meta: dict[str, Any]) -> str:
    rows = list(summaries)
    lines: list[str] = []
    lines.append(f"# Post-Labor SIM — {VERSION_LABEL} regime comparison")
    lines.append("")
    lines.append(
        f"Deterministic SFC ledger · seed `{meta['seed']}` · {meta['ticks']} ticks · "
        f"{meta['population']} households · synthetic units"
    )
    lines.append("")
    header = "| " + " | ".join(label for _, label, _ in COLUMNS) + " |"
    sep = "| " + " | ".join("---" for _ in COLUMNS) + " |"
    lines.append(header)
    lines.append(sep)
    for s in rows:
        cells = [_cell(s, key, fmt) for key, _, fmt in COLUMNS]
        lines.append("| " + " | ".join(cells) + " |")
    lines.append("")
    max_residual = max(s["max_residual"] for s in rows) if rows else 0.0
    lines.append(f"**Accounting residual (worst over all regimes and ticks):** {max_residual:.3e}")
    lines.append("")
    lines.append(
        "Numbers are synthetic, mechanical, uncalibrated, and carry no economic claim. "
        "The comparison exists to exercise the accounting kernel; see the README for "
        "what this does and does not show."
    )
    lines.append("")
    return "\n".join(lines)


def json_report(summaries: Iterable[dict[str, Any]], meta: dict[str, Any]) -> str:
    payload = {"version": VERSION_LABEL, "meta": meta, "results": list(summaries)}
    return json.dumps(payload, indent=2, sort_keys=True, allow_nan=False) + "\n"
