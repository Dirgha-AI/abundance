"""Run-receipt integrity and reproducibility tests."""

import copy
import json

from postlabor_sim.engine import RunConfig, run_simulation
from postlabor_sim.receipts import blake3_hex, canonical_json
from postlabor_sim.verify import verify_receipt_data


def make_receipt():
    result = run_simulation(RunConfig(regime="nit", seed=5, ticks=24, population=8))
    return result.receipt


def test_valid_receipt_verifies_and_reproduces():
    receipt = make_receipt()
    result = verify_receipt_data(receipt, reproduce=True)
    assert result.ok, result.problems
    assert result.reproduced is True
    assert result.ticks == 24
    assert result.max_residual == 0.0


def test_valid_receipt_verifies_without_reproduction():
    receipt = make_receipt()
    result = verify_receipt_data(receipt, reproduce=False)
    assert result.ok
    assert result.reproduced is None


def test_tampered_payload_breaks_the_chain():
    receipt = copy.deepcopy(make_receipt())
    state = receipt["chain"][3]["payload"]["state"]
    first = next(iter(state))
    state[first] += 1  # one cent
    result = verify_receipt_data(receipt, reproduce=False)
    assert not result.ok
    assert any("payload_sha" in p or "link" in p for p in result.problems)


def test_tampered_link_breaks_verification():
    receipt = copy.deepcopy(make_receipt())
    receipt["chain"][2]["hash"] = "0" * 64
    result = verify_receipt_data(receipt, reproduce=False)
    assert not result.ok


def test_receipt_hash_covers_the_body():
    receipt = copy.deepcopy(make_receipt())
    receipt["final"]["summary"]["mean_output"] += 1.0
    result = verify_receipt_data(receipt, reproduce=False)
    assert not result.ok
    assert any("receipt_hash" in p for p in result.problems)


def test_changed_manifest_fails_reproduction():
    receipt = copy.deepcopy(make_receipt())
    receipt["manifest"]["seed"] = 99
    result = verify_receipt_data(receipt, reproduce=True)
    assert not result.ok
    assert result.reproduced is False


def test_receipt_is_json_serialisable_and_stable():
    receipt = make_receipt()
    a = json.dumps(receipt, sort_keys=True)
    b = json.dumps(make_receipt(), sort_keys=True)
    assert a == b


def test_manifest_round_trips_through_run_config():
    receipt = make_receipt()
    config = RunConfig(**receipt["manifest"])
    again = run_simulation(config).receipt
    assert again["receipt_hash"] == receipt["receipt_hash"]


def _rehash(receipt):
    receipt["receipt_hash"] = blake3_hex(
        canonical_json({k: v for k, v in receipt.items() if k != "receipt_hash"})
    )
    return receipt


def test_missing_final_block_is_reported_not_a_traceback():
    receipt = copy.deepcopy(make_receipt())
    del receipt["final"]
    _rehash(receipt)
    result = verify_receipt_data(receipt, reproduce=True)
    assert not result.ok
    assert any("final" in p for p in result.problems)


def test_tampered_summary_fails_reproduction_even_when_rehashed():
    receipt = copy.deepcopy(make_receipt())
    receipt["final"]["summary"]["mean_output"] += 1.0
    _rehash(receipt)
    result = verify_receipt_data(receipt, reproduce=True)
    assert not result.ok
    assert result.reproduced is False
    assert any("summary" in p for p in result.problems)
