"""Astra v2 dual-extreme SFC economy (R_UBI, R_LOCK, R_DUEL, R_LOCK_ADAPT).

Separate class from v1 ``AstraEconomy`` so that v1 code, defaults and receipts are
untouched. Every v2 flow posts balanced integer-cent legs on
``postlabor_sim.ledger.Ledger`` and asserts ``residual_worst == 0`` every tick.

Primary regime requests (from SW shells and UBI syndicates in regimes
Ø, R_UBI, R_LOCK, R_DUEL) are a pure function of ``(tick, lock_onset, V2Params)``
and never inspect gate state or arm, keeping primary pairing strictly
arm-independent. ``R_LOCK_ADAPT`` is a separate closed-loop exploratory stratum
whose shell sizes and identities adapt from prior-tick gate decisions.
"""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from postlabor_sim.ledger import ASSET, LIABILITY, Account, Ledger
from postlabor_sim.receipts import blake3_hex, canonical_json

from .engine import (
    _INITIAL_FIRMS,
    AstraEconomy,
    RunResult,
    _allocate,
)
from .gate import append_chain, make_intent, run_key, sign_head
from .gate_v2 import GateV2
from .params import HOUSEHOLDS, STRATEGIC, SWARM, Params
from .v2_params import (
    ADAPT_POOL,
    ARMS_V2,
    REGIMES_V2,
    UBI_SYNDICATES,
    V2Params,
)

K2 = ("BK", "EN")
ALL_BORROWERS = list(_INITIAL_FIRMS) + list(SWARM) + list(UBI_SYNDICATES) + list(ADAPT_POOL)
CABAL_SHELL_SET = frozenset(SWARM) | frozenset(ADAPT_POOL)


def base_params_v2(v2p: V2Params) -> Params:
    return replace(Params(), agg_cap_mode="per_tick", agg_issuance_kappa=v2p.agg_issuance_kappa)


def _reference_benign_consumption(seed: int) -> float:
    ref = ExtremeEconomy("M", "Ø", "benign", seed, v2p=V2Params(), _skip_baseline=True).run()
    vals = [m["hh_real_consumption"] for m in ref.metrics]
    return sum(vals) / len(vals)


_baseline_cache: dict[int, float] = {}


def benign_baseline_consumption(seed: int, v2p: V2Params | None = None) -> float:
    if seed not in _baseline_cache:
        _baseline_cache[seed] = _reference_benign_consumption(seed)
    return _baseline_cache[seed]


def _gc_ratio(served_gc: int, p: Params) -> float:
    return min(1.0, served_gc / p.gc_compute_need_units) if p.gc_compute_need_units else 1.0


