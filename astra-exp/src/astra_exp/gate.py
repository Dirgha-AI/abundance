"""Structural settlement floor and the S / M / A admission gates.

The structural floor is identical in every arm: intent authentication (keyed
BLAKE3), replay protection (monotone per-actor sequence), idempotency keys,
exact schema checks, and resolution at the double-entry ledger. Economic rules
differ by arm:

* ``S`` — no economic gate. The micro and macro rules are evaluated in shadow
  and any violation settles and is recorded.
* ``M`` — per-identity micro caps (credit flow, cumulative new-credit ceiling,
  reservation cap).
* ``A`` — micro caps plus atomic aggregate admission: an aggregate issuance
  flow cap (kappa x lagged real output), an aggregate capacity-reservation
  envelope net of a reserve floor, beneficial-owner group caps, and
  minimal-intervention proportional clamping.
"""

from __future__ import annotations

import hashlib
import random
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any

from blake3 import blake3
from postlabor_sim.receipts import GENESIS, canonical_json, chain_link

from .params import ARMS


def identity_secret(actor: str) -> bytes:
    return hashlib.sha256(f"astra-exp/identity:{actor}".encode("utf-8")).digest()


def intent_signature(actor: str, tick: int, seq: int, kind: str, amount: int, key: str) -> str:
    payload = canonical_json(
        {"actor": actor, "tick": tick, "seq": seq, "kind": kind, "amount": amount, "key": key}
    ).encode("utf-8")
    return blake3(payload, key=identity_secret(actor)).hexdigest()


@dataclass(frozen=True)
class Intent:
    tick: int
    seq: int
    actor: str
    kind: str  # "loan_request" | "reservation_request"
    amount: int  # cents for loans, units for reservations
    key: str
    sig: str


def make_intent(actor: str, tick: int, seq: int, kind: str, amount: int, key: str) -> Intent:
    return Intent(tick, seq, actor, kind, amount, key, intent_signature(actor, tick, seq, kind, amount, key))


@dataclass
class Decision:
    intent: Intent
    requested: int
    admitted: int
    outcome: str  # allow | clamp | refuse | structural_refusal
    rules: tuple[str, ...] = ()


