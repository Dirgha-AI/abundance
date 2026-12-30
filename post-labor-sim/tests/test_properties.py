"""Property-based tests (Hypothesis) for the ledger and the metrics."""

import pytest
from hypothesis import given, settings, strategies as st

from postlabor_sim.engine import gini
from postlabor_sim.ledger import (
    ASSET,
    LIABILITY,
    Account,
    Ledger,
    UnbackedCreation,
    UnbalancedPosting,
)


def fresh_ledger() -> Ledger:
    led = Ledger()
    led.open_account(Account("H:a:money", "H", "money", ASSET, "a"))
    led.open_account(Account("F1:money", "F1", "money", ASSET))
    led.open_account(Account("GCB:money", "GCB", "money", LIABILITY))
    led.open_account(Account("H:a:bonds", "H", "bonds", ASSET, "a"))
    led.open_account(Account("GCB:bonds", "GCB", "bonds", LIABILITY))
    led.post(0, "genesis", [("H:a:money", 1_000_000), ("GCB:money", -1_000_000)])
    return led


@given(amount=st.integers(min_value=1, max_value=1_000_000))
@settings(max_examples=100, deadline=None)
def test_any_balanced_transfer_conserves_instruments(amount):
    led = fresh_ledger()
    led.post(1, "transfer", [("H:a:money", -amount), ("F1:money", amount)])
    assert led.balance("H:a:money") == 1_000_000 - amount
    assert led.balance("F1:money") == amount
    assert led.accounting_residual().worst == 0.0
    assert led.instrument_stocks() == {"money": 0.0, "bonds": 0.0, "equity": 0.0}


@given(
    a=st.integers(min_value=-10_000, max_value=10_000),
    b=st.integers(min_value=-10_000, max_value=10_000),
)
@settings(max_examples=100, deadline=None)
def test_unbalanced_transfers_are_always_rejected(a, b):
    led = fresh_ledger()
    before = led.state()
    if a + b != 0:
        with pytest.raises(UnbalancedPosting):
            led.post(1, "bad", [("H:a:money", a), ("F1:money", b)])
        assert led.state() == before


@given(amount=st.integers(min_value=1, max_value=10_000))
@settings(max_examples=50, deadline=None)
def test_unbacked_creation_is_always_rejected(amount):
    led = fresh_ledger()
    before = led.state()
    with pytest.raises(UnbackedCreation):
        led.post(1, "bad", [("H:a:money", amount), ("GCB:bonds", -amount)])
    assert led.state() == before


@given(
    amounts=st.lists(st.integers(min_value=0, max_value=1_000_000), min_size=1, max_size=24)
)
@settings(max_examples=100, deadline=None)
def test_gini_is_bounded_and_zero_for_equal_values(amounts):
    g = gini([float(a) for a in amounts])
    assert 0.0 <= g <= 1.0
    assert gini([float(amounts[0])] * len(amounts)) == pytest.approx(0.0, abs=1e-15)


@given(
    amounts=st.lists(st.integers(min_value=1, max_value=50_000), min_size=1, max_size=30),
    start_h_to_f1=st.booleans(),
)
@settings(max_examples=100, deadline=None)
def test_random_posting_sequence_keeps_residual_zero(amounts, start_h_to_f1):
    led = fresh_ledger()
    h_to_f1 = start_h_to_f1
    for index, raw in enumerate(amounts):
        if h_to_f1:
            amount = min(raw, led.balance("H:a:money"))
            legs = [("H:a:money", -amount), ("F1:money", amount)]
        else:
            amount = min(raw, led.balance("F1:money"))
            legs = [("F1:money", -amount), ("H:a:money", amount)]
        if amount > 0:
            led.post(index + 1, "flow", legs)
        assert led.accounting_residual().worst == 0.0
        h_to_f1 = not h_to_f1
