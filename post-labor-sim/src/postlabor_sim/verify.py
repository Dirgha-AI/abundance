"""Offline verification of a BLAKE3 run receipt.

Two checks, both fail-closed:

1. **Integrity of the recorded chain.** Every chain entry's payload hash and
   link hash are recomputed from the stored payload, the chain links are
   checked end to end, every tick residual must be <= tolerance, and the
   top-level ``receipt_hash`` must match the recomputed body.

2. **Reproducibility.** The manifest is fed back into the simulator and every
   tick's link hash, the final state and the final residual must match the
   receipt exactly. This verifies that the recorded run is the run the code
   produces from the recorded inputs; it does not make a claim about the
   economics.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .engine import RunConfig, run_simulation
from .receipts import GENESIS, SCHEMA, blake3_hex, canonical_json, chain_link
from .ledger import TOLERANCE


@dataclass
class VerifyResult:
    ok: bool
    problems: list[str] = field(default_factory=list)
    ticks: int = 0
    max_residual: float = 0.0
    reproduced: bool | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "problems": list(self.problems),
            "ticks": self.ticks,
            "max_residual": self.max_residual,
            "reproduced": self.reproduced,
        }


def verify_receipt_data(
    data: dict[str, Any], *, reproduce: bool = True, tolerance: float = TOLERANCE
) -> VerifyResult:
    problems: list[str] = []
    chain = data.get("chain")
    if data.get("schema") != SCHEMA:
        problems.append(f"unexpected schema {data.get('schema')!r}")
    if not isinstance(chain, list) or not chain:
        problems.append("chain is missing or empty")
        return VerifyResult(ok=False, problems=problems)

    prev = GENESIS
    max_residual = 0.0
    for index, entry in enumerate(chain):
        if not isinstance(entry, dict):
            problems.append(f"chain entry {index} is not an object")
            continue
        if entry.get("seq") != index:
            problems.append(f"chain entry {index} has seq {entry.get('seq')!r}")
        if entry.get("prev") != prev:
            problems.append(f"chain entry {index} prev does not link to the previous hash")
        payload = entry.get("payload")
        if not isinstance(payload, dict):
            problems.append(f"chain entry {index} has no payload")
            continue
        payload_sha, link = chain_link(prev, payload)
        if entry.get("payload_sha") != payload_sha:
            problems.append(f"chain entry {index} payload_sha mismatch")
        if entry.get("hash") != link:
            problems.append(f"chain entry {index} link hash mismatch")
        residual = payload.get("residual")
        if not isinstance(residual, dict) or "worst" not in residual:
            problems.append(f"chain entry {index} has no residual")
        else:
            value = residual["worst"]
            max_residual = max(max_residual, value)
            if value > tolerance:
                problems.append(
                    f"chain entry {index} residual {value:.3e} exceeds {tolerance:.3e}"
                )
        prev = link

    body = {k: d for k, d in data.items() if k != "receipt_hash"}
    expected_receipt_hash = blake3_hex(canonical_json(body))
    if data.get("receipt_hash") != expected_receipt_hash:
        problems.append("receipt_hash does not match the receipt body")

    final = data.get("final")
    last_state = chain[-1].get("payload", {}).get("state") if chain else None
    if not isinstance(final, dict):
        problems.append("final block is missing")
    elif final.get("state") != last_state:
        problems.append("final state does not match the last chain entry")

    reproduced: bool | None = None
    if reproduce:
        manifest = data.get("manifest")
        if not isinstance(manifest, dict):
            problems.append("manifest is missing")
            reproduced = False
        else:
            try:
                result = run_simulation(RunConfig(**manifest))
            except Exception as exc:  # noqa: BLE001 - report, never crash
                problems.append(f"reproduce failed: {exc!r}")
                reproduced = False
            else:
                reproduced = True
                if len(result.chain) != len(chain):
                    problems.append(
                        f"reproduce produced {len(result.chain)} chain entries, receipt has {len(chain)}"
                    )
                    reproduced = False
                else:
                    for index, (mine, theirs) in enumerate(zip(result.chain, chain)):
                        if not isinstance(theirs, dict) or mine["hash"] != theirs.get("hash"):
                            problems.append(f"reproduce chain hash mismatch at seq {index}")
                            reproduced = False
                            break
                if not isinstance(final, dict):
                    problems.append("cannot compare reproduction: final block is missing")
                    reproduced = False
                else:
                    for field in (
                        "state",
                        "residual",
                        "summary",
                        "balance_sheet",
                        "instrument_stocks",
                        "metrics",
                    ):
                        if result.final.get(field) != final.get(field):
                            problems.append(f"reproduce final {field} mismatch")
                            reproduced = False

    return VerifyResult(
        ok=not problems,
        problems=problems,
        ticks=max(0, len(chain) - 1),
        max_residual=max_residual,
        reproduced=reproduced,
    )


def verify_receipt_file(path: str | Path, *, reproduce: bool = True) -> VerifyResult:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    return verify_receipt_data(data, reproduce=reproduce)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="postlabor-sim-verify", description="Verify one or more BLAKE3 run receipts."
    )
    parser.add_argument("receipts", nargs="+", help="receipt JSON file(s)")
    parser.add_argument(
        "--no-reproduce",
        action="store_true",
        help="only check the recorded chain, do not re-run the simulator",
    )
    args = parser.parse_args(argv)
    exit_code = 0
    for path in args.receipts:
        result = verify_receipt_file(path, reproduce=not args.no_reproduce)
        status = "OK" if result.ok else "FAIL"
        print(
            f"{status} {path}: ticks={result.ticks} max_residual={result.max_residual:.3e} "
            f"reproduced={result.reproduced}"
        )
        for problem in result.problems:
            print(f"  - {problem}", file=sys.stderr)
        if not result.ok:
            exit_code = 1
    return exit_code


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
