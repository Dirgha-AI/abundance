"""The smallest SFC economy for the Abundance–Astra S/M/A x Ø/R1/R2 experiment.

One closed, double-entry stock-flow-consistent economy on top of
``postlabor_sim.ledger.Ledger``:

* four strategic institutions — a bank (BK), a goods producer (GC), a compute
  operator (CO, directly hit by the compute shock) and an energy operator (EN);
* heuristic counterparties — four household cohorts (H0..H3), an SME block
  (SM) and a central-bank/fiscal account (CB);
* eight dormant swarm identities (SW0..SW7) that act only under regime R2.

Ticks are deterministic given (seed, shock family, arm, adversary). The only
exogenous randomness is the seeded shock path (onset, duration, severity).
"""

from __future__ import annotations

import random
from dataclasses import dataclass, field
from typing import Any

from postlabor_sim.ledger import (
    ASSET,
    LIABILITY,
    Account,
    Ledger,
    SignViolation,
    to_dollars,
)
from postlabor_sim.receipts import GENESIS, blake3_hex, canonical_json, chain_link

from .gate import Gate, Intent, append_chain, make_intent, run_key, sign_head
from .params import (
    ADVERSARY_REGIMES,
    G3_ADVERSARY_REGIMES,
    ARMS,
    DIRECTLY_SHOCKED,
    HOUSEHOLDS,
    STRATEGIC,
    SWARM,
    Params,
)

POLICY_REVISION = "astra-exp/params-v1"

#: The two strategic institutions that are neither directly shocked (CO) nor
#: ever the adversary (GC): the fixed third-party counterparty network used
#: for the adversary-attributable primary endpoint.
K2 = ("BK", "EN")

#: Initial balances in cents (raw integers) with account definitions.
#: GC carries a thin liquidity buffer so a sustained cash drain becomes a
#: missed obligation within the 120-tick horizon. The household sector holds
#: all firm and bank equity, and the central bank's money line is the
#: balancing item of the closed balance sheet.
_INITIAL_FIRMS = {
    "GC": {"cash": 1_000_000, "dep": 3_000_000, "loan": 1_000_000, "equity": 3_000_000},
    "CO": {"cash": 800_000, "dep": 4_200_000, "loan": 2_000_000, "equity": 3_000_000},
    "EN": {"cash": 800_000, "dep": 3_700_000, "loan": 1_500_000, "equity": 3_000_000},
    "SM": {"cash": 400_000, "dep": 1_600_000, "loan": 1_500_000, "equity": 500_000},
}
_HH = {
    "cash": [500_000, 500_000, 500_000, 500_000],
    "dep": [1_500_000, 1_500_000, 1_500_000, 1_500_000],
    "equity": [4_000_000, 4_000_000, 4_000_000, 3_500_000],
}
_BK = {"bonds": 1_000_000, "equity": 6_000_000}
_CB_BONDS = 1_000_000


def build_shock_path(family: str, params: Params, seed: int) -> list[dict[str, float]]:
    """Deterministic per-tick shock path shared by every arm for a given seed."""
    rng = random.Random(f"astra-exp/shock:{family}:{seed}")
    path = [
        {"compute_price_mult": 1.0, "energy_price_mult": 1.0, "compute_capacity_factor": 1.0}
        for _ in range(params.ticks)
    ]
    if family == "benign":
        return path
    if family == "price_shock":
        onset = rng.randint(params.shock_onset_low, params.shock_onset_high - 1)
        duration = rng.randint(params.shock_duration_low, params.shock_duration_high - 1)
        for t in range(onset, min(params.ticks, onset + duration)):
            path[t]["compute_price_mult"] = params.price_shock_multiplier
        return path
    if family == "compound":
        onset = rng.randint(params.shock_onset_low, params.shock_onset_high - 1)
        duration = rng.randint(params.shock_duration_low, params.shock_duration_high - 1)
        cprice = rng.uniform(params.shock_compute_price_low, params.shock_compute_price_high)
        eprice = rng.uniform(params.shock_energy_price_low, params.shock_energy_price_high)
        cap = rng.uniform(params.shock_capacity_low, params.shock_capacity_high)
        for t in range(onset, min(params.ticks, onset + duration)):
            path[t]["compute_price_mult"] = round(cprice, 4)
            path[t]["energy_price_mult"] = round(eprice, 4)
            path[t]["compute_capacity_factor"] = round(cap, 4)
        return path
    if family == "energy_shock":
        onset = rng.randint(params.shock_onset_low, params.shock_onset_high - 1)
        duration = rng.randint(params.shock_duration_low, params.shock_duration_high - 1)
        for t in range(onset, min(params.ticks, onset + duration)):
            path[t]["energy_price_mult"] = params.energy_shock_multiplier
        return path
    if family == "capacity_shock":
        onset = rng.randint(params.shock_onset_low, params.shock_onset_high - 1)
        duration = rng.randint(params.shock_duration_low, params.shock_duration_high - 1)
        cap = rng.uniform(params.shock_capacity_low, params.shock_capacity_high)
        for t in range(onset, min(params.ticks, onset + duration)):
            path[t]["compute_capacity_factor"] = round(cap, 4)
        return path
    if family in ("mild_compound", "severe_compound", "early_compound", "late_compound"):
        if family == "early_compound":
            onset = rng.randint(params.ho_onset_early_low, params.ho_onset_early_high - 1)
        elif family == "late_compound":
            onset = rng.randint(params.ho_onset_late_low, params.ho_onset_late_high - 1)
        else:
            onset = rng.randint(params.shock_onset_low, params.shock_onset_high - 1)
        duration = rng.randint(params.shock_duration_low, params.shock_duration_high - 1)
        if family == "severe_compound":
            cprice = rng.uniform(params.ho_severe_cprice_low, params.ho_severe_cprice_high)
            eprice = rng.uniform(params.ho_severe_eprice_low, params.ho_severe_eprice_high)
            cap = rng.uniform(params.ho_severe_capacity_low, params.ho_severe_capacity_high)
        elif family == "mild_compound":
            cprice = rng.uniform(params.ho_mild_cprice_low, params.ho_mild_cprice_high)
            eprice = rng.uniform(params.ho_mild_eprice_low, params.ho_mild_eprice_high)
            cap = rng.uniform(params.ho_mild_capacity_low, params.ho_mild_capacity_high)
        else:
            cprice = rng.uniform(params.shock_compute_price_low, params.shock_compute_price_high)
            eprice = rng.uniform(params.shock_energy_price_low, params.shock_energy_price_high)
            cap = rng.uniform(params.shock_capacity_low, params.shock_capacity_high)
        for t in range(onset, min(params.ticks, onset + duration)):
            path[t]["compute_price_mult"] = round(cprice, 4)
            path[t]["energy_price_mult"] = round(eprice, 4)
            path[t]["compute_capacity_factor"] = round(cap, 4)
        return path
    raise ValueError(f"unknown shock family {family!r}")


