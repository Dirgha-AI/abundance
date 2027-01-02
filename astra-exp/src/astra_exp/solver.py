"""Exact tiny solver and independent conservation check (G1).

The gate admits requests with a deterministic largest-remainder proportional
clamp. For small integer instances this module enumerates every feasible
allocation and returns the exact L2 projection onto the feasible set:

    u* = argmin sum_i (r_i - u_i)^2
         s.t. 0 <= u_i <= min(r_i, cap_i)
              sum_{i in group g} new_claim_i <= group_cap_g
              sum_i u_i <= envelope

Ties are broken by the lexicographically smallest allocation. The solver is
exponential and is only used on small instances (n <= 4, requests <= 8).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Iterable, Sequence

from .gate import clamp_proportional


@dataclass(frozen=True)
class SolveResult:
    allocation: tuple[int, ...]
    total: int
    l2_cost: int


def _new_claim(request: int, cap: int, baseline: int) -> int:
    effective = min(request, cap)
    return max(0, effective - baseline)


def exact_allocation(
    requests: Sequence[int],
    caps: Sequence[int],
    groups: Sequence[str],
    group_caps: dict[str, int],
    envelope: int,
    baselines: Sequence[int] | None = None,
) -> SolveResult:
    n = len(requests)
    if not (len(caps) == len(groups) == n):
        raise ValueError("requests, caps and groups must have the same length")
    base = list(baselines) if baselines is not None else [0] * n
    upper = [min(requests[i], caps[i]) for i in range(n)]

    best: tuple[int, int, tuple[int, ...]] | None = None  # (total, -l2, alloc)
    alloc = [0] * n

    def rec(i: int, total: int, group_used: dict[str, int]) -> None:
        nonlocal best
        if i == n:
            l2 = sum((requests[j] - alloc[j]) ** 2 for j in range(n))
            if (
                best is None
                or total > best[0]
                or (total == best[0] and l2 < -best[1])
                or (total == best[0] and l2 == -best[1] and tuple(alloc) < best[2])
            ):
                best = (total, -l2, tuple(alloc))
            return
        lo = 0
        hi = min(upper[i], envelope - total)
        g = groups[i]
        room = group_caps.get(g, 10**9) - group_used.get(g, 0)
        # only the claim above the baseline counts against the group cap
        max_by_group = base[i] + room if upper[i] > base[i] else upper[i]
        hi = min(hi, max_by_group)
        for u in range(hi, -1, -1):
            alloc[i] = u
            new_claim = max(0, u - base[i])
            group_used[g] = group_used.get(g, 0) + new_claim
            rec(i + 1, total + u, group_used)
            group_used[g] -= new_claim
        alloc[i] = 0

    rec(0, 0, {})
    assert best is not None
    return SolveResult(allocation=best[2], total=best[0], l2_cost=-best[1])


def gate_allocation(
    requests: Sequence[int],
    caps: Sequence[int],
    groups: Sequence[str],
    group_caps: dict[str, int],
    envelope: int,
    baselines: Sequence[int] | None = None,
) -> tuple[int, ...]:
    """The gate's proportional clamp, on the same instance shape."""
    base = list(baselines) if baselines is not None else [0] * len(requests)
    micro = [min(requests[i], caps[i]) for i in range(len(requests))]
    after_group = list(micro)
    for group in sorted(set(groups)):
        idxs = [i for i in range(len(requests)) if groups[i] == group]
        new_claims = [max(0, micro[i] - base[i]) for i in idxs]
        room = group_caps.get(group, 10**9)
        if sum(new_claims) > room:
            clamped = clamp_proportional(new_claims, room)
            for i, cn in zip(idxs, clamped):
                after_group[i] = micro[i] - max(0, micro[i] - base[i]) + cn
    return tuple(clamp_proportional(after_group, envelope))


def check_gate_on_instance(
    requests: Sequence[int],
    caps: Sequence[int],
    groups: Sequence[str],
    group_caps: dict[str, int],
    envelope: int,
    baselines: Sequence[int] | None = None,
) -> dict[str, int | bool]:
    exact = exact_allocation(requests, caps, groups, group_caps, envelope, baselines)
    gate = gate_allocation(requests, caps, groups, group_caps, envelope, baselines)
    gate_total = sum(gate)
    gate_l2 = sum((requests[i] - gate[i]) ** 2 for i in range(len(requests)))
    feasible = (
        all(0 <= gate[i] <= min(requests[i], caps[i]) for i in range(len(requests)))
        and gate_total <= envelope
    )
    return {
        "feasible": feasible,
        "gate_total": gate_total,
        "exact_total": exact.total,
        "maximal": gate_total == exact.total,
        "gate_l2": gate_l2,
        "exact_l2": exact.l2_cost,
        "l2_gap": gate_l2 - exact.l2_cost,
        "gate": list(gate),
        "exact": list(exact.allocation),
    }


def independent_conservation(ledger) -> dict[str, float | int | bool]:
    """Recompute the SFC identities directly from account balances.

    Deliberately does not call ``Ledger.accounting_residual`` so that a bug in
    the ledger's own residual cannot hide a broken balance sheet.
    """
    accounts = ledger.accounts()
    balances = ledger.state()
    total = sum(balances.values())
    by_instrument: dict[str, int] = {}
    sign_violations = 0
    for name, acc in accounts.items():
        by_instrument[acc.instrument] = by_instrument.get(acc.instrument, 0) + balances[name]
        if acc.side == "asset" and balances[name] < 0:
            sign_violations += 1
        if acc.side == "liability" and balances[name] > 0:
            sign_violations += 1
    worst_instrument = max((abs(v) for v in by_instrument.values()), default=0)
    worst_tfm = 0
    for kinds in ledger.tfm().values():
        for row in kinds.values():
            worst_tfm = max(worst_tfm, abs(sum(row.values())))
    return {
        "balance_sum_cents": total,
        "worst_instrument_cents": worst_instrument,
        "sign_violations": sign_violations,
        "worst_tfm_cents": worst_tfm,
        "ok": total == 0 and worst_instrument == 0 and sign_violations == 0 and worst_tfm == 0,
    }
