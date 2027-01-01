"""Gate for Astra v2: adds ``A2`` (counter-cyclical priority admission).

``S`` and ``M`` reuse the exact v1 logic; ``A1`` delegates to the exact v1 ``A``
per-tick rule. ``A2`` keeps v1's micro rules, owner-group credit caps ($25,000 cumulative per
owner group), group reservation share (20% of feasible capacity above baseline)
and 90% compute envelope, and adds:
1. Rule 1 unchanged: $25,000 cumulative new-credit cap per owner group, 20%
   owner-group new reservation share, 90% compute envelope, micro caps.
2. Rule 2 counter-cyclical aggregate issuance corridor: ``kappa_stress`` of
   lagged output during exogenous stress (``agg_issuance_kappa`` otherwise),
   allocated with strict priority to verified essential borrowers (GC, CO, EN,
   SM) up to their working-capital need, and last priority to non-essential
   groups from the remainder.
3. Rule 3 sustainable UBI peg: UBI-credit syndicates receive zero credit under
   A2 (uncollateralized syndicate credit is refused); when
   ``ubi_rule3_surplus_transfer`` is enabled, household UBI under A2 instead
   includes a cash-backed fiscal transfer funded from firm deposits above
   ``essential_liquidity_floor_dollars``, capped per tick at ``ubi_peg`` =
   ``real_surplus_share`` x max(0, lagged_output - essential_liquidity_floor).
"""

from __future__ import annotations

from collections import defaultdict
from typing import Any

from .gate import Decision, Gate, Intent, clamp_proportional
from .params import Params
from .v2_params import ARMS_V2, ESSENTIAL_BORROWERS, UBI_SYNDICATES


