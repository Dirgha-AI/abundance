"""Deterministic tick engine: one accounting-closed economy, five regimes.

Every flow is a balanced double-entry transaction posted to the SFC ledger in
integer cents. No behavioural model sits behind the households: employment,
transfers, taxes, consumption and dividends are fixed mechanical rules of the
regime parameters and a simple linear automation path. The point is the
accounting machinery.

Output per tick is final demand: household consumption plus government goods
purchases. It is not a full GDP measure (no inventories, no investment, no
intermediate value-added accounting).
"""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass
from typing import Any

from .ledger import ASSET, LIABILITY, Account, Ledger, to_cents, to_dollars
from .population import Household, build_population
from .receipts import GENESIS, build_receipt, chain_link
from .regimes import Regime, get_regime

#: Ticks per year used only for the annualised debt ratio in the report.
TICKS_PER_YEAR = 12


@dataclass(frozen=True)
class RunConfig:
    regime: str = "status_quo"
    seed: int = 20261230
    ticks: int = 60
    population: int = 12
    wage_base: float = 1100.0
    mpc: float = 0.90
    compute_share: float = 0.30
    initial_f1_money: float = 60000.0
    initial_f2_money: float = 30000.0
    initial_equity: float = 240000.0
    tolerance: float = 1e-9

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class RunResult:
    config: RunConfig
    regime: Regime
    households: list[Household]
    ledger: Ledger
    metrics: list[dict[str, Any]]
    summary: dict[str, Any]
    chain: list[dict[str, Any]]
    final: dict[str, Any]
    receipt: dict[str, Any]


def gini(values: list[float]) -> float:
    xs = sorted(max(0.0, float(v)) for v in values)
    n = len(xs)
    if n == 0:
        return 0.0
    total = math.fsum(xs)
    if total == 0.0:
        return 0.0
    weighted = math.fsum((i + 1) * x for i, x in enumerate(xs))
    return (2.0 * weighted) / (n * total) - (n + 1) / n


def build_ledger(households: list[Household], config: RunConfig) -> Ledger:
    ledger = Ledger(tolerance=config.tolerance)
    for hh in households:
        ledger.open_account(Account(f"H:{hh.id}:money", "H", "money", ASSET, hh.id))
        ledger.open_account(Account(f"H:{hh.id}:bonds", "H", "bonds", ASSET, hh.id))
        ledger.open_account(Account(f"H:{hh.id}:equity", "H", "equity", ASSET, hh.id))
    ledger.open_account(Account("F1:money", "F1", "money", ASSET, "F1"))
    ledger.open_account(Account("F2:money", "F2", "money", ASSET, "F2"))
    ledger.open_account(Account("F2:equity", "F2", "equity", LIABILITY, "F2"))
    ledger.open_account(Account("GCB:money", "GCB", "money", LIABILITY, "GCB"))
    ledger.open_account(Account("GCB:bonds", "GCB", "bonds", LIABILITY, "GCB"))

    n = len(households)
    equity_pool = to_cents(config.initial_equity)
    equity_each = equity_pool // n
    equity_rem = equity_pool - equity_each * n

    postings: list[tuple[str, int]] = [
        ("F1:money", to_cents(config.initial_f1_money)),
        ("F2:money", to_cents(config.initial_f2_money)),
        ("F2:equity", -equity_pool),
    ]
    for i, hh in enumerate(households):
        postings.append((f"H:{hh.id}:money", to_cents(hh.initial_money)))
        postings.append((f"H:{hh.id}:equity", equity_each + (1 if i < equity_rem else 0)))
    money_total = sum(amount for name, amount in postings if name.endswith(":money"))
    postings.append(("GCB:money", -money_total))
    ledger.post(0, "genesis", postings)
    return ledger


def _transfer_cents(regime: Regime, employed: bool, worker_net_c: int) -> int:
    if regime.transfer_type == "uniform":
        return to_cents(regime.transfer_amount)
    if regime.transfer_type == "unemployment":
        return 0 if employed else to_cents(regime.unemployment_benefit)
    if regime.transfer_type == "guarantee":
        floor = to_cents(regime.transfer_amount)
        return max(0, floor - int(regime.phaseout_rate * worker_net_c))
    if regime.transfer_type == "none":
        return 0
    raise ValueError(f"unknown transfer type {regime.transfer_type!r}")