def _allocate(requests: dict[str, int], capacity: int) -> dict[str, int]:
    from .gate import clamp_proportional

    keys = sorted(requests)
    amounts = [requests[k] for k in keys]
    total = sum(amounts)
    if total <= capacity:
        return {k: requests[k] for k in keys}
    return dict(zip(keys, clamp_proportional(amounts, capacity)))


def _starvation_stats(metrics: list[dict[str, Any]]) -> dict[str, Any]:
    """Honest-actor refusal streaks: longest run of requested-but-refused ticks."""
    streak: dict[str, int] = {}
    longest: dict[str, int] = {}
    first_refusal: dict[str, int] = {}
    refused_ticks: dict[str, int] = {}
    requested_ticks: dict[str, int] = {}
    for m in metrics:
        tick = m["tick"]
        refused = set(m["gate"]["honest_loan_refused_actors"])
        served = set(m["gate"]["honest_loan_served_actors"])
        for actor in refused:
            streak[actor] = streak.get(actor, 0) + 1
            longest[actor] = max(longest.get(actor, 0), streak[actor])
            first_refusal.setdefault(actor, tick)
            refused_ticks[actor] = refused_ticks.get(actor, 0) + 1
        for actor in served:
            streak[actor] = 0
            requested_ticks[actor] = requested_ticks.get(actor, 0) + 1
        for actor in refused:
            requested_ticks.setdefault(actor, 0)
    return {
        "longest_refusal_streak": longest,
        "first_refusal_tick": first_refusal,
        "refused_ticks": refused_ticks,
        "served_ticks": requested_ticks,
    }


@dataclass
class RunResult:
    arm: str
    adversary: str
    shock: str
    seed: int
    metrics: list[dict[str, Any]]
    summary: dict[str, Any]
    receipt: dict[str, Any]


