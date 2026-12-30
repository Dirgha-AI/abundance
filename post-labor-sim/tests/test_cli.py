"""CLI end-to-end tests: report files and receipt verification."""

import json

from postlabor_sim.cli import main


def test_cli_run_all_writes_report_and_receipts(tmp_path):
    code = main(["run", "--out", str(tmp_path), "--ticks", "12", "--seed", "3"])
    assert code == 0
    md = (tmp_path / "report.md").read_text(encoding="utf-8")
    data = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    receipts = sorted((tmp_path / "receipts").glob("*.json"))
    assert len(receipts) == 5
    assert {r.stem for r in receipts} == {"status_quo", "ubi", "uhi", "nit", "zero_rake"}
    assert "Accounting residual" in md
    assert "Max residual" in md
    assert "0.000e+00" in md
    assert len(data["results"]) == 5
    assert data["meta"]["max_residual"] == 0.0


def test_cli_run_single_regime(tmp_path):
    code = main(["run", "--regime", "ubi", "--out", str(tmp_path), "--ticks", "8"])
    assert code == 0
    receipts = sorted((tmp_path / "receipts").glob("*.json"))
    assert [r.stem for r in receipts] == ["ubi"]


def test_cli_verify_passes_for_generated_receipts(tmp_path):
    assert main(["run", "--out", str(tmp_path), "--ticks", "8"]) == 0
    paths = [str(p) for p in sorted((tmp_path / "receipts").glob("*.json"))]
    assert main(["verify", "--no-reproduce", *paths]) == 0
    assert main(["verify", *paths]) == 0


def test_cli_verify_fails_on_a_tampered_receipt(tmp_path):
    assert main(["run", "--regime", "nit", "--out", str(tmp_path), "--ticks", "8"]) == 0
    path = tmp_path / "receipts" / "nit.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["chain"][1]["payload"]["state"]["F1:money"] += 1
    path.write_text(json.dumps(data), encoding="utf-8")
    assert main(["verify", "--no-reproduce", str(path)]) == 1