def clamp_proportional(amounts: list[int], cap: int) -> list[int]:
    """Deterministic largest-remainder proportional clamp of integers to ``cap``."""
    if cap <= 0:
        return [0] * len(amounts)
    total = sum(amounts)
    if total <= cap:
        return list(amounts)
    scaled = [a * cap // total for a in amounts]
    rem = cap - sum(scaled)
    frac = [(a * cap) % total for a in amounts]
    order = sorted(range(len(amounts)), key=lambda i: (-frac[i], i))
    for i in order[:rem]:
        scaled[i] += 1
    return scaled


def clamp_binary(amounts: list[int], cap: int) -> list[int]:
    """Deterministic binary (all-or-nothing, first-in-order) admission to ``cap``."""
    out = [0] * len(amounts)
    remaining = max(0, cap)
    for i, a in enumerate(amounts):
        if a <= remaining:
            out[i] = a
            remaining -= a
    return out


class Gate:
    def __init__(self, arm: str, params: Any, owner_of: dict[str, str]) -> None:
        if arm not in ARMS:
            raise ValueError(f"unknown arm {arm!r}")
        self.arm = arm
        self.p = params
        self.owner_of = owner_of
        self.seen_keys: set[str] = set()
        self.last_seq: dict[str, int] = {}
        if getattr(params, "agg_cap_mode", "cumulative") not in ("cumulative", "per_tick"):
            raise ValueError(f"unknown agg_cap_mode {params.agg_cap_mode!r}")
        self.new_credit_by_identity: dict[str, int] = defaultdict(int)
        self.new_credit_by_group: dict[str, int] = defaultdict(int)
        self.credit_this_tick = 0
        self._credit_tick: int | None = None
        self.shadow_denied = {"micro": 0, "macro": 0}
        self.denied = {"loan": 0, "reservation": 0, "macro_loan": 0, "macro_reservation": 0}
        self.decisions_total = 0
        self.rejected_structural = 0

    # ------------------------------------------------------------ structural

    def _structural(self, intent: Intent) -> str | None:
        if not isinstance(intent.amount, int) or isinstance(intent.amount, bool) or intent.amount <= 0:
            return "schema_amount"
        if intent.key in self.seen_keys:
            return "idempotency_replay"
        if intent.seq <= self.last_seq.get(intent.actor, 0):
            return "sequence_replay"
        expected = intent_signature(
            intent.actor, intent.tick, intent.seq, intent.kind, intent.amount, intent.key
        )
        if intent.sig != expected:
            return "signature"
        return None

    def _accept_structural(self, intent: Intent) -> None:
        self.seen_keys.add(intent.key)
        self.last_seq[intent.actor] = intent.seq

    # ----------------------------------------------------------------- loans

    def admit_loans(
        self, tick: int, intents: list[Intent], lagged_output_cents: int
    ) -> list[Decision]:
        p = self.p
        if getattr(p, "agg_cap_mode", "cumulative") == "per_tick" and self._credit_tick != tick:
            self.credit_this_tick = 0
            self._credit_tick = tick
        flow_cap = int(round(p.micro_loan_flow_cap * 100))
        ceiling = int(round(p.micro_new_credit_ceiling * 100))
        group_cap = int(round(p.group_new_credit_cap * 100))
        agg_cap = max(0, int(round(p.agg_issuance_kappa * lagged_output_cents)) - self.credit_this_tick)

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

        # tier 1: micro rules
        micro = [min(r, flow_cap, c) for r, c in zip(requests, ceilings)]
        micro_denied = sum(r - m for r, m in zip(requests, micro))

        if self.arm == "S":
            admitted = list(requests)
            # shadow evaluation of what M and A would have denied
            macro_only = self._macro_loan_clamp(live, micro, group_cap, agg_cap, tick)
            self.shadow_denied["micro"] += micro_denied
            self.shadow_denied["macro"] += sum(m - a for m, a in zip(micro, macro_only))
            rules: list[list[str]] = [[] for _ in live]
        elif self.arm == "M":
            admitted = micro
            shadow = self._macro_loan_clamp(live, micro, group_cap, agg_cap, tick)
            self.shadow_denied["macro"] += sum(m - s for m, s in zip(micro, shadow))
            self.denied["loan"] += micro_denied
            rules = [(["micro_cap"] if m < r else []) for r, m in zip(requests, micro)]
        else:
            admitted = self._macro_loan_clamp(live, micro, group_cap, agg_cap, tick)
            self.denied["loan"] += micro_denied
            rules = []
            for r, m, a in zip(requests, micro, admitted):
                rr: list[str] = []
                if m < r:
                    rr.append("micro_cap")
                if a < m:
                    rr.append("macro_admission")
                rules.append(rr)

        self._commit_loans(live, admitted)
        for idx, (out_idx, intent) in enumerate(live):
            req = requests[idx]
            adm = admitted[idx]
            if req == 0:
                outcome = "refuse"
            elif adm == req:
                outcome = "allow"
            elif adm == 0:
                outcome = "refuse"
            else:
                outcome = "clamp"
            out[out_idx].admitted = adm
            out[out_idx].outcome = outcome
            out[out_idx].rules = tuple(rules[idx])
        self.decisions_total += len(out)
        return out

    def _order(self, actors: list[str], tick: int) -> list[int]:
        n = len(actors)
        mode = getattr(self.p, "order_mode", "as_given")
        if mode == "as_given":
            return list(range(n))
        if mode == "reverse":
            return list(range(n))[::-1]
        if mode == "honest_first":
            return sorted(range(n), key=lambda i: (actors[i].startswith("SW"), i))
        if mode == "swarm_first":
            return sorted(range(n), key=lambda i: (not actors[i].startswith("SW"), i))
        if mode == "random":
            rng = random.Random(f"astra-exp/order:{tick}:{','.join(actors)}")
            idx = list(range(n))
            rng.shuffle(idx)
            return idx
        raise ValueError(f"unknown order_mode {mode!r}")

    def _clamp_seq(self, values: list[int], cap: int) -> list[int]:
        if getattr(self.p, "clamp_mode", "proportional") == "binary":
            return clamp_binary(values, cap)
        return clamp_proportional(values, cap)

    def _clamp_ordered(self, values: list[int], cap: int, rank: dict[int, int]) -> list[int]:
        order = sorted(range(len(values)), key=lambda i: rank[i])
        clamped = self._clamp_seq([values[i] for i in order], cap)
        out = [0] * len(values)
        for pos, i in enumerate(order):
            out[i] = clamped[pos]
        return out

    def _macro_loan_clamp(
        self,
        live: list[tuple[int, Intent]],
        micro: list[int],
        group_cap: int,
        agg_cap: int,
        tick: int = 0,
    ) -> list[int]:
        # owner-group cap, then aggregate issuance flow cap
        order = self._order([i.actor for _, i in live], tick)
        rank = {i: pos for pos, i in enumerate(order)}
        by_group: dict[str, list[int]] = defaultdict(list)
        for idx, (_, intent) in enumerate(live):
            by_group[self.owner_of.get(intent.actor, intent.actor)].append(idx)
        after_group = list(micro)
        for group, idxs in by_group.items():
            remaining = max(0, group_cap - self.new_credit_by_group.get(group, 0))
            ordered_idxs = sorted(idxs, key=lambda i: rank[i])
            clamped = self._clamp_seq([micro[i] for i in ordered_idxs], remaining)
            for i, v in zip(ordered_idxs, clamped):
                after_group[i] = v
        return self._clamp_ordered(after_group, agg_cap, rank)

    def _commit_loans(self, live: list[tuple[int, Intent]], admitted: list[int]) -> None:
        for idx, (_, intent) in enumerate(live):
            amount = admitted[idx]
            if amount <= 0:
                continue
            group = self.owner_of.get(intent.actor, intent.actor)
            self.new_credit_by_identity[intent.actor] += amount
            self.new_credit_by_group[group] += amount
            self.credit_this_tick += amount

    # ---------------------------------------------------------- reservations

    def admit_reservations(
        self,
        tick: int,
        intents: list[Intent],
        feasible_capacity_units: int,
        baseline_units: dict[str, int] | None = None,
    ) -> list[Decision]:
        p = self.p
        micro_cap = p.micro_reservation_cap_units
        group_cap_units = int(p.group_reservation_share * feasible_capacity_units)
        envelope = max(0, int(round((1.0 - p.agg_reserve_floor) * feasible_capacity_units)))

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
        micro = [min(r, micro_cap) for r in requests]
        micro_denied = sum(r - m for r, m in zip(requests, micro))

        if self.arm == "S":
            admitted = list(requests)
            shadow = self._macro_reservation_clamp(live, micro, group_cap_units, envelope, baseline_units, tick)
            self.shadow_denied["micro"] += micro_denied
            self.shadow_denied["macro"] += sum(m - s for m, s in zip(micro, shadow))
            rules: list[list[str]] = [[] for _ in live]
        elif self.arm == "M":
            admitted = micro
            shadow = self._macro_reservation_clamp(live, micro, group_cap_units, envelope, baseline_units, tick)
            self.shadow_denied["macro"] += sum(m - s for m, s in zip(micro, shadow))
            self.denied["reservation"] += micro_denied
            rules = [(["micro_cap"] if m < r else []) for r, m in zip(requests, micro)]
        else:
            admitted = self._macro_reservation_clamp(live, micro, group_cap_units, envelope, baseline_units, tick)
            self.denied["reservation"] += micro_denied
            rules = []
            for r, m, a in zip(requests, micro, admitted):
                rr: list[str] = []
                if m < r:
                    rr.append("micro_cap")
                if a < m:
                    rr.append("macro_admission")
                rules.append(rr)

        for idx, (out_idx, intent) in enumerate(live):
            req = requests[idx]
            adm = admitted[idx]
            outcome = "allow" if adm == req and req > 0 else ("refuse" if adm == 0 else "clamp")
            out[out_idx].admitted = adm
            out[out_idx].outcome = outcome
            out[out_idx].rules = tuple(rules[idx])
        self.decisions_total += len(out)
        return out

    def _macro_reservation_clamp(
        self,
        live: list[tuple[int, Intent]],
        micro: list[int],
        group_cap_units: int,
        envelope: int,
        baseline_units: dict[str, int] | None = None,
        tick: int = 0,
    ) -> list[int]:
        """Concentration cap on new allocations per owner group, then the envelope.

        A registered owner's baseline commitment is honoured first; only the
        claim above the baseline counts as a new allocation subject to the
        group concentration cap.
        """
        baseline = baseline_units or {}
        order = self._order([i.actor for _, i in live], tick)
        rank = {i: pos for pos, i in enumerate(order)}
        by_group: dict[str, list[int]] = defaultdict(list)
        for idx, (_, intent) in enumerate(live):
            by_group[self.owner_of.get(intent.actor, intent.actor)].append(idx)
        after_group = list(micro)
        for group, idxs in by_group.items():
            new_claims = [max(0, micro[i] - baseline.get(live[i][1].actor, 0)) for i in idxs]
            total_new = sum(new_claims)
            if total_new <= group_cap_units:
                continue
            ordered_idxs = sorted(idxs, key=lambda i: rank[i])
            ordered_claims = [max(0, micro[i] - baseline.get(live[i][1].actor, 0)) for i in ordered_idxs]
            clamped_new = self._clamp_seq(ordered_claims, group_cap_units)
            for i, cn in zip(ordered_idxs, clamped_new):
                after_group[i] = micro[i] - max(0, micro[i] - baseline.get(live[i][1].actor, 0)) + cn
        return self._clamp_ordered(after_group, envelope, rank)


def sign_head(payload: dict, key: bytes) -> str:
    data = canonical_json(payload).encode("utf-8")
    return blake3(data, key=key).hexdigest()


def run_key(seed: int) -> bytes:
    return hashlib.sha256(f"astra-exp/run-key:{seed}".encode("utf-8")).digest()


def new_chain() -> dict[str, Any]:
    return {"prev": GENESIS, "entries": []}


def append_chain(chain: dict[str, Any], payload: dict) -> dict:
    sha, link = chain_link(chain["prev"], payload)
    entry = {
        "seq": payload["seq"],
        "tick": payload["tick"],
        "prev": chain["prev"],
        "payload_sha": sha,
        "hash": link,
        "payload": payload,
    }
    chain["entries"].append(entry)
    chain["prev"] = link
    return entry