def run_simulation(config: RunConfig) -> RunResult:
    regime = get_regime(config.regime)
    if config.ticks < 1:
        raise ValueError("ticks must be at least 1")
    households = build_population(config.population, config.seed)
    ledger = build_ledger(households, config)
    n = len(households)

    metrics: list[dict[str, Any]] = []
    chain: list[dict[str, Any]] = []
    prev_hash = GENESIS

    genesis_payload = {
        "seq": 0,
        "tick": 0,
        "state": ledger.state(),
        "metrics": {"event": "genesis"},
        "residual": ledger.accounting_residual().as_dict(),
    }
    sha, link = chain_link(prev_hash, genesis_payload)
    chain.append(
        {
            "seq": 0,
            "tick": 0,
            "prev": prev_hash,
            "payload_sha": sha,
            "hash": link,
            "payload": genesis_payload,
        }
    )
    prev_hash = link

    gov_purchases_c = to_cents(regime.gov_purchases)
    allowance_c = to_cents(regime.tax_allowance)
    prev_output_c = 0

    for tick in range(1, config.ticks + 1):
        theta = min(1.0, tick / config.ticks)
        employed = [hh.displacement_rank >= theta * hh.exposure for hh in households]
        gross = [
            (to_cents(config.wage_base * hh.skill) if emp else 0)
            for hh, emp in zip(households, employed)
        ]

        f1_cash = ledger.balance("F1:money")
        wage_budget = max(0, f1_cash + gov_purchases_c)
        planned_wage_bill = sum(gross)
        if planned_wage_bill > wage_budget and planned_wage_bill > 0:
            gross = [(g * wage_budget) // planned_wage_bill for g in gross]
        wage_bill = sum(gross)

        worker_net = [int((1.0 - regime.rake_rate) * g) for g in gross]
        rake_fee = wage_bill - sum(worker_net)

        compute_plan = int(round(config.compute_share * theta * prev_output_c))
        cash_after_wages = f1_cash + gov_purchases_c - wage_bill
        compute_fee = min(compute_plan, max(0, cash_after_wages))

        f2_revenue = compute_fee + rake_fee
        compute_tax = int(regime.compute_tax_rate * f2_revenue)
        dividends_pool = f2_revenue - compute_tax
        dividend_each = dividends_pool // n
        dividend_rem = dividends_pool - dividend_each * n
        dividends = [dividend_each + (1 if i < dividend_rem else 0) for i in range(n)]

        interest = [
            int(regime.bond_interest_rate * ledger.balance(f"H:{hh.id}:bonds"))
            for hh in households
        ]
        transfers = [
            _transfer_cents(regime, emp, net)
            for emp, net in zip(employed, worker_net)
        ]
        taxable = [net + div for net, div in zip(worker_net, dividends)]
        income_tax = [
            int(regime.income_tax_rate * max(0, base - allowance_c))
            for base in taxable
        ]
        disposable = [
            net + div + itr + tr - tx
            for net, div, itr, tr, tx in zip(
                worker_net, dividends, interest, transfers, income_tax
            )
        ]
        consumption: list[int] = []
        for i, hh in enumerate(households):
            available = ledger.balance(f"H:{hh.id}:money") + max(0, disposable[i])
            consumption.append(min(available, int(config.mpc * max(0, disposable[i]))))
        saving = [disp - cons for disp, cons in zip(disposable, consumption)]
        bond_buy = [
            int(regime.bond_purchase_share * max(0, s)) for s in saving
        ]

        # ---- double-entry postings, ordered so no account goes negative -----
        if gov_purchases_c > 0:
            ledger.post(
                tick,
                "gov_purchases",
                [("GCB:money", -gov_purchases_c), ("F1:money", gov_purchases_c)],
            )

        total_transfers = sum(transfers)
        if total_transfers > 0:
            legs: list[tuple[str, int]] = [("GCB:money", -total_transfers)]
            legs.extend(
                (f"H:{hh.id}:money", t) for hh, t in zip(households, transfers)
            )
            ledger.post(tick, "transfers", legs)

        if wage_bill > 0:
            legs = [("F1:money", -wage_bill)]
            legs.extend(
                (f"H:{hh.id}:money", net) for hh, net in zip(households, worker_net)
            )
            if rake_fee != 0:
                legs.append(("F2:money", rake_fee))
            ledger.post(tick, "wages", legs)

        if compute_fee > 0:
            ledger.post(
                tick,
                "compute_fee",
                [("F1:money", -compute_fee), ("F2:money", compute_fee)],
            )

        if compute_tax > 0:
            ledger.post(
                tick,
                "compute_tax",
                [("F2:money", -compute_tax), ("GCB:money", compute_tax)],
            )

        if dividends_pool > 0:
            legs = [("F2:money", -dividends_pool)]
            legs.extend(
                (f"H:{hh.id}:money", div) for hh, div in zip(households, dividends)
            )
            ledger.post(tick, "dividends", legs)

        total_interest = sum(interest)
        if total_interest > 0:
            legs = [("GCB:money", -total_interest)]
            legs.extend(
                (f"H:{hh.id}:money", itr) for hh, itr in zip(households, interest)
            )
            ledger.post(tick, "interest", legs)

        total_income_tax = sum(income_tax)
        if total_income_tax > 0:
            legs = [(f"H:{hh.id}:money", -tx) for hh, tx in zip(households, income_tax)]
            legs.append(("GCB:money", total_income_tax))
            ledger.post(tick, "income_tax", legs)

        total_consumption = sum(consumption)
        if total_consumption > 0:
            legs = [
                (f"H:{hh.id}:money", -cons)
                for hh, cons in zip(households, consumption)
            ]
            legs.append(("F1:money", total_consumption))
            ledger.post(tick, "consumption", legs)

        total_bond_buy = sum(bond_buy)
        if total_bond_buy > 0:
            legs = []
            for hh, b in zip(households, bond_buy):
                if b == 0:
                    continue
                legs.append((f"H:{hh.id}:money", -b))
                legs.append((f"H:{hh.id}:bonds", b))
            legs.append(("GCB:bonds", -total_bond_buy))
            legs.append(("GCB:money", total_bond_buy))
            ledger.post(tick, "bond_purchase", legs)

        residual = ledger.accounting_residual()
        residual.assert_closed(config.tolerance)

        output_c = total_consumption + gov_purchases_c
        prev_output_c = output_c
        employment_rate = sum(1 for e in employed if e) / n
        output = to_dollars(output_c)
        wage_bill_d = to_dollars(wage_bill)
        labour_share = wage_bill_d / output if output > 0.0 else 0.0
        gov_revenue = total_income_tax + compute_tax
        gov_outlays = total_transfers + total_interest + gov_purchases_c

        metric = {
            "tick": tick,
            "theta": theta,
            "output": output,
            "consumption": to_dollars(total_consumption),
            "wage_bill": wage_bill_d,
            "transfers": to_dollars(total_transfers),
            "income_tax": to_dollars(total_income_tax),
            "compute_tax": to_dollars(compute_tax),
            "compute_fee": to_dollars(compute_fee),
            "dividends": to_dollars(dividends_pool),
            "rake_fee": to_dollars(rake_fee),
            "interest": to_dollars(total_interest),
            "gov_revenue": to_dollars(gov_revenue),
            "gov_outlays": to_dollars(gov_outlays),
            "gov_balance": to_dollars(gov_revenue - gov_outlays),
            "money_stock": to_dollars(-ledger.balance("GCB:money")),
            "bonds_outstanding": to_dollars(-ledger.balance("GCB:bonds")),
            "employment_rate": employment_rate,
            "labour_share": labour_share,
            "mean_disposable": sum(disposable) / (100.0 * n),
            "gini_disposable": gini([to_dollars(d) for d in disposable]),
            "residual": residual.worst,
        }
        metrics.append(metric)

        payload = {
            "seq": tick,
            "tick": tick,
            "state": ledger.state(),
            "metrics": metric,
            "residual": residual.as_dict(),
        }
        sha, link = chain_link(prev_hash, payload)
        chain.append(
            {
                "seq": tick,
                "tick": tick,
                "prev": prev_hash,
                "payload_sha": sha,
                "hash": link,
                "payload": payload,
            }
        )
        prev_hash = link

    summary = _summarise(config, regime, metrics, ledger)

    final = {
        "state": ledger.state(),
        "balance_sheet": ledger.sector_balance_sheet(),
        "instrument_stocks": ledger.instrument_stocks(),
        "residual": ledger.accounting_residual().as_dict(),
        "metrics": metrics[-1],
        "summary": summary,
    }
    receipt = build_receipt(config.as_dict(), chain, final)

    return RunResult(
        config=config,
        regime=regime,
        households=households,
        ledger=ledger,
        metrics=metrics,
        summary=summary,
        chain=chain,
        final=final,
        receipt=receipt,
    )


def _mean(metrics: list[dict[str, Any]], key: str) -> float:
    return math.fsum(m[key] for m in metrics) / len(metrics)


def _summarise(
    config: RunConfig,
    regime: Regime,
    metrics: list[dict[str, Any]],
    ledger: Ledger,
) -> dict[str, Any]:
    mean_output = _mean(metrics, "output")
    final_bonds = to_dollars(-ledger.balance("GCB:bonds"))
    return {
        "regime": regime.key,
        "name": regime.name,
        "ticks": config.ticks,
        "seed": config.seed,
        "population": config.population,
        "mean_output": mean_output,
        "final_output": metrics[-1]["output"],
        "final_employment": metrics[-1]["employment_rate"],
        "mean_employment": _mean(metrics, "employment_rate"),
        "mean_labour_share": _mean(metrics, "labour_share"),
        "mean_transfers": _mean(metrics, "transfers"),
        "mean_gov_balance": _mean(metrics, "gov_balance"),
        "final_money_stock": metrics[-1]["money_stock"],
        "final_bonds": final_bonds,
        "debt_to_annual_output": (
            final_bonds / (mean_output * TICKS_PER_YEAR) if mean_output > 0.0 else 0.0
        ),
        "final_gini_disposable": metrics[-1]["gini_disposable"],
        "max_residual": max(m["residual"] for m in metrics),
        "final_residual": metrics[-1]["residual"],
    }