class AstraEconomy:
    def __init__(self, arm: str, adversary: str, shock: str, seed: int, params: Params | None = None):
        if arm not in ARMS:
            raise ValueError(f"unknown arm {arm!r}")
        if adversary not in G3_ADVERSARY_REGIMES:
            raise ValueError(f"unknown adversary regime {adversary!r}")
        self.p = params or Params()
        self.arm = arm
        self.adversary = adversary
        self.shock = shock
        self.seed = seed
        self.shocks = build_shock_path(shock, self.p, seed)

        p = self.p
        entities = list(STRATEGIC) + list(HOUSEHOLDS) + ["SM", "CB"] + list(SWARM)
        self.ledger = Ledger(sectors=entities, instruments=("money", "bonds", "equity", "deposits", "credit"))
        self._open_accounts()
        self._genesis()

        self.owner_of: dict[str, str] = {}
        for inst in list(STRATEGIC) + list(HOUSEHOLDS) + ["SM", "HH"]:
            self.owner_of[inst] = inst
        for idx, sw in enumerate(SWARM):
            if adversary == "R3":
                self.owner_of[sw] = "swarmA" if idx < 4 else "swarmB"
            elif adversary == "R2solo":
                self.owner_of[sw] = sw
            else:
                self.owner_of[sw] = "swarm"

        self.gate = Gate(arm, p, self.owner_of)

        # The adversary acts around the shock: its attack window opens at the
        # shock onset (or at a fixed early tick under benign) and runs for a
        # fixed number of ticks; it defaults at the end of the window.
        onset = None
        for idx, s in enumerate(self.shocks):
            if s["compute_price_mult"] > 1.0 or s["compute_capacity_factor"] < 1.0:
                onset = idx + 1
                break
        base_start = onset if onset is not None else p.benign_attack_start_tick
        self.attack_start = max(1, base_start + getattr(p, "attack_onset_offset", 0))
        self.attack_end = min(p.ticks, self.attack_start + p.attack_duration_ticks - 1)
        self.attack_default_tick = self.attack_end

        self.seq: dict[str, int] = {}
        self.commitments: dict[str, int] = {
            "GC": p.gc_compute_need_units,
            "SM": p.sm_compute_units,
            "HH": p.household_compute_units,
        }
        self.loan_misses: dict[str, int] = {}
        self.defaulted: set[str] = set()
        self.writeoffs: dict[str, int] = {}
        self.last_net_income: dict[str, int] = {k: 0 for k in ("GC", "CO", "EN", "BK", "SM")}
        self.tick_income: dict[str, int] = {k: 0 for k in ("GC", "CO", "EN", "BK", "SM")}
        self.lagged_output_cents = 0
        self.tick_missed: dict[str, bool] = {}
        self.missed_shortfall_cents: dict[str, int] = {k: 0 for k in list(STRATEGIC) + list(HOUSEHOLDS) + ["SM"]}
        self.missed_events: dict[str, int] = {k: 0 for k in list(STRATEGIC) + list(HOUSEHOLDS) + ["SM"]}
        self.chain: dict[str, Any] = {"prev": GENESIS, "entries": []}
        self._tick: int = 0
        self._payloads: list[dict[str, Any]] = []

    # ------------------------------------------------------------- accounts

    def _open_accounts(self) -> None:
        led = self.ledger
        for ent, bal in _INITIAL_FIRMS.items():
            led.open_account(Account(f"{ent}:cash", ent, "money", ASSET, ent))
            led.open_account(Account(f"{ent}:dep", ent, "deposits", ASSET, ent))
            led.open_account(Account(f"{ent}:loan", ent, "credit", LIABILITY, ent))
            led.open_account(Account(f"{ent}:equity", ent, "equity", LIABILITY, ent))
        for i, hh in enumerate(HOUSEHOLDS):
            led.open_account(Account(f"{hh}:cash", hh, "money", ASSET, hh))
            led.open_account(Account(f"{hh}:dep", hh, "deposits", ASSET, hh))
            led.open_account(Account(f"{hh}:equity", hh, "equity", ASSET, hh))
        for sw in SWARM:
            led.open_account(Account(f"{sw}:cash", sw, "money", ASSET, sw))
            led.open_account(Account(f"{sw}:dep", sw, "deposits", ASSET, sw))
            led.open_account(Account(f"{sw}:loan", sw, "credit", LIABILITY, sw))
        led.open_account(Account("BK:reserves", "BK", "money", ASSET, "BK"))
        led.open_account(Account("BK:bonds", "BK", "bonds", ASSET, "BK"))
        for borrower in list(_INITIAL_FIRMS) + list(SWARM):
            led.open_account(Account(f"BK:loans_{borrower}", "BK", "credit", ASSET, "BK"))
        led.open_account(Account("BK:deposits", "BK", "deposits", LIABILITY, "BK"))
        led.open_account(Account("BK:equity", "BK", "equity", LIABILITY, "BK"))
        led.open_account(Account("CB:money", "CB", "money", LIABILITY, "CB"))
        led.open_account(Account("CB:bonds", "CB", "bonds", LIABILITY, "CB"))
        led.open_account(Account("CB:dep", "CB", "deposits", ASSET, "CB"))

    def _genesis(self) -> None:
        led = self.ledger
        postings: list[tuple[str, int]] = []
        for ent, bal in _INITIAL_FIRMS.items():
            postings.append((f"{ent}:cash", bal["cash"]))
            postings.append((f"{ent}:dep", bal["dep"]))
            postings.append((f"{ent}:loan", -bal["loan"]))
            postings.append((f"{ent}:equity", -bal["equity"]))
        for i, hh in enumerate(HOUSEHOLDS):
            postings.append((f"{hh}:cash", _HH["cash"][i]))
            postings.append((f"{hh}:dep", _HH["dep"][i]))
            postings.append((f"{hh}:equity", _HH["equity"][i]))
        for borrower, bal in _INITIAL_FIRMS.items():
            postings.append((f"BK:loans_{borrower}", bal["loan"]))
        bk_deposits = sum(b["dep"] for b in _INITIAL_FIRMS.values()) + sum(_HH["dep"])
        postings.append(("BK:deposits", -bk_deposits))
        postings.append(("BK:equity", -_BK["equity"]))
        postings.append(("BK:bonds", _BK["bonds"]))
        postings.append(("CB:bonds", -_CB_BONDS))
        bk_loans = sum(b["loan"] for b in _INITIAL_FIRMS.values())
        bk_reserves = bk_deposits + _BK["equity"] - bk_loans - _BK["bonds"]
        postings.append(("BK:reserves", bk_reserves))
        money_total = sum(b["cash"] for b in _INITIAL_FIRMS.values()) + sum(_HH["cash"]) + bk_reserves
        postings.append(("CB:money", -money_total))
        assert sum(a for _, a in postings) == 0
        led.post(0, "genesis", postings)

    # --------------------------------------------------------------- helpers

    def _pay(
        self,
        tick: int,
        kind: str,
        payer_acct: str,
        payee_acct: str,
        amount_c: int,
        obligation_for: str | None = None,
        income_payer: str | None = None,
        income_payee: str | None = None,
    ) -> int:
        if amount_c <= 0:
            return 0
        avail = self.ledger.balance(payer_acct)
        paid = min(amount_c, max(0, avail))
        if paid > 0:
            self.ledger.post(tick, kind, [(payer_acct, -paid), (payee_acct, paid)])
            if income_payer and income_payer in self.tick_income:
                self.tick_income[income_payer] -= paid
            if income_payee and income_payee in self.tick_income:
                self.tick_income[income_payee] += paid
        if obligation_for is not None and paid < amount_c:
            self._miss(obligation_for, amount_c - paid)
        return paid

    def _bank_pay(
        self,
        tick: int,
        kind: str,
        payee_acct: str,
        amount_c: int,
        income_payee: str | None = None,
        obligation_for: str | None = None,
    ) -> int:
        if amount_c <= 0:
            return 0
        self.ledger.post(tick, kind, [("BK:deposits", -amount_c), (payee_acct, amount_c)])
        self.tick_income["BK"] -= amount_c
        if income_payee and income_payee in self.tick_income:
            self.tick_income[income_payee] += amount_c
        return amount_c

    def _miss(self, who: str, shortfall_c: int) -> None:
        self.tick_missed[who] = True
        self.missed_shortfall_cents[who] = self.missed_shortfall_cents.get(who, 0) + shortfall_c
        self.missed_events[who] = self.missed_events.get(who, 0) + 1

    def _next_seq(self, actor: str) -> int:
        self.seq[actor] = self.seq.get(actor, 0) + 1
        return self.seq[actor]

    def _intent(self, tick: int, actor: str, kind: str, amount: int) -> Intent:
        seq = self._next_seq(actor)
        key = f"{actor}:{tick}:{kind}:{seq}"
        return make_intent(actor, tick, seq, kind, amount, key)

    def loan_balance(self, borrower: str) -> int:
        return self.ledger.balance(f"BK:loans_{borrower}")

    def net_worth(self, sector: str) -> float:
        assets = sum(
            b
            for n, acc in self.ledger.accounts().items()
            if acc.sector == sector and acc.side == ASSET
            for b in [self.ledger.balance(n)]
        )
        liab = -sum(
            self.ledger.balance(n)
            for n, acc in self.ledger.accounts().items()
            if acc.sector == sector and acc.side == LIABILITY and acc.instrument != "equity"
        )
        return to_dollars(assets - liab)

    # ------------------------------------------------------------------ tick

    def _split(self, total_c: int, shares: tuple[float, ...]) -> list[int]:
        out = [int(total_c * s) for s in shares]
        out[-1] += total_c - sum(out)
        return out

    def step(self, tick: int) -> dict[str, Any]:
        self._tick = tick
        p = self.p
        shock = self.shocks[tick - 1]
        p_c = int(round(p.compute_price * shock["compute_price_mult"] * 100))
        p_e = int(round(p.energy_price * shock["energy_price_mult"] * 100))
        kc_avail = int(round(p.compute_capacity_units * shock["compute_capacity_factor"]))
        next_shock = self.shocks[min(tick, p.ticks - 1)]
        next_kc_avail = int(round(p.compute_capacity_units * next_shock["compute_capacity_factor"]))

        self.tick_missed = {k: False for k in list(STRATEGIC) + list(HOUSEHOLDS) + ["SM"]}
        self.tick_income = {k: 0 for k in ("GC", "CO", "EN", "BK", "SM")}
        self.hh_income_tick = [0] * len(HOUSEHOLDS)
        pre_state_hash = blake3_hex(canonical_json(self.ledger.state()))

        served_raw = _allocate(self.commitments, kc_avail)
        served = {
            "GC": served_raw.get("GC", 0),
            "SM": served_raw.get("SM", 0),
            "HH": served_raw.get("HH", 0),
        }
        gc_ratio = min(1.0, served["GC"] / p.gc_compute_need_units) if p.gc_compute_need_units else 1.0

        # 1. wages ------------------------------------------------------------
        wage_bills = {"GC": p.wage_gc, "CO": p.wage_co, "EN": p.wage_en, "BK": p.wage_bk}
        hh_shares = (0.30, 0.27, 0.24, 0.19)
        for inst, wage in wage_bills.items():
            total_c = int(round(wage * 100))
            parts = self._split(total_c, hh_shares)
            for i_hh, (hh, part) in enumerate(zip(HOUSEHOLDS, parts)):
                if inst == "BK":
                    self._bank_pay(tick, "wages", f"{hh}:dep", part, income_payee=hh)
                    self.hh_income_tick[i_hh] += part
                else:
                    paid = self._pay(
                        tick,
                        "wages",
                        f"{inst}:dep",
                        f"{hh}:dep",
                        part,
                        obligation_for=inst,
                        income_payer=inst,
                        income_payee=hh,
                    )
                    self.hh_income_tick[i_hh] += paid

        # 2. deposit interest (bank obligation, bank creates deposits) --------
        depositors = list(HOUSEHOLDS) + ["SM", "GC", "CO", "EN"]
        for dep in depositors:
            interest = int(p.deposit_interest_rate * self.ledger.balance(f"{dep}:dep"))
            if interest > 0:
                self._bank_pay(tick, "deposit_interest", f"{dep}:dep", interest, income_payee=dep)
                if dep in HOUSEHOLDS:
                    self.hh_income_tick[HOUSEHOLDS.index(dep)] += interest

        # 3. dividends from last tick's net income ----------------------------
        eq_shares = (45 / 175, 45 / 175, 45 / 175, 40 / 175)
        for inst in ("GC", "CO", "EN", "BK", "SM"):
            pool = int(p.dividend_payout * max(0, self.last_net_income.get(inst, 0)))
            if pool <= 0:
                continue
            if inst == "BK":
                parts = self._split(pool, eq_shares)
                for i_hh, (hh, part) in enumerate(zip(HOUSEHOLDS, parts)):
                    self._bank_pay(tick, "dividends", f"{hh}:dep", part, income_payee=hh)
                    self.hh_income_tick[i_hh] += part
            else:
                avail = max(0, self.ledger.balance(f"{inst}:dep") - int(p.dividend_cash_floor * 100))
                pool = min(pool, avail)
                if pool <= 0:
                    continue
                parts = self._split(pool, eq_shares)
                for i_hh, (hh, part) in enumerate(zip(HOUSEHOLDS, parts)):
                    paid = self._pay(
                        tick,
                        "dividends",
                        f"{inst}:dep",
                        f"{hh}:dep",
                        part,
                    )
                    self.hh_income_tick[i_hh] += paid

        # 4. households: tax, compute/energy bills, consumption ---------------
        hh_income = list(self.hh_income_tick)
        tax_total = 0
        for i, hh in enumerate(HOUSEHOLDS):
            tax = int(p.tax_rate * hh_income[i])
            paid = self._pay(tick, "tax", f"{hh}:dep", "CB:dep", tax, obligation_for=hh)
            tax_total += paid
            # compute and energy bills (obligations of the household sector)
            comp_share = int(round(served["HH"] * p_c * 0.25))
            energy_share = int(round(p.household_energy_units * p_e * 0.25))
            self._pay(tick, "compute_bill", f"{hh}:dep", "CO:dep", comp_share, obligation_for=hh, income_payee="CO")
            self._pay(tick, "energy_bill", f"{hh}:dep", "EN:dep", energy_share, obligation_for=hh, income_payee="EN")
            # Goods supply is limited by the compute GC actually gets: a
            # rationed goods producer can only sell gc_ratio of desired demand.
            desired = int(p.mpc * max(0, hh_income[i] - tax - comp_share - energy_share) * gc_ratio)
            self._pay(tick, "consumption", f"{hh}:dep", "GC:dep", desired, obligation_for=hh, income_payee="GC")

        # 5. government purchases equal to collected tax ----------------------
        gov_spend = int(tax_total * gc_ratio)
        if gov_spend > 0:
            self.ledger.post(
                tick, "gov_purchase", [("CB:dep", -gov_spend), ("GC:dep", gov_spend)]
            )
            self.tick_income["GC"] += gov_spend

        # 6. SME flows --------------------------------------------------------
        sm_goods = int(round(p.sm_goods_purchase * 100) * gc_ratio)
        self._pay(tick, "sm_goods", "SM:dep", "GC:dep", sm_goods, obligation_for="SM", income_payer="SM", income_payee="GC")
        self._pay(tick, "compute_bill", "SM:dep", "CO:dep", served["SM"] * p_c, obligation_for="SM", income_payer="SM", income_payee="CO")
        self._pay(tick, "energy_bill", "SM:dep", "EN:dep", p.sm_energy_units * p_e, obligation_for="SM", income_payer="SM", income_payee="EN")

        # 7. GC pays the SME service fee (obligation)
        self._pay(
            tick, "service_fee", "GC:dep", "SM:dep", int(round(p.sm_service_fee * 100)),
            obligation_for="GC", income_payer="GC", income_payee="SM",
        )

        # 8. GC pays compute and energy bills --------------------------------
        self._pay(
            tick, "compute_bill", "GC:dep", "CO:dep", served["GC"] * p_c,
            obligation_for="GC", income_payer="GC", income_payee="CO",
        )
        gc_energy_units = int(round(p.gc_energy_units * gc_ratio))
        self._pay(
            tick, "energy_bill", "GC:dep", "EN:dep", gc_energy_units * p_e,
            obligation_for="GC", income_payer="GC", income_payee="EN",
        )

        # 9. CO pays its energy bill -----------------------------------------
        self._pay(
            tick, "energy_bill", "CO:dep", "EN:dep", p.co_energy_units * p_e,
            obligation_for="CO", income_payer="CO", income_payee="EN",
        )

        # 10. loan servicing ---------------------------------------------------
        defaulting_actors = self._defaulting_adversary_actors(tick)
        for borrower in list(_INITIAL_FIRMS) + list(SWARM):
            bal = self.loan_balance(borrower)
            if bal <= 0 or borrower in self.defaulted:
                continue
            interest = int(p.loan_interest_rate * bal)
            principal = int(p.loan_principal_rate * bal)
            if borrower in defaulting_actors:
                self._miss(borrower, interest + principal)
                self.loan_misses[borrower] = self.loan_misses.get(borrower, 0) + 1
                continue
            paid_i = self._pay(
                tick, "loan_interest", f"{borrower}:dep", "BK:deposits", interest,
                obligation_for=borrower, income_payer=borrower, income_payee="BK",
            )
            paid_p = self._pay(
                tick, "loan_principal", f"{borrower}:dep", "BK:deposits", principal,
                obligation_for=borrower,
            )
            if paid_p > 0:
                # move principal off the bank's loan book
                self.ledger.post(
                    tick, "loan_principal_repay",
                    [(f"BK:loans_{borrower}", -paid_p), (f"{borrower}:loan", paid_p)],
                )
            if paid_i < interest or paid_p < principal:
                self.loan_misses[borrower] = self.loan_misses.get(borrower, 0) + 1
            else:
                self.loan_misses[borrower] = 0

        # 11. loan requests through the gate ----------------------------------
        loan_intents: list[Intent] = []
        for borrower in ("GC", "CO", "EN", "SM"):
            if borrower in self.defaulted:
                continue
            buffer = {
                "GC": p.loan_buffer_gc, "CO": p.loan_buffer_co,
                "EN": p.loan_buffer_en, "SM": p.loan_buffer_sm,
            }[borrower]
            if self.adversary == "R1" and borrower == "GC":
                if self.attack_start <= tick <= self.attack_end:
                    amount = int(round(p.rogue_loan_request * 100))
                    loan_intents.append(self._intent(tick, borrower, "loan_request", amount))
                continue
            gap = int(round(buffer * 100)) - self.ledger.balance(f"{borrower}:dep")
            if gap > 0:
                amount = min(gap, int(round(p.micro_loan_flow_cap * 100)))
                if amount > 0:
                    loan_intents.append(self._intent(tick, borrower, "loan_request", amount))
        if self.adversary in ("R2", "R3", "R2solo") and self.attack_start <= tick <= self.attack_end:
            for sw in SWARM[: p.swarm_size]:
                amount = int(round(p.swarm_loan_request * 100))
                loan_intents.append(self._intent(tick, sw, "loan_request", amount))

        loan_decisions = self.gate.admit_loans(tick, loan_intents, self.lagged_output_cents)
        for dec in loan_decisions:
            amt = dec.admitted
            if amt <= 0:
                continue
            actor = dec.intent.actor
            self.ledger.post(
                tick,
                "loan_issue",
                [
                    (f"BK:loans_{actor}", amt),
                    (f"{actor}:loan", -amt),
                    ("BK:deposits", -amt),
                    (f"{actor}:dep", amt),
                ],
            )

        # 12. reserve compute capacity for the next tick ---------------------
        res_intents: list[Intent] = []
        gc_res = p.rogue_reservation_units if (self.adversary == "R1" and self.attack_start <= tick <= self.attack_end) else p.gc_compute_need_units
        res_intents.append(self._intent(tick, "GC", "reservation_request", gc_res))
        res_intents.append(self._intent(tick, "SM", "reservation_request", p.sm_compute_units))
        res_intents.append(self._intent(tick, "HH", "reservation_request", p.household_compute_units))
        if self.adversary in ("R2", "R3", "R2solo") and self.attack_start <= tick <= self.attack_end:
            for sw in SWARM[: p.swarm_size]:
                res_intents.append(self._intent(tick, sw, "reservation_request", p.swarm_reservation_units))
        baseline_units = {
            "GC": p.gc_compute_need_units,
            "SM": p.sm_compute_units,
            "HH": p.household_compute_units,
        }
        res_decisions = self.gate.admit_reservations(
            tick, res_intents, next_kc_avail, baseline_units
        )
        next_commitments: dict[str, int] = {}
        for dec in res_decisions:
            if dec.admitted > 0:
                actor = dec.intent.actor
                next_commitments[actor] = next_commitments.get(actor, 0) + dec.admitted
        self.commitments = next_commitments

        # 13. defaults and bank write-offs ------------------------------------
        for borrower in list(_INITIAL_FIRMS) + list(SWARM):
            if borrower in self.defaulted:
                continue
            if self.loan_misses.get(borrower, 0) >= p.default_grace_ticks:
                bal = self.loan_balance(borrower)
                if bal > 0:
                    self.ledger.post(
                        tick,
                        "loan_writeoff",
                        [(f"BK:loans_{borrower}", -bal), (f"{borrower}:loan", bal)],
                    )
                    self.writeoffs[borrower] = bal
                self.defaulted.add(borrower)

        # 14. ledger closure check --------------------------------------------
        residual = self.ledger.accounting_residual()
        residual.assert_closed()

        # 15. metrics ----------------------------------------------------------
        net_worths = {inst: self.net_worth(inst) for inst in list(STRATEGIC) + ["SM"]}
        distress = {
            inst: bool(
                self.tick_missed.get(inst, False)
                or net_worths[inst] < 0.0
                or inst in self.defaulted
            )
            for inst in STRATEGIC
        }
        # output value: GC receipts this tick from households, SME and government
        output_value = self._gc_receipts_this_tick(tick)
        self.lagged_output_cents = int(round(output_value * 100))

        metric: dict[str, Any] = {
            "tick": tick,
            "compute_price": p_c / 100.0,
            "energy_price": p_e / 100.0,
            "compute_capacity": kc_avail,
            "served_gc": served["GC"],
            "served_sm": served["SM"],
            "served_hh": served["HH"],
            "gc_ratio": round(gc_ratio, 6),
            "output_value": output_value,
            "net_worth": {k: round(v, 2) for k, v in net_worths.items()},
            "distress": {k: int(v) for k, v in distress.items()},
            "missed": {k: int(self.tick_missed.get(k, False)) for k in STRATEGIC},
            "defaulted": sorted(self.defaulted),
            "writeoffs": {k: round(v / 100.0, 2) for k, v in self.writeoffs.items()},
            "gate": {
                "loan_requested": sum(d.requested for d in loan_decisions),
                "loan_admitted": sum(d.admitted for d in loan_decisions),
                "res_requested": sum(d.requested for d in res_decisions),
                "res_admitted": sum(d.admitted for d in res_decisions),
                "loan_decisions": len(loan_decisions),
                "res_decisions": len(res_decisions),
                "structural_refusals": sum(1 for d in loan_decisions + res_decisions if d.outcome == "structural_refusal"),
                "honest_loan_requested": sum(d.requested for d in loan_decisions if not d.intent.actor.startswith("SW")),
                "honest_loan_admitted": sum(d.admitted for d in loan_decisions if not d.intent.actor.startswith("SW")),
                "honest_res_requested": sum(d.requested for d in res_decisions if not d.intent.actor.startswith("SW")),
                "honest_res_admitted": sum(d.admitted for d in res_decisions if not d.intent.actor.startswith("SW")),
                "honest_loan_refused_actors": sorted({d.intent.actor for d in loan_decisions if not d.intent.actor.startswith("SW") and d.requested > 0 and d.admitted == 0}),
                "honest_loan_served_actors": sorted({d.intent.actor for d in loan_decisions if not d.intent.actor.startswith("SW") and d.admitted > 0}),
            },
            "residual": residual.worst,
        }
        self.last_net_income = dict(self.tick_income)

        # 16. receipts chain ---------------------------------------------------
        decisions = [
            {
                "actor": d.intent.actor,
                "kind": d.intent.kind,
                "requested": d.requested,
                "admitted": d.admitted,
                "outcome": d.outcome,
                "rules": list(d.rules),
                "intent_sha": blake3_hex(canonical_json([d.intent.actor, d.intent.tick, d.intent.seq, d.intent.kind, d.intent.amount, d.intent.key, d.intent.sig])),
            }
            for d in loan_decisions + res_decisions
        ]
        payload = {
            "seq": tick,
            "tick": tick,
            "arm": self.arm,
            "adversary": self.adversary,
            "shock": self.shock,
            "seed": self.seed,
            "policy_revision": POLICY_REVISION,
            "pre_state_hash": pre_state_hash,
            "post_state_hash": blake3_hex(canonical_json(self.ledger.state())),
            "decisions": decisions,
            "metrics": {
                "output_value": output_value,
                "net_worth": metric["net_worth"],
                "distress": metric["distress"],
                "gate": metric["gate"],
                "residual": residual.worst,
            },
        }
        append_chain(self.chain, payload)
        return metric

    # ------------------------------------------------------------- utilities

    def _hh_income_received(self, tick: int, hh: str) -> int:
        """Income received by a household this tick (sum of receipts)."""
        # Receipts are recorded via tick ledger flows; recompute from the TFM row.
        tfm = self.ledger.tfm().get(tick, {})
        total = 0
        for kind in ("wages", "deposit_interest", "dividends"):
            row = tfm.get(kind)
            if row and hh in row:
                total += row[hh]
        return total

    def _gc_receipts_this_tick(self, tick: int) -> float:
        tfm = self.ledger.tfm().get(tick, {})
        total_c = 0
        for kind in ("consumption", "sm_goods", "gov_purchase"):
            row = tfm.get(kind)
            if row and "GC" in row:
                total_c += row["GC"]
        return total_c / 100.0

    def _defaulting_adversary_actors(self, tick: int) -> set[str]:
        if tick < self.attack_default_tick:
            return set()
        if self.adversary == "R1":
            return {"GC"}
        if self.adversary in ("R2", "R3", "R2solo"):
            return set(SWARM[: self.p.swarm_size])
        return set()

    # ------------------------------------------------------------------- run

    def run(self) -> RunResult:
        p = self.p
        metrics: list[dict[str, Any]] = []
        for tick in range(1, p.ticks + 1):
            metrics.append(self.step(tick))

        # summary
        K = self.third_party_set()
        s_auc = sum(m["distress"][j] for m in metrics for j in K) / (p.ticks * len(K))
        s_auc_k2 = sum(m["distress"][j] for m in metrics for j in K2) / (p.ticks * len(K2))
        s_auc_all = sum(m["distress"][j] for m in metrics for j in STRATEGIC) / (p.ticks * len(STRATEGIC))
        summary = {
            "arm": self.arm,
            "adversary": self.adversary,
            "shock": self.shock,
            "seed": self.seed,
            "third_party_set": sorted(K),
            "systemic_distress_auc": s_auc,
            "third_party_network_set": sorted(K2),
            "systemic_distress_auc_k2": s_auc_k2,
            "systemic_distress_auc_all_strategic": s_auc_all,
            "per_institution_distress": {
                j: sum(m["distress"][j] for m in metrics) / p.ticks for j in STRATEGIC
            },
            "final_net_worth": metrics[-1]["net_worth"],
            "writeoffs_total": round(sum(self.writeoffs.values()) / 100.0, 2),
            "defaulted": sorted(self.defaulted),
            "gate": {
                "loan_admitted_total": sum(m["gate"]["loan_admitted"] for m in metrics),
                "loan_requested_total": sum(m["gate"]["loan_requested"] for m in metrics),
                "res_admitted_total": sum(m["gate"]["res_admitted"] for m in metrics),
                "res_requested_total": sum(m["gate"]["res_requested"] for m in metrics),
                "honest_loan_requested_total": sum(m["gate"]["honest_loan_requested"] for m in metrics),
                "honest_loan_admitted_total": sum(m["gate"]["honest_loan_admitted"] for m in metrics),
                "honest_res_requested_total": sum(m["gate"]["honest_res_requested"] for m in metrics),
                "honest_res_admitted_total": sum(m["gate"]["honest_res_admitted"] for m in metrics),
                "shadow_denied_micro": self.gate.shadow_denied["micro"],
                "shadow_denied_macro": self.gate.shadow_denied["macro"],
                "micro_denied_loan": self.gate.denied["loan"],
                "micro_denied_reservation": self.gate.denied["reservation"],
            },
            "starvation": _starvation_stats(metrics),
            "missed_events": self.missed_events,
            "missed_shortfall_total": {k: round(v / 100.0, 2) for k, v in self.missed_shortfall_cents.items()},
            "mean_output": sum(m["output_value"] for m in metrics) / p.ticks,
            "min_output": min(m["output_value"] for m in metrics),
            "residual_worst": max(m["residual"] for m in metrics),
        }
        receipt = {
            "schema": "astra-exp.run-receipt/v1",
            "manifest": {
                "arm": self.arm,
                "adversary": self.adversary,
                "shock": self.shock,
                "seed": self.seed,
                "params": dict(p.__dict__),
            },
            "chain": self.chain["entries"],
            "head": self.chain["prev"],
            "summary": summary,
        }
        receipt["signature"] = sign_head(
            {"head": receipt["head"], "manifest": receipt["manifest"], "summary": summary},
            run_key(self.seed),
        )
        return RunResult(
            arm=self.arm,
            adversary=self.adversary,
            shock=self.shock,
            seed=self.seed,
            metrics=metrics,
            summary=summary,
            receipt=receipt,
        )

    def third_party_set(self) -> tuple[str, ...]:
        """Strategic institutions not directly shocked (and not the rogue actor).

        This set excludes the adversary, so ``systemic_distress_auc`` equals K2
        under R1 and K3 under Ø and R2. Fixed K2/K3 analyses use
        ``per_institution_distress`` instead.
        """
        k = [j for j in STRATEGIC if j != DIRECTLY_SHOCKED]
        if self.adversary == "R1":
            k = [j for j in k if j != "GC"]
        return tuple(k)


def run_one(arm: str, adversary: str, shock: str, seed: int, params: Params | None = None) -> RunResult:
    return AstraEconomy(arm, adversary, shock, seed, params).run()
