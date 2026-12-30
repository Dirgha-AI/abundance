"""Unit tests for the double-entry SFC ledger core."""

import pytest

from postlabor_sim.ledger import (
    ASSET,
    LIABILITY,
    Account,
    InvalidAmount,
    Ledger,
    SFCViolation,
    SignViolation,
    UnbackedCreation,
    UnbalancedPosting,
    UnknownAccount,
    to_cents,
)


def make_ledger() -> Ledger:
    led = Ledger()
    led.open_account(Account("H:a:money", "H", "money", ASSET, "a"))
    led.open_account(Account("H:a:bonds", "H", "bonds", ASSET, "a"))
    led.open_account(Account("F1:money", "F1", "money", ASSET))
    led.open_account(Account("GCB:money", "GCB", "money", LIABILITY))
    led.open_account(Account("GCB:bonds", "GCB", "bonds", LIABILITY))
    led.post(0, "genesis", [("H:a:money", 10_000), ("GCB:money", -10_000)])
    return led


def test_balanced_posting_updates_balances():
    led = make_ledger()
    tx = led.post(1, "spend", [("H:a:money", -2_500), ("F1:money", 2_500)])
    assert tx.residual == 0
    assert led.balance("H:a:money") == 7_500
    assert led.balance("F1:money") == 2_500
    assert led.accounting_residual().worst == 0.0


def test_unbalanced_posting_is_rejected():
    led = make_ledger()
    with pytest.raises(UnbalancedPosting):
        led.post(1, "bad", [("H:a:money", -100), ("F1:money", 90)])
    assert led.balance("H:a:money") == 10_000
    assert led.balance("F1:money") == 0


def test_unbacked_creation_is_rejected_even_when_total_is_zero():
    led = make_ledger()
    # Total sums to zero, but the money leg has no money counterparty:
    # this would create money against a bond entry.
    with pytest.raises(UnbackedCreation):
        led.post(1, "bad", [("H:a:money", 100), ("GCB:bonds", -100)])
    assert led.balance("H:a:money") == 10_000
    assert led.balance("GCB:bonds") == 0


def test_unknown_account_is_rejected():
    led = make_ledger()
    with pytest.raises(UnknownAccount):
        led.post(1, "bad", [("H:nope:money", -100), ("F1:money", 100)])


def test_non_integer_amount_is_rejected():
    led = make_ledger()
    with pytest.raises(InvalidAmount):
        led.post(1, "bad", [("H:a:money", -10.5), ("F1:money", 10.5)])
    with pytest.raises(InvalidAmount):
        led.post(1, "bad", [("H:a:money", -float("nan")), ("F1:money", 10)])


def test_overdraft_is_rejected():
    led = make_ledger()
    with pytest.raises(SignViolation):
        led.post(1, "bad", [("H:a:money", -10_001), ("F1:money", 10_001)])
    assert led.balance("H:a:money") == 10_000


def test_liability_cannot_go_positive():
    led = make_ledger()
    with pytest.raises(SignViolation):
        led.post(1, "bad", [("GCB:money", 1), ("F1:money", -1)])


def test_empty_posting_is_rejected():
    led = make_ledger()
    with pytest.raises(UnbalancedPosting):
        led.post(1, "empty", [])


def test_bond_purchase_is_balanced_and_conserves_instruments():
    led = make_ledger()
    led.post(
        1,
        "bond_purchase",
        [
            ("H:a:money", -4_000),
            ("H:a:bonds", 4_000),
            ("GCB:bonds", -4_000),
            ("GCB:money", 4_000),
        ],
    )
    assert led.balance("H:a:bonds") == 4_000
    assert led.balance("GCB:bonds") == -4_000
    stocks = led.instrument_stocks()
    assert stocks == {"money": 0.0, "bonds": 0.0, "equity": 0.0}


def test_balance_sheet_identity():
    led = make_ledger()
    led.post(1, "spend", [("H:a:money", -2_500), ("F1:money", 2_500)])
    sheet = led.sector_balance_sheet()
    assert sheet["H"]["assets"] == 75.0
    assert sheet["F1"]["net_worth"] == 25.0
    assert sheet["GCB"]["liabilities"] == 100.0
    assert sheet["GCB"]["net_worth"] == -100.0
    total_net_worth = sum(s["net_worth"] for s in sheet.values())
    assert abs(total_net_worth) < 1e-12


def test_tfm_rows_sum_to_zero():
    led = make_ledger()
    led.post(1, "spend", [("H:a:money", -2_500), ("F1:money", 2_500)])
    tfm = led.tfm()
    for kinds in tfm.values():
        for row in kinds.values():
            assert sum(row.values()) == 0
    assert tfm[1]["spend"]["H"] == -2_500
    assert tfm[1]["spend"]["F1"] == 2_500


def test_accounting_residual_detects_a_mutated_balance():
    led = make_ledger()
    led.post(1, "spend", [("H:a:money", -2_500), ("F1:money", 2_500)])
    assert led.assert_closed().worst == 0.0
    led._balances["H:a:money"] += 1  # mutate one cent
    report = led.accounting_residual()
    assert report.balance_residual == 1.0
    assert report.worst >= 1.0
    with pytest.raises(SFCViolation):
        report.assert_closed()


def test_residual_tolerance_is_tiny():
    led = make_ledger()
    led.post(1, "spend", [("H:a:money", -2_500), ("F1:money", 2_500)])
    assert led.assert_closed().worst < 1e-9


def test_to_cents_rounding():
    assert to_cents(12.34) == 1234
    assert to_cents(0.005) == 0  # banker's rounding
    assert to_cents(-1.005) == -100


def test_custom_sectors_and_instruments_are_supported():
    led = Ledger(sectors=("A", "B", "CB"), instruments=("money", "credit"))
    led.open_account(Account("A:cash", "A", "money", ASSET, "A"))
    led.open_account(Account("B:cash", "B", "money", ASSET, "B"))
    led.open_account(Account("A:loan", "A", "credit", LIABILITY, "A"))
    led.open_account(Account("B:loan", "B", "credit", ASSET, "B"))
    led.open_account(Account("CB:money", "CB", "money", LIABILITY, "CB"))
    led.post(
        0,
        "genesis",
        [("A:cash", 10_000), ("CB:money", -10_000), ("B:loan", 5_000), ("A:loan", -5_000)],
    )
    led.post(1, "lend", [("B:cash", 2_000), ("A:cash", -2_000)])
    assert led.accounting_residual().worst == 0.0
    sheet = led.sector_balance_sheet()
    assert set(sheet) == {"A", "B", "CB"}
    assert led.instrument_stocks() == {"money": 0.0, "credit": 0.0}
    with pytest.raises(ValueError):
        led.open_account(Account("Z:cash", "Z", "money", ASSET))
    with pytest.raises(ValueError):
        led.open_account(Account("A:equity", "A", "equity", ASSET))
