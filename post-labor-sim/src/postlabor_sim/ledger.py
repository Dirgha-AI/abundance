"""Deterministic stock-flow-consistent (SFC) double-entry ledger.

Units
-----
Amounts are **integer cents**. Integer arithmetic means a balanced posting is
exactly balanced: the accounting residual is 0, not "small". Every residual in
:class:`ResidualReport` is therefore an integer (reported as a float), and the
assertion ``residual < 1e-9`` holds by construction.

Conventions
-----------
* Every account belongs to one sector, one instrument and one side
  (``asset`` or ``liability``).
* Balances are signed: assets are positive, liabilities are negative.
* A transaction is a sequence of postings ``(account, amount_cents)`` that must
  sum to zero (double entry) and must sum to zero *within each instrument* (no
  unbacked creation: an instrument issued to one sector is always the liability
  of another sector in the same transaction).
* Asset accounts may not go negative and liability accounts may not go
  positive: the ledger will not record an overdraft.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Iterable, Sequence

TOLERANCE = 1e-9

SECTORS = ("H", "F1", "F2", "GCB")
INSTRUMENTS = ("money", "bonds", "equity")
ASSET = "asset"
LIABILITY = "liability"
SIDES = (ASSET, LIABILITY)


class LedgerError(ValueError):
    """Raised when a posting would break an accounting invariant."""


class UnknownAccount(LedgerError):
    pass


class InvalidAmount(LedgerError):
    pass


class UnbalancedPosting(LedgerError):
    pass


class UnbackedCreation(LedgerError):
    pass


class SignViolation(LedgerError):
    pass


class SFCViolation(AssertionError):
    pass


def to_cents(dollars: float) -> int:
    """Convert a dollar amount to integer cents (round-half-even via ``round``)."""
    return int(round(float(dollars) * 100))


def to_dollars(cents: int) -> float:
    return cents / 100.0


@dataclass(frozen=True)
class Account:
    name: str
    sector: str
    instrument: str
    side: str
    owner: str | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.sector, str) or not self.sector:
            raise ValueError(f"unknown sector {self.sector!r}")
        if not isinstance(self.instrument, str) or not self.instrument:
            raise ValueError(f"unknown instrument {self.instrument!r}")
        if self.side not in SIDES:
            raise ValueError(f"unknown side {self.side!r}")


@dataclass(frozen=True)
class Posting:
    account: str
    amount: int  # cents

    def __post_init__(self) -> None:
        if isinstance(self.amount, bool) or not isinstance(self.amount, int):
            raise InvalidAmount(f"posting amount must be integer cents, got {self.amount!r}")


@dataclass(frozen=True)
class Transaction:
    tick: int
    kind: str
    postings: tuple[Posting, ...]
    residual: int  # cents


@dataclass(frozen=True)
class ResidualReport:
    transaction_residual: float
    balance_residual: float
    instrument_residual: float
    sign_residual: float
    flow_residual: float
    tfm_residual: float

    @property
    def worst(self) -> float:
        return max(
            self.transaction_residual,
            self.balance_residual,
            self.instrument_residual,
            self.sign_residual,
            self.flow_residual,
            self.tfm_residual,
        )

    def as_dict(self) -> dict[str, float]:
        return {
            "transaction": self.transaction_residual,
            "balance": self.balance_residual,
            "instrument": self.instrument_residual,
            "sign": self.sign_residual,
            "flow": self.flow_residual,
            "tfm": self.tfm_residual,
            "worst": self.worst,
        }

    def assert_closed(self, tolerance: float = TOLERANCE) -> None:
        if self.worst > tolerance:
            raise SFCViolation(
                f"accounting residual {self.worst:.3e} exceeds tolerance {tolerance:.3e}: "
                f"{self.as_dict()}"
            )


class Ledger:
    """A closed double-entry ledger with exact integer-cent arithmetic."""

    def __init__(
        self,
        tolerance: float = TOLERANCE,
        sectors: Sequence[str] = SECTORS,
        instruments: Sequence[str] = INSTRUMENTS,
    ) -> None:
        self.tolerance = float(tolerance)
        self._sectors = tuple(sectors)
        self._instruments = tuple(instruments)
        if len(set(self._sectors)) != len(self._sectors) or not self._sectors:
            raise ValueError("sectors must be a non-empty sequence of unique names")
        if len(set(self._instruments)) != len(self._instruments) or not self._instruments:
            raise ValueError("instruments must be a non-empty sequence of unique names")
        self._accounts: dict[str, Account] = {}
        self._balances: dict[str, int] = {}
        self._posted: dict[str, int] = {}
        self._transactions: list[Transaction] = []
        self._max_txn_residual = 0
        # tick -> kind -> sector -> net posting in cents
        self._flows: dict[int, dict[str, dict[str, int]]] = {}

    # ------------------------------------------------------------------ setup

    def open_account(self, account: Account) -> None:
        if account.name in self._accounts:
            raise LedgerError(f"account {account.name!r} already exists")
        if account.sector not in self._sectors:
            raise ValueError(
                f"unknown sector {account.sector!r}; ledger sectors are {self._sectors}"
            )
        if account.instrument not in self._instruments:
            raise ValueError(
                f"unknown instrument {account.instrument!r}; ledger instruments are {self._instruments}"
            )
        self._accounts[account.name] = account
        self._balances[account.name] = 0
        self._posted[account.name] = 0

    def accounts(self) -> dict[str, Account]:
        return dict(self._accounts)

    def account(self, name: str) -> Account:
        try:
            return self._accounts[name]
        except KeyError:
            raise UnknownAccount(name) from None

    def balance(self, name: str) -> int:
        """Balance in cents."""
        try:
            return self._balances[name]
        except KeyError:
            raise UnknownAccount(name) from None

    def state(self) -> dict[str, int]:
        """All balances in cents."""
        return dict(self._balances)

    def transactions(self) -> tuple[Transaction, ...]:
        return tuple(self._transactions)

    def sector_balance_sheet(self) -> dict[str, dict[str, float]]:
        """Assets, liabilities and net worth per sector, in dollars."""
        out: dict[str, dict[str, float]] = {}
        for sector in self._sectors:
            assets = sum(
                self._balances[n]
                for n, acc in self._accounts.items()
                if acc.sector == sector and acc.side == ASSET
            )
            liabilities = -sum(
                self._balances[n]
                for n, acc in self._accounts.items()
                if acc.sector == sector and acc.side == LIABILITY
            )
            out[sector] = {
                "assets": to_dollars(assets),
                "liabilities": to_dollars(liabilities),
                "net_worth": to_dollars(assets - liabilities),
            }
        return out

    def instrument_stocks(self) -> dict[str, float]:
        """Net stock of each instrument across all sectors (dollars). Must be 0."""
        out: dict[str, float] = {}
        for instrument in self._instruments:
            total = sum(
                self._balances[n]
                for n, acc in self._accounts.items()
                if acc.instrument == instrument
            )
            out[instrument] = to_dollars(total)
        return out

    def tfm(self) -> dict[int, dict[str, dict[str, int]]]:
        """Transaction-flow matrix: tick -> flow kind -> sector -> net amount (cents)."""
        return {
            tick: {kind: dict(row) for kind, row in kinds.items()}
            for tick, kinds in self._flows.items()
        }

    # ------------------------------------------------------------------ posting

    def post(
        self,
        tick: int,
        kind: str,
        postings: Iterable[tuple[str, int] | Posting],
    ) -> Transaction:
        normalised: list[Posting] = []
        for raw in postings:
            if isinstance(raw, Posting):
                posting = raw
            else:
                name, amount = raw
                posting = Posting(name, amount)
            if posting.account not in self._accounts:
                raise UnknownAccount(posting.account)
            normalised.append(posting)

        if not normalised:
            raise UnbalancedPosting(f"empty posting for {kind!r}")

        total = sum(p.amount for p in normalised)
        if total != 0:
            raise UnbalancedPosting(
                f"posting residual {total} cents ({kind}); must sum to zero"
            )

        per_instrument: dict[str, int] = {}
        for p in normalised:
            acc = self._accounts[p.account]
            per_instrument[acc.instrument] = per_instrument.get(acc.instrument, 0) + p.amount
        for instrument, value in per_instrument.items():
            if value != 0:
                raise UnbackedCreation(
                    f"instrument {instrument!r} is not balanced across sectors: "
                    f"{value} cents ({kind})"
                )

        prospective: dict[str, int] = {}
        for p in normalised:
            prospective[p.account] = prospective.get(p.account, self._balances[p.account]) + p.amount
        for name, value in prospective.items():
            acc = self._accounts[name]
            if acc.side == ASSET and value < 0:
                raise SignViolation(f"asset account {name!r} would go negative: {value} cents")
            if acc.side == LIABILITY and value > 0:
                raise SignViolation(f"liability account {name!r} would go positive: {value} cents")

        for p in normalised:
            self._balances[p.account] = self._balances[p.account] + p.amount
            self._posted[p.account] = self._posted[p.account] + p.amount

        tick_flows = self._flows.setdefault(tick, {})
        row = tick_flows.setdefault(kind, {s: 0 for s in self._sectors})
        for p in normalised:
            sector = self._accounts[p.account].sector
            row[sector] = row[sector] + p.amount

        tx = Transaction(tick=tick, kind=kind, postings=tuple(normalised), residual=abs(total))
        self._transactions.append(tx)
        self._max_txn_residual = max(self._max_txn_residual, abs(total))
        return tx

    # ---------------------------------------------------------------- residuals

    def tfm_residual(self) -> int:
        worst = 0
        for kinds in self._flows.values():
            for row in kinds.values():
                worst = max(worst, abs(sum(row.values())))
        return worst

    def accounting_residual(self) -> ResidualReport:
        balance_residual = abs(sum(self._balances.values()))

        by_instrument: dict[str, int] = {}
        sign_residual = 0
        flow_residual = 0
        for name, acc in self._accounts.items():
            value = self._balances[name]
            by_instrument[acc.instrument] = by_instrument.get(acc.instrument, 0) + value
            if acc.side == ASSET:
                sign_residual = max(sign_residual, max(0, -value))
            else:
                sign_residual = max(sign_residual, max(0, value))
            flow_residual = max(flow_residual, abs(value - self._posted[name]))

        instrument_residual = max((abs(v) for v in by_instrument.values()), default=0)
        return ResidualReport(
            transaction_residual=float(self._max_txn_residual),
            balance_residual=float(balance_residual),
            instrument_residual=float(instrument_residual),
            sign_residual=float(sign_residual),
            flow_residual=float(flow_residual),
            tfm_residual=float(self.tfm_residual()),
        )

    def assert_closed(self, tolerance: float | None = None) -> ResidualReport:
        report = self.accounting_residual()
        report.assert_closed(self.tolerance if tolerance is None else tolerance)
        return report
