"""The five policy regimes, as fixed parameter sets over one accounting kernel.

Every regime is a tax/transfer rule and a labour-market rake rate. The regimes
are not calibrated to any real economy; they exist to exercise the ledger with
different flows and to show how the same accounting checks hold under each.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass


@dataclass(frozen=True)
class Regime:
    key: str
    name: str
    description: str
    income_tax_rate: float
    tax_allowance: float
    transfer_type: str  # "unemployment" | "uniform" | "guarantee" | "none"
    transfer_amount: float
    phaseout_rate: float
    unemployment_benefit: float
    compute_tax_rate: float
    rake_rate: float
    gov_purchases: float
    bond_purchase_share: float
    bond_interest_rate: float

    def as_dict(self) -> dict:
        return asdict(self)


REGIMES: tuple[Regime, ...] = (
    Regime(
        key="status_quo",
        name="Status Quo",
        description=(
            "Flat income tax with a small allowance, an unemployment benefit for "
            "displaced workers, a 10% labour-platform rake and no compute tax."
        ),
        income_tax_rate=0.20,
        tax_allowance=400.0,
        transfer_type="unemployment",
        transfer_amount=0.0,
        phaseout_rate=0.0,
        unemployment_benefit=1200.0,
        compute_tax_rate=0.0,
        rake_rate=0.10,
        gov_purchases=3000.0,
        bond_purchase_share=0.5,
        bond_interest_rate=0.0025,
    ),
    Regime(
        key="ubi",
        name="Universal Basic Income",
        description=(
            "A flat unconditional transfer for every household, funded by a 25% "
            "income tax and a small compute tax."
        ),
        income_tax_rate=0.25,
        tax_allowance=0.0,
        transfer_type="uniform",
        transfer_amount=700.0,
        phaseout_rate=0.0,
        unemployment_benefit=0.0,
        compute_tax_rate=0.08,
        rake_rate=0.10,
        gov_purchases=3000.0,
        bond_purchase_share=0.5,
        bond_interest_rate=0.0025,
    ),
    Regime(
        key="uhi",
        name="Universal High Income",
        description=(
            "A large unconditional transfer funded by a 30% income tax and a 35% "
            "compute tax; the deficit is visible in the ledger as money and bonds."
        ),
        income_tax_rate=0.30,
        tax_allowance=0.0,
        transfer_type="uniform",
        transfer_amount=2000.0,
        phaseout_rate=0.0,
        unemployment_benefit=0.0,
        compute_tax_rate=0.35,
        rake_rate=0.10,
        gov_purchases=3000.0,
        bond_purchase_share=0.5,
        bond_interest_rate=0.0025,
    ),
    Regime(
        key="nit",
        name="Negative Income Tax",
        description=(
            "A guaranteed floor with a 45% phase-out on labour income, funded by a "
            "15% income tax and no compute tax."
        ),
        income_tax_rate=0.15,
        tax_allowance=0.0,
        transfer_type="guarantee",
        transfer_amount=900.0,
        phaseout_rate=0.45,
        unemployment_benefit=0.0,
        compute_tax_rate=0.0,
        rake_rate=0.10,
        gov_purchases=3000.0,
        bond_purchase_share=0.5,
        bond_interest_rate=0.0025,
    ),
    Regime(
        key="zero_rake",
        name="Zero-Rake Decentralised Labour Market",
        description=(
            "Households keep 100% of their wage (no platform rake) on a "
            "decentralised labour market, with the status-quo safety net and a "
            "small compute tax."
        ),
        income_tax_rate=0.20,
        tax_allowance=400.0,
        transfer_type="unemployment",
        transfer_amount=0.0,
        phaseout_rate=0.0,
        unemployment_benefit=1200.0,
        compute_tax_rate=0.05,
        rake_rate=0.0,
        gov_purchases=3000.0,
        bond_purchase_share=0.5,
        bond_interest_rate=0.0025,
    ),
)

REGIMES_BY_KEY: dict[str, Regime] = {r.key: r for r in REGIMES}
REGIME_KEYS: tuple[str, ...] = tuple(r.key for r in REGIMES)


def get_regime(key: str) -> Regime:
    try:
        return REGIMES_BY_KEY[key]
    except KeyError:
        raise ValueError(f"unknown regime {key!r}; choose from {', '.join(REGIME_KEYS)}") from None
