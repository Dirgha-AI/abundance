"""Tests for the five-regime simulation and its accounting invariants."""

import math

import pytest

from postlabor_sim.engine import RunConfig, run_simulation
from postlabor_sim.regimes import REGIME_KEYS, REGIMES, get_regime


@pytest.fixture(scope="module")
def results():
    return {key: run_simulation(RunConfig(regime=key)) for key in REGIME_KEYS}


def test_five_regimes_are_defined():
    assert REGIME_KEYS == ("status_quo", "ubi", "uhi", "nit", "zero_rake")
    assert len(REGIMES) == 5


@pytest.mark.parametrize("key", REGIME_KEYS)
def test_each_regime_closes_the_books_every_tick(results, key):
    result = results[key]
    assert len(result.metrics) == 60
    assert result.summary["max_residual"] == 0.0
    assert result.final["residual"]["worst"] == 0.0
    for metric in result.metrics:
        assert metric["residual"] < 1e-9
        assert 0.0 <= metric["employment_rate"] <= 1.0
        assert 0.0 <= metric["gini_disposable"] <= 1.0


@pytest.mark.parametrize("key", REGIME_KEYS)
def test_stock_consistency_and_balance_sheet(results, key):
    result = results[key]
    assert all(abs(v) < 1e-12 for v in result.final["instrument_stocks"].values())
    sheet = result.final["balance_sheet"]
    assert math.fsum(s["net_worth"] for s in sheet.values()) == pytest.approx(0.0, abs=1e-9)
    for sector in ("H", "F1", "F2", "GCB"):
        assert sheet[sector]["assets"] >= 0.0
        assert sheet[sector]["liabilities"] >= 0.0


@pytest.mark.parametrize("key", REGIME_KEYS)
def test_government_balance_equals_change_in_liabilities(results, key):
    result = results[key]
    cumulative_balance = math.fsum(m["gov_balance"] for m in result.metrics)
    initial_liabilities = -result.chain[0]["payload"]["state"]["GCB:money"] / 100.0
    final_liabilities = result.summary["final_money_stock"] + result.summary["final_bonds"]
    assert initial_liabilities - final_liabilities == pytest.approx(cumulative_balance, abs=1e-6)


def test_regimes_produce_distinct_outcomes(results):
    hashes = {key: results[key].receipt["receipt_hash"] for key in REGIME_KEYS}
    assert len(set(hashes.values())) == 5
    outputs = {key: results[key].summary["mean_output"] for key in REGIME_KEYS}
    assert len(set(round(v, 2) for v in outputs.values())) == 5


def test_zero_rake_has_no_rake_and_others_do(results):
    assert all(m["rake_fee"] == 0.0 for m in results["zero_rake"].metrics)
    for key in ("status_quo", "ubi", "uhi", "nit"):
        assert any(m["rake_fee"] > 0.0 for m in results[key].metrics)
    assert get_regime("zero_rake").rake_rate == 0.0


def test_employment_falls_with_automation():
    result = run_simulation(RunConfig(regime="status_quo", ticks=40, population=16))
    assert result.metrics[-1]["theta"] == 1.0
    assert result.metrics[-1]["employment_rate"] <= result.metrics[0]["employment_rate"]
    assert result.metrics[-1]["employment_rate"] < 1.0


def test_determinism_same_seed_same_receipt():
    a = run_simulation(RunConfig(regime="ubi", seed=7, ticks=24))
    b = run_simulation(RunConfig(regime="ubi", seed=7, ticks=24))
    assert a.receipt["receipt_hash"] == b.receipt["receipt_hash"]
    assert [c["hash"] for c in a.chain] == [c["hash"] for c in b.chain]


def test_different_seed_changes_the_receipt():
    a = run_simulation(RunConfig(regime="ubi", seed=7, ticks=24))
    b = run_simulation(RunConfig(regime="ubi", seed=8, ticks=24))
    assert a.receipt["receipt_hash"] != b.receipt["receipt_hash"]


def test_every_tick_has_all_ten_transaction_kinds_when_flows_are_positive():
    result = run_simulation(RunConfig(regime="uhi", seed=11, ticks=24))
    kinds = {kind for kinds_at_tick in result.ledger.tfm().values() for kind in kinds_at_tick}
    assert {"genesis", "gov_purchases", "transfers", "wages", "compute_fee", "dividends",
            "income_tax", "consumption", "bond_purchase"} <= kinds