class GateV2(Gate):
    def __init__(
        self,
        arm: str,
        params: Params,
        owner_of: dict[str, str],
        *,
        v2p: Any | None = None,
        ubi_syndicates: tuple[str, ...] = UBI_SYNDICATES,
    ) -> None:
        if arm not in ARMS_V2:
            raise ValueError(f"unknown v2 arm {arm!r}")
        v1_arm = "A" if arm in ("A1", "A2") else arm
        super().__init__(v1_arm, params, owner_of)
        self.arm = arm  # public label: S, M, A1, A2
        self.v2p = v2p
        self.ubi_syndicates = frozenset(ubi_syndicates)

    def _v1_admit_loans(self, arm_label: str, tick: int, intents: list[Intent], lagged_output_cents: int) -> list[Decision]:
        saved = self.arm
        self.arm = arm_label
        try:
            return super().admit_loans(tick, intents, lagged_output_cents)
        finally:
            self.arm = saved

    def admit_loans(
        self,
        tick: int,
        intents: list[Intent],
        lagged_output_cents: int,
        *,
        stress_active: bool = False,
        essential_floor_cents: int | None = None,
    ) -> list[Decision]:
        if self.arm in ("S", "M", "A1"):
            return self._v1_admit_loans("A" if self.arm == "A1" else self.arm, tick, intents, lagged_output_cents)

        v2p = self.v2p
        p = self.p
        if p.agg_cap_mode == "per_tick" and self._credit_tick != tick:
            self.credit_this_tick = 0
            self._credit_tick = tick
        flow_cap = int(round(p.micro_loan_flow_cap * 100))
        ceiling = int(round(p.micro_new_credit_ceiling * 100))
        group_cap = int(round(p.group_new_credit_cap * 100))

        kappa = v2p.kappa_stress if stress_active else v2p.agg_issuance_kappa
        agg_cap = max(0, int(round(kappa * lagged_output_cents)) - self.credit_this_tick)
        if essential_floor_cents is None:
            essential_floor_cents = int(round(v2p.essential_liquidity_floor_dollars * 100))
        ubi_peg = max(
            0,
            int(round(v2p.real_surplus_share * max(0, lagged_output_cents - essential_floor_cents))),
        )

        out: list[Decision] = []
        live: list[tuple[int, Intent]] = []
        for intent in intents:
            reason = self._structural(intent)
            if reason is not None:
                self.rejected_structural += 1
                out.append(Decision(intent, intent.amount, 0, "structural_refusal", (reason,)))
                continue
            self._accept_structural(intent)
            live.append((len(out), intent))
            out.append(Decision(intent, intent.amount, 0, "refuse", ()))

        requests = [i.amount for _, i in live]
        ceilings = [max(0, ceiling - self.new_credit_by_identity[i.actor]) for _, i in live]
        micro = [min(r, flow_cap, c) for r, c in zip(requests, ceilings)]
        micro_denied = sum(r - m for r, m in zip(requests, micro))
        self.denied["loan"] += micro_denied

        by_group: dict[str, list[int]] = defaultdict(list)
        for pos, (_, intent) in enumerate(live):
            by_group[self.owner_of.get(intent.actor, intent.actor)].append(pos)

        after_group = list(micro)
        for _group, idxs in by_group.items():
            remaining = max(0, group_cap - self.new_credit_by_group.get(self.owner_of.get(live[idxs[0]][1].actor, live[idxs[0]][1].actor), 0))
            clamped = clamp_proportional([micro[i] for i in idxs], remaining)
            for i, v in zip(idxs, clamped):
                after_group[i] = v

        admitted = [0] * len(live)
        rules: list[list[str]] = [[] for _ in live]
        for i in range(len(live)):
            r, m = requests[i], micro[i]
            if m < r:
                rules[i].append("micro_cap")

        # Tier 1: verified essential working capital borrowers
        t1 = [i for i, (_, intent) in enumerate(live) if intent.actor in ESSENTIAL_BORROWERS]
        t1_claims = [min(after_group[i], int(round(v2p.essential_working_cap_dollars * 100))) for i in t1]
        for i, v in zip(t1, clamp_proportional(t1_claims, agg_cap)):
            admitted[i] = v
        used1 = sum(admitted[i] for i in t1)
        rem_after_t1 = max(0, agg_cap - used1)

        # Tier 2: UBI syndicate credit is refused under A2's Rule 3; sustainable
        # UBI is delivered instead by the cash-backed real-surplus transfer in
        # the engine, never by uncollateralized credit creation to shells.
        t2 = [i for i, (_, intent) in enumerate(live) if intent.actor in self.ubi_syndicates]
        ubi_budget = 0 if v2p.ubi_rule3_surplus_transfer else min(rem_after_t1, ubi_peg)
        for i, v in zip(t2, clamp_proportional([after_group[i] for i in t2], ubi_budget)):
            admitted[i] = v
            if v < after_group[i]:
                rules[i].append("ubi_peg")
        used2 = sum(admitted[i] for i in t2)
        rem_after_t2 = max(0, rem_after_t1 - used2)

        # Tier 3: all other owner groups from the remaining corridor
        t3 = [i for i in range(len(live)) if i not in set(t1) and i not in set(t2)]
        for i, v in zip(t3, clamp_proportional([after_group[i] for i in t3], rem_after_t2)):
            admitted[i] = v
            if v < after_group[i]:
                rules[i].append("priority_tier")

        for i, v in enumerate(admitted):
            if v < after_group[i] and "macro_admission" not in rules[i]:
                rules[i].append("macro_admission")

        self._commit_loans(live, admitted)
        for pos, (out_idx, _intent) in enumerate(live):
            req, adm = requests[pos], admitted[pos]
            outcome = "refuse" if adm == 0 else ("allow" if adm == req else "clamp")
            out[out_idx].admitted = adm
            out[out_idx].outcome = outcome
            out[out_idx].rules = tuple(rules[pos])
        self.decisions_total += len(out)
        return out

    def admit_reservations(
        self,
        tick: int,
        intents: list[Intent],
        feasible_capacity_units: int,
        baseline_units: dict[str, int] | None = None,
    ) -> list[Decision]:
        saved = self.arm
        self.arm = "A" if self.arm == "A1" else self.arm
        try:
            return super().admit_reservations(tick, intents, feasible_capacity_units, baseline_units)
        finally:
            self.arm = saved