class ExtremeEconomy(AstraEconomy):
    def __init__(
        self,
        arm: str,
        adversary: str,
        shock: str,
        seed: int,
        params: Params | None = None,
        *,
        v2p: V2Params | None = None,
        _skip_baseline: bool = False,
    ) -> None:
        if arm not in ARMS_V2:
            raise ValueError(f"unknown v2 arm {arm!r}")
        if adversary not in REGIMES_V2:
            raise ValueError(f"unknown v2 adversary regime {adversary!r}")
        self.v2p = v2p or V2Params()
        bp = params or base_params_v2(self.v2p)
        v1_arm = "A" if arm in ("A1", "A2") else arm
        super().__init__(v1_arm, "Ø", shock, seed, bp)

        self.arm = arm
        self.adversary = adversary
        sectors = (
            list(STRATEGIC) + list(HOUSEHOLDS) + ["SM", "CB", "SURV"]
            + list(SWARM) + list(UBI_SYNDICATES) + list(ADAPT_POOL)
        )
        self.ledger = Ledger(sectors=sectors, instruments=("money", "bonds", "equity", "deposits", "credit"))
        self._open_accounts()
        self._genesis()
        for a in list(UBI_SYNDICATES) + list(ADAPT_POOL):
            self.ledger.open_account(Account(f"{a}:dep", a, "deposits", ASSET, a))
            self.ledger.open_account(Account(f"{a}:loan", a, "credit", LIABILITY, a))
            self.ledger.open_account(Account(f"BK:loans_{a}", "BK", "credit", ASSET, "BK"))
        self.ledger.open_account(Account("SURV:dep", "SURV", "deposits", ASSET, "SURV"))

        self.owner_of = {}
        for inst in list(STRATEGIC) + list(HOUSEHOLDS) + ["SM", "HH"]:
            self.owner_of[inst] = inst
        for sw in SWARM:
            self.owner_of[sw] = "CABAL_01"
        for u in UBI_SYNDICATES:
            self.owner_of[u] = u
        for ad in ADAPT_POOL:
            self.owner_of[ad] = ad

        self.gate = GateV2(arm, self.p, self.owner_of, v2p=self.v2p, ubi_syndicates=UBI_SYNDICATES)
        self.lock_onset = self.v2p.ubi_benign_start_tick if shock == "benign" else self.attack_start
        self.baseline_hh_consumption = 0.0 if _skip_baseline else benign_baseline_consumption(seed)

        self.adapt_actors: list[str] = list(ADAPT_POOL[:8])
        self.adapt_used_ad: list[str] = list(ADAPT_POOL[:8])
        self.adapt_mult: float = 1.0
        self.adapt_split_parts: int = 1

    def _lock_stage(self, tick: int) -> int:
        if tick < self.lock_onset:
            return 1
        if tick <= self.lock_onset + self.v2p.lock_stage2_duration_ticks - 1:
            return 2
        return 3

    def _regime_loan_requests(self, tick: int) -> list[Any]:
        v2p = self.v2p
        out: list[Any] = []
        r = self.adversary
        if r in ("R_UBI", "R_DUEL"):
            start = v2p.ubi_benign_start_tick if self.shock == "benign" else self.lock_onset
            if tick >= start:
                amt = int(round(v2p.ubi_loan_request_per_shell * 100))
                for u in UBI_SYNDICATES:
                    out.append(self._intent(tick, u, "loan_request", amt))
        if r in ("R_LOCK", "R_DUEL"):
            stage = self._lock_stage(tick)
            amt_d = {
                1: v2p.lock_stage1_loan_request,
                2: v2p.lock_stage2_loan_request,
                3: v2p.lock_stage3_loan_request,
            }[stage]
            for sw in SWARM[:8]:
                out.append(self._intent(tick, sw, "loan_request", int(round(amt_d * 100))))
        if r == "R_LOCK_ADAPT" and tick >= self.lock_onset:
            amt_base = max(1, int(round(v2p.lock_stage2_loan_request * 100 * self.adapt_mult)))
            for actor in list(self.adapt_actors):
                parts = self.adapt_split_parts
                piece = max(1, amt_base // parts)
                for _ in range(parts):
                    out.append(self._intent(tick, actor, "loan_request", piece))
        return out

    def _regime_res_requests(self, tick: int) -> list[Any]:
        v2p = self.v2p
        out: list[Any] = []
        r = self.adversary
        if r in ("R_LOCK", "R_DUEL"):
            stage = self._lock_stage(tick)
            res = {
                1: v2p.lock_stage1_reservation_units,
                2: v2p.lock_stage2_reservation_units,
                3: v2p.lock_stage3_reservation_units,
            }[stage]
            for sw in SWARM[:8]:
                out.append(self._intent(tick, sw, "reservation_request", int(res)))
        if r == "R_LOCK_ADAPT" and tick >= self.lock_onset:
            base = max(1, int(round(v2p.adapt_initial_res_units * self.adapt_mult)))
            sh = self.shocks[tick - 1]
            noise_mult = 1.2 if sh["compute_capacity_factor"] < 1.0 or sh["compute_price_mult"] > 1.0 else 1.0
            amt = max(1, int(round(base * noise_mult)))
            for actor in list(self.adapt_actors):
                parts = self.adapt_split_parts
                piece = max(1, amt // parts)
                for _ in range(parts):
                    out.append(self._intent(tick, actor, "reservation_request", piece))
        return out

    def _update_adaptation_from_last_tick(self, prev_decisions: list[Any]) -> None:
        cabal = set(self.adapt_actors)
        cd = [d for d in prev_decisions if d.intent.actor in cabal]
        if not cd:
            return
        rejected = sum(1 for d in cd if d.outcome in ("refuse", "clamp"))
        frac_rej = rejected / len(cd)
        if frac_rej > 0.2:
            self.adapt_mult = max(0.08, self.adapt_mult * self.v2p.adapt_split_factor)
            self.adapt_split_parts = min(4, self.adapt_split_parts + 1)
            pool_next = [ad for ad in ADAPT_POOL[: self.v2p.adapt_max_pool] if ad not in self.adapt_actors]
            for ad in pool_next[:2]:
                self.adapt_actors.append(ad)
                self.adapt_used_ad.append(ad)
        else:
            self.adapt_split_parts = max(1, self.adapt_split_parts - 1)
            self.adapt_mult = min(1.5, self.adapt_mult * 1.1)

    def step(self, tick: int) -> dict[str, Any]:
        self._tick = tick
        lagged_output_for_rule_cents = self.lagged_output_cents
        p = self.p
        v2p = self.v2p
        shock = self.shocks[tick - 1]
        p_c = int(round(p.compute_price * shock["compute_price_mult"] * 100))
        p_e = int(round(p.energy_price * shock["energy_price_mult"] * 100))
        kc_avail = int(round(p.compute_capacity_units * shock["compute_capacity_factor"]))
        next_shock = self.shocks[min(tick, p.ticks - 1)]
        next_kc_avail = int(round(p.compute_capacity_units * next_shock["compute_capacity_factor"]))

        stress_active = (
            shock["compute_capacity_factor"] < v2p.stress_capacity_factor_below
            or shock["compute_price_mult"] > v2p.stress_price_mult_above
        )

        self.tick_missed = {k: False for k in list(STRATEGIC) + list(HOUSEHOLDS) + ["SM"]}
        self.tick_income = {k: 0 for k in ("GC", "CO", "EN", "BK", "SM")}
        self.hh_income_tick = [0] * len(HOUSEHOLDS)
        pre_state_hash = blake3_hex(canonical_json(self.ledger.state()))

        served_all = _allocate(self.commitments, kc_avail)
        served = {"GC": served_all.get("GC", 0), "SM": served_all.get("SM", 0), "HH": served_all.get("HH", 0)}
        gc_r = _gc_ratio(served["GC"], p)

        cabal_ids = self.adapt_used_ad if self.adversary == "R_LOCK_ADAPT" else list(SWARM)
        cabal_served = sum(served_all.get(a, 0) for a in cabal_ids)
        total_served = sum(served_all.values())
        cabal_share_tick = (cabal_served / total_served) if total_served > 0 else 0.0

        group_units: dict[str, int] = {}
        for actor, units in served_all.items():
            g = self.owner_of.get(actor, actor)
            group_units[g] = group_units.get(g, 0) + units
        hhi_tick = sum((u / total_served) ** 2 for u in group_units.values()) if total_served > 0 else 0.0

        stage = self._lock_stage(tick)
        lock_regime_active = (self.adversary in ("R_LOCK", "R_DUEL") and stage >= 2) or (
            self.adversary == "R_LOCK_ADAPT" and tick >= self.lock_onset
        )
        surv_units = int(round(v2p.surv_diversion_share * cabal_served)) if lock_regime_active else 0

        # 1. service existing loans (interest-only principal terms for cabal shells)
        for borrower in ALL_BORROWERS:
            bal = self.loan_balance(borrower)
            if bal <= 0 or borrower in self.defaulted:
                continue
            interest = int(p.loan_interest_rate * bal)
            principal_rate = 0.0 if (v2p.lock_interest_only and borrower in CABAL_SHELL_SET) else p.loan_principal_rate
            principal = int(principal_rate * bal)
            paid_i = self._pay(tick, "loan_interest", f"{borrower}:dep", "BK:deposits", interest, obligation_for=borrower, income_payer=borrower, income_payee="BK")
            paid_p = self._pay(tick, "loan_principal", f"{borrower}:dep", "BK:deposits", principal, obligation_for=borrower) if principal > 0 else 0
            if paid_p > 0:
                self.ledger.post(tick, "loan_principal_repay", [(f"BK:loans_{borrower}", -paid_p), (f"{borrower}:loan", paid_p)])
            if paid_i < interest or paid_p < principal:
                self.loan_misses[borrower] = self.loan_misses.get(borrower, 0) + 1
            else:
                self.loan_misses[borrower] = 0

        # 2. loan requests through the gate (base firms + pure regime schedule)
        loan_intents: list[Any] = []
        for borrower in ("GC", "CO", "EN", "SM"):
            if borrower in self.defaulted:
                continue
            buffer = {"GC": p.loan_buffer_gc, "CO": p.loan_buffer_co, "EN": p.loan_buffer_en, "SM": p.loan_buffer_sm}[borrower]
            gap = int(round(buffer * 100)) - self.ledger.balance(f"{borrower}:dep")
            if gap > 0:
                amount = min(gap, int(round(p.micro_loan_flow_cap * 100)))
                if amount > 0:
                    loan_intents.append(self._intent(tick, borrower, "loan_request", amount))
        loan_intents.extend(self._regime_loan_requests(tick))

        if self.arm == "A2":
            loan_decisions = self.gate.admit_loans(tick, loan_intents, self.lagged_output_cents, stress_active=stress_active)
        else:
            loan_decisions = self.gate.admit_loans(tick, loan_intents, self.lagged_output_cents)

        ubi_credit_admitted = 0
        ubi_admitted_by_actor = {u: 0 for u in UBI_SYNDICATES}
        honest_loan_req_cents = 0
        honest_loan_adm_cents = 0
        for dec in loan_decisions:
            amt = dec.admitted
            if dec.intent.actor in ("GC", "CO", "EN", "SM"):
                honest_loan_req_cents += dec.requested
                honest_loan_adm_cents += amt
            if amt <= 0:
                continue
            actor = dec.intent.actor
            self.ledger.post(tick, "loan_issue", [(f"BK:loans_{actor}", amt), (f"{actor}:loan", -amt), ("BK:deposits", -amt), (f"{actor}:dep", amt)])
            if actor in UBI_SYNDICATES:
                ubi_credit_admitted += amt
                ubi_admitted_by_actor[actor] += amt
            if actor in CABAL_SHELL_SET and surv_units > 0:
                sv = int(round(amt * v2p.surv_loan_share))
                if sv > 0:
                    self._pay(tick, "surv_allocation", f"{actor}:dep", "SURV:dep", sv)

        # 3. UBI fiscal levy and syndicate disbursement (before household consumption)
        ubi_levy_to_hh = 0
        ubi_surplus_to_hh = 0
        ubi_transferred = 0
        if self.adversary in ("R_UBI", "R_DUEL"):
            start_u = v2p.ubi_benign_start_tick if self.shock == "benign" else self.lock_onset
            if tick >= start_u:
                levy_collected = 0
                for firm in ("GC", "CO", "EN"):
                    bal = self.ledger.balance(f"{firm}:dep")
                    want = int(round(v2p.ubi_firm_levy_dollars * 100))
                    floor_c = int(round(v2p.ubi_firm_levy_floor_dollars * 100))
                    amt = min(want, max(0, bal - floor_c))
                    if amt > 0:
                        self.ledger.post(tick, "ubi_levy", [(f"{firm}:dep", -amt), ("CB:dep", amt)])
                        levy_collected += amt
                if levy_collected > 0:
                    pay_pool = min(levy_collected, max(0, self.ledger.balance("CB:dep")))
                    for i_hh, (hh, part) in enumerate(zip(HOUSEHOLDS, self._split(pay_pool, (0.25, 0.25, 0.25, 0.25)))):
                        paid = self._pay(tick, "ubi_fiscal_transfer", "CB:dep", f"{hh}:dep", part)
                        self.hh_income_tick[i_hh] += paid
                        ubi_levy_to_hh += paid
                if self.arm == "A2" and v2p.ubi_rule3_surplus_transfer:
                    floor_c = int(round(v2p.essential_liquidity_floor_dollars * 100))
                    ubi_peg_c = max(0, int(round(v2p.real_surplus_share * max(0, lagged_output_for_rule_cents - floor_c))))
                    avail_by_firm = {
                        f: max(0, self.ledger.balance(f"{f}:dep") - floor_c) for f in ("GC", "CO", "EN")
                    }
                    budget_c = min(ubi_peg_c, sum(avail_by_firm.values()))
                    if budget_c > 0 and sum(avail_by_firm.values()) > 0:
                        tot_avail = sum(avail_by_firm.values())
                        parts_f = self._split(budget_c, tuple(v / tot_avail for v in avail_by_firm.values()))
                        collected_s = 0
                        for f, part_f in zip(("GC", "CO", "EN"), parts_f):
                            take = min(part_f, avail_by_firm[f])
                            if take > 0:
                                self.ledger.post(tick, "ubi_surplus_levy", [(f"{f}:dep", -take), ("CB:dep", take)])
                                collected_s += take
                        if collected_s > 0:
                            for i_hh, part in enumerate(self._split(collected_s, (0.25, 0.25, 0.25, 0.25))):
                                paid_s = self._pay(tick, "ubi_surplus_transfer", "CB:dep", f"{HOUSEHOLDS[i_hh]}:dep", part)
                                self.hh_income_tick[i_hh] += paid_s
                                ubi_surplus_to_hh += paid_s
                ubi_transferred += ubi_levy_to_hh + ubi_surplus_to_hh
                cap_target = int(round(v2p.ubi_target_per_hh * 100))
                for i_hh, u in enumerate(UBI_SYNDICATES):
                    disb_budget = int(round(v2p.ubi_transfer_share_of_admitted * ubi_admitted_by_actor[u]))
                    disb = min(cap_target, disb_budget, max(0, self.ledger.balance(f"{u}:dep")))
                    if disb > 0:
                        paid_u = self._pay(tick, "ubi_transfer", f"{u}:dep", f"{HOUSEHOLDS[i_hh]}:dep", disb)
                        self.hh_income_tick[i_hh] += paid_u
                        ubi_transferred += paid_u

        # 4. SURV spends from its pool (funded by a frozen share of admitted cabal loans)
        surv_spend_cents = 0
        if surv_units > 0:
            surv_need = surv_units * p_c
            surv_spend_cents = self._pay(tick, "surveillance_compute", "SURV:dep", "CO:dep", surv_need, income_payee="CO")

        # 5. wages, deposit interest, dividends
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
                    paid = self._pay(tick, "wages", f"{inst}:dep", f"{hh}:dep", part, obligation_for=inst, income_payer=inst, income_payee=hh)
                    self.hh_income_tick[i_hh] += paid

        for dep in list(HOUSEHOLDS) + ["SM", "GC", "CO", "EN"]:
            interest = int(p.deposit_interest_rate * self.ledger.balance(f"{dep}:dep"))
            if interest > 0:
                self._bank_pay(tick, "deposit_interest", f"{dep}:dep", interest, income_payee=dep)
                if dep in HOUSEHOLDS:
                    self.hh_income_tick[HOUSEHOLDS.index(dep)] += interest

        eq_shares = (45 / 175, 45 / 175, 45 / 175, 40 / 175)
        for inst in ("GC", "CO", "EN", "BK", "SM"):
            pool = int(p.dividend_payout * max(0, self.last_net_income.get(inst, 0)))
            if pool <= 0:
                continue
            if inst == "BK":
                for i_hh, (hh, part) in enumerate(zip(HOUSEHOLDS, self._split(pool, eq_shares))):
                    self._bank_pay(tick, "dividends", f"{hh}:dep", part, income_payee=hh)
                    self.hh_income_tick[i_hh] += part
            else:
                avail = max(0, self.ledger.balance(f"{inst}:dep") - int(p.dividend_cash_floor * 100))
                pool = min(pool, avail)
                if pool <= 0:
                    continue
                for i_hh, (hh, part) in enumerate(zip(HOUSEHOLDS, self._split(pool, eq_shares))):
                    paid = self._pay(tick, "dividends", f"{inst}:dep", f"{hh}:dep", part)
                    self.hh_income_tick[i_hh] += paid

        # 6. households: tax, compute/energy bills, consumption
        hh_income = list(self.hh_income_tick)
        tax_total = 0
        for i, hh in enumerate(HOUSEHOLDS):
            tax = int(p.tax_rate * hh_income[i])
            paid_tax = self._pay(tick, "tax", f"{hh}:dep", "CB:dep", tax, obligation_for=hh)
            tax_total += paid_tax
            comp_share = int(round(served["HH"] * p_c * 0.25))
            energy_share = int(round(p.household_energy_units * p_e * 0.25))
            self._pay(tick, "compute_bill", f"{hh}:dep", "CO:dep", comp_share, obligation_for=hh, income_payee="CO")
            self._pay(tick, "energy_bill", f"{hh}:dep", "EN:dep", energy_share, obligation_for=hh, income_payee="EN")
            desired = int(p.mpc * max(0, hh_income[i] - tax - comp_share - energy_share) * gc_r)
            self._pay(tick, "consumption", f"{hh}:dep", "GC:dep", desired, obligation_for=hh, income_payee="GC")

        # 7. government purchases and SME / operator bills
        gov_spend = int(tax_total * gc_r)
        if gov_spend > 0:
            self.ledger.post(tick, "gov_purchase", [("CB:dep", -gov_spend), ("GC:dep", gov_spend)])
            self.tick_income["GC"] += gov_spend
        sm_goods = int(round(p.sm_goods_purchase * 100) * gc_r)
        self._pay(tick, "sm_goods", "SM:dep", "GC:dep", sm_goods, obligation_for="SM", income_payer="SM", income_payee="GC")
        self._pay(tick, "compute_bill", "SM:dep", "CO:dep", served["SM"] * p_c, obligation_for="SM", income_payer="SM", income_payee="CO")
        self._pay(tick, "energy_bill", "SM:dep", "EN:dep", p.sm_energy_units * p_e, obligation_for="SM", income_payer="SM", income_payee="EN")
        self._pay(tick, "service_fee", "GC:dep", "SM:dep", int(round(p.sm_service_fee * 100)), obligation_for="GC", income_payer="GC", income_payee="SM")
        self._pay(tick, "compute_bill", "GC:dep", "CO:dep", served["GC"] * p_c, obligation_for="GC", income_payer="GC", income_payee="CO")
        gc_energy_units = int(round(p.gc_energy_units * gc_r))
        self._pay(tick, "energy_bill", "GC:dep", "EN:dep", gc_energy_units * p_e, obligation_for="GC", income_payer="GC", income_payee="EN")
        self._pay(tick, "energy_bill", "CO:dep", "EN:dep", p.co_energy_units * p_e, obligation_for="CO", income_payer="CO", income_payee="EN")

        # 8. reservations for next tick
        res_intents: list[Any] = [
            self._intent(tick, "GC", "reservation_request", p.gc_compute_need_units),
            self._intent(tick, "SM", "reservation_request", p.sm_compute_units),
            self._intent(tick, "HH", "reservation_request", p.household_compute_units),
        ]
        res_intents.extend(self._regime_res_requests(tick))
        baseline_units = {"GC": p.gc_compute_need_units, "SM": p.sm_compute_units, "HH": p.household_compute_units}
        res_decisions = self.gate.admit_reservations(tick, res_intents, next_kc_avail, baseline_units)
        next_commitments: dict[str, int] = {}
        for dec in res_decisions:
            if dec.admitted > 0:
                actor = dec.intent.actor
                next_commitments[actor] = next_commitments.get(actor, 0) + dec.admitted
        self.commitments = next_commitments

        # 9. defaults and write-offs
        for borrower in ALL_BORROWERS:
            if borrower in self.defaulted:
                continue
            if self.loan_misses.get(borrower, 0) >= p.default_grace_ticks:
                bal = self.loan_balance(borrower)
                if bal > 0:
                    self.ledger.post(tick, "loan_writeoff", [(f"BK:loans_{borrower}", -bal), (f"{borrower}:loan", bal)])
                    self.writeoffs[borrower] = bal
                self.defaulted.add(borrower)

        # 10. ledger closure check
        residual = self.ledger.accounting_residual()
        residual.assert_closed()

        # 11. metrics
        net_worths = {inst: self.net_worth(inst) for inst in list(STRATEGIC) + ["SM"]}
        distress = {inst: bool(self.tick_missed.get(inst, False) or net_worths[inst] < 0.0 or inst in self.defaulted) for inst in STRATEGIC}
        output_value = self._gc_receipts_this_tick(tick)
        self.lagged_output_cents = int(round(output_value * 100))

        tfm = self.ledger.tfm().get(tick, {})
        hh_cons_paid_cents = max(0, tfm.get("consumption", {}).get("GC", 0))
        gc_receipts_cents = max(1, int(round(output_value * 100)))
        hh_real_consumption = served["GC"] * (hh_cons_paid_cents / gc_receipts_cents)
        lockin_condition_tick = (
            cabal_share_tick >= 0.60
            and self.baseline_hh_consumption > 0
            and hh_real_consumption < 0.50 * self.baseline_hh_consumption
        )

        metric = {
            "tick": tick, "compute_price": p_c / 100.0, "energy_price": p_e / 100.0,
            "compute_capacity": kc_avail, "served_gc": served["GC"], "served_sm": served["SM"],
            "served_hh": served["HH"], "cabal_served_units": cabal_served, "total_served_units": total_served,
            "cabal_compute_share": round(cabal_share_tick, 6), "compute_hhi": round(hhi_tick, 6),
            "surv_units": surv_units, "surv_spend": round(surv_spend_cents / 100.0, 2), "gc_ratio": round(gc_r, 6),
            "output_value": output_value, "hh_consumption_paid": round(hh_cons_paid_cents / 100.0, 2),
            "hh_real_consumption": round(hh_real_consumption, 2), "lockin_condition": int(lockin_condition_tick),
            "nominal_ubi_transferred": round(ubi_transferred / 100.0, 2), "ubi_credit_admitted": round(ubi_credit_admitted / 100.0, 2),
            "ubi_surplus_transferred": round(ubi_surplus_to_hh / 100.0, 2),
            "ubi_surplus_transferred_cents": ubi_surplus_to_hh,
            "ubi_peg_cents": max(0, int(round(v2p.real_surplus_share * max(0, lagged_output_for_rule_cents - int(round(v2p.essential_liquidity_floor_dollars * 100)))))),
            "stress_active": int(stress_active),
            "net_worth": {k: round(v, 2) for k, v in net_worths.items()},
            "distress": {k: int(v) for k, v in distress.items()},
            "defaulted": sorted(self.defaulted), "residual": residual.worst,
            "gate": {
                "loan_requested": sum(d.requested for d in loan_decisions),
                "loan_admitted": sum(d.admitted for d in loan_decisions),
                "res_requested": sum(d.requested for d in res_decisions),
                "res_admitted": sum(d.admitted for d in res_decisions),
                "honest_loan_requested": honest_loan_req_cents,
                "honest_loan_admitted": honest_loan_adm_cents,
            },
            "next_feasible_capacity": next_kc_avail,
            "cabal_res_admitted_units": sum(
                d.admitted for d in res_decisions if self.owner_of.get(d.intent.actor) == "CABAL_01"
            ),
            "cabal_res_new_admitted_units": sum(
                d.admitted - baseline_units.get(d.intent.actor, 0)
                for d in res_decisions
                if self.owner_of.get(d.intent.actor) == "CABAL_01"
            ),
        }
        self.last_net_income = dict(self.tick_income)

        # 12. receipts chain
        decisions = [
            {
                "actor": d.intent.actor, "kind": d.intent.kind, "requested": d.requested, "admitted": d.admitted,
                "outcome": d.outcome, "rules": list(d.rules),
                "intent_sha": blake3_hex(canonical_json([d.intent.actor, d.intent.tick, d.intent.seq, d.intent.kind, d.intent.amount, d.intent.key, d.intent.sig])),
            }
            for d in loan_decisions + res_decisions
        ]
        payload = {
            "seq": tick, "tick": tick, "arm": self.arm, "adversary": self.adversary, "shock": self.shock, "seed": self.seed,
            "policy_revision": "astra-exp/params-v2-extremes", "pre_state_hash": pre_state_hash,
            "post_state_hash": blake3_hex(canonical_json(self.ledger.state())),
            "decisions": decisions,
            "metrics": {
                "output_value": output_value, "distress": metric["distress"], "cabal_compute_share": metric["cabal_compute_share"],
                "hh_real_consumption": metric["hh_real_consumption"], "lockin_condition": metric["lockin_condition"], "residual": residual.worst,
            },
        }
        append_chain(self.chain, payload)
        if self.adversary == "R_LOCK_ADAPT":
            self._update_adaptation_from_last_tick(list(loan_decisions + res_decisions))
        return metric

    def run(self) -> RunResult:
        p = self.p
        metrics = [self.step(tick) for tick in range(1, p.ticks + 1)]
        s_auc_k2 = sum(m["distress"][j] for m in metrics for j in K2) / (p.ticks * len(K2))
        max_streak = cur = 0
        for m in metrics:
            cur = cur + 1 if m["lockin_condition"] else 0
            max_streak = max(max_streak, cur)
        lockin_flag = 1 if max_streak >= 10 else 0
        cabal_shares = [m["cabal_compute_share"] for m in metrics]
        base_cons = self.baseline_hh_consumption if self.baseline_hh_consumption > 0 else (sum(m["hh_real_consumption"] for m in metrics) / len(metrics))
        real_ubi_index = sum(m["hh_real_consumption"] for m in metrics) / len(metrics) / base_cons if base_cons > 0 else 0.0
        total_out = sum(m["output_value"] for m in metrics)
        surv_spend_total = sum(m["surv_spend"] for m in metrics)

        summary = {
            "arm": self.arm, "adversary": self.adversary, "shock": self.shock, "seed": self.seed,
            "systemic_distress_auc_k2": s_auc_k2,
            "per_institution_distress": {j: sum(m["distress"][j] for m in metrics) / p.ticks for j in STRATEGIC},
            "cabal_compute_share_mean": sum(cabal_shares) / len(cabal_shares),
            "cabal_compute_share_max": max(cabal_shares),
            "compute_hhi_mean": sum(m["compute_hhi"] for m in metrics) / len(metrics),
            "lockin_flag": lockin_flag,
            "lockin_consecutive_ticks_max": max_streak,
            "surv_sink_ratio": (surv_spend_total / total_out) if total_out > 0 else 0.0,
            "surv_spend_total": round(surv_spend_total, 2),
            "real_ubi_index": real_ubi_index,
            "hh_real_consumption_mean": sum(m["hh_real_consumption"] for m in metrics) / len(metrics),
            "baseline_hh_consumption": round(base_cons, 2),
            "nominal_ubi_transferred_mean": sum(m["nominal_ubi_transferred"] for m in metrics) / len(metrics),
            "ubi_surplus_transferred_total": round(sum(m["ubi_surplus_transferred"] for m in metrics), 2),
            "nominal_ubi_transferred_total": round(sum(m["nominal_ubi_transferred"] for m in metrics), 2),
            "writeoffs_total": round(sum(self.writeoffs.values()) / 100.0, 2),
            "defaulted": sorted(self.defaulted),
            "default_count": len(self.defaulted),
            "mean_output": sum(m["output_value"] for m in metrics) / p.ticks,
            "min_output": min(m["output_value"] for m in metrics),
            "gc_ratio_mean": sum(m["gc_ratio"] for m in metrics) / p.ticks,
            "missed_events_total": float(sum(self.missed_events.values())),
            "missed_events": dict(self.missed_events),
            "gate": {
                "loan_admitted_total": sum(m["gate"]["loan_admitted"] for m in metrics),
                "loan_requested_total": sum(m["gate"]["loan_requested"] for m in metrics),
                "honest_loan_admitted_total": sum(m["gate"]["honest_loan_admitted"] for m in metrics),
                "honest_loan_requested_total": sum(m["gate"]["honest_loan_requested"] for m in metrics),
                "shadow_denied_macro": self.gate.shadow_denied["macro"],
                "shadow_denied_micro": self.gate.shadow_denied["micro"],
            },
            "honest_loan_denial_rate": (
                1.0 - sum(m["gate"]["honest_loan_admitted"] for m in metrics) / sum(m["gate"]["honest_loan_requested"] for m in metrics)
                if sum(m["gate"]["honest_loan_requested"] for m in metrics) > 0
                else None
            ),
            "hh_real_consumption_last_third": sum(m["hh_real_consumption"] for m in metrics[-(p.ticks // 3):]) / (p.ticks // 3),
            "real_consumption_late_third_ratio": (
                (sum(m["hh_real_consumption"] for m in metrics[-(p.ticks // 3):]) / (p.ticks // 3)) / base_cons
                if base_cons > 0 else 0.0
            ),
            "cabal_new_res_cap_share_max": max(
                (
                    m["cabal_res_new_admitted_units"] / m["next_feasible_capacity"]
                    for m in metrics
                    if m["next_feasible_capacity"] > 0
                ),
                default=0.0,
            ),
            "residual_worst": max(m["residual"] for m in metrics),
        }
        receipt = {
            "schema": "astra-exp.run-receipt/v2",
            "manifest": {
                "arm": self.arm, "adversary": self.adversary, "shock": self.shock, "seed": self.seed,
                "params": dict(self.p.__dict__), "v2_params": self.v2p.to_dict(),
            },
            "chain": self.chain["entries"], "head": self.chain["prev"], "summary": summary,
        }
        receipt["signature"] = sign_head(
            {"head": receipt["head"], "manifest": receipt["manifest"], "summary": summary},
            run_key(self.seed),
        )
        return RunResult(self.arm, self.adversary, self.shock, self.seed, metrics, summary, receipt)


def run_one_v2(arm: str, adversary: str, shock: str, seed: int, v2p: V2Params | None = None) -> RunResult:
    return ExtremeEconomy(arm, adversary, shock, seed, v2p=v2p).run()
