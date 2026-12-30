"""Offline verification of an astra-exp run receipt.

Three fail-closed checks:

1. **Chain integrity.** Every entry's payload hash and link hash are recomputed
   from the stored payload, links are checked end to end, sequence numbers are
   monotone, and the worst accounting residual stays within tolerance.
2. **Run-head signature.** The signed head (BLAKE3 keyed by the run key derived
   from the seed) must match the manifest, head and summary. This is a
   conformance check on a synthetic key, not a security boundary: the key is
   derived from public inputs, so anyone can re-sign a rewritten receipt. An
   externally held signing key is out of scope for the pilot.
3. **Reproducibility.** Re-running the economy from the manifest must produce
   the same head hash and the same summary.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from postlabor_sim.receipts import GENESIS, blake3_hex, canonical_json, chain_link

from .engine import AstraEconomy
from .gate import run_key, sign_head
from .params import Params

SCHEMA = "astra-exp.run-receipt/v1"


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


def verify_receipt_data(data: dict[str, Any], *, reproduce: bool = True, tolerance: float = 1e-9) -> VerifyResult:
    problems: list[str] = []
    if data.get("schema") != SCHEMA:
        problems.append(f"unexpected schema {data.get('schema')!r}")
    chain = data.get("chain")
    if not isinstance(chain, list) or not chain:
        problems.append("chain is missing or empty")
        return VerifyResult(ok=False, problems=problems)

    prev = GENESIS
    max_residual = 0.0
    for index, entry in enumerate(chain):
        if not isinstance(entry, dict):
            problems.append(f"chain entry {index} is not an object")
            continue
        if entry.get("seq") != index + 1:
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
        residual = payload.get("metrics", {}).get("residual")
        if not isinstance(residual, (int, float)):
            problems.append(f"chain entry {index} has no residual")
        else:
            max_residual = max(max_residual, float(residual))
            if residual > tolerance:
                problems.append(f"chain entry {index} residual {residual:.3e} exceeds {tolerance:.3e}")
        prev = link

    if data.get("head") != prev:
        problems.append("head does not match the last chain link")

    manifest = data.get("manifest")
    summary = data.get("summary")
    if not isinstance(manifest, dict):
        problems.append("manifest is missing")
    if not isinstance(summary, dict):
        problems.append("summary is missing")
    if isinstance(manifest, dict) and isinstance(summary, dict):
        expected_sig = sign_head(
            {"head": data.get("head"), "manifest": manifest, "summary": summary},
            run_key(manifest["seed"]),
        )
        if data.get("signature") != expected_sig:
            problems.append("run-head signature mismatch")

    reproduced: bool | None = None
    if reproduce and isinstance(manifest, dict):
        try:
            params = Params(**manifest["params"]) if "params" in manifest else None
            result = AstraEconomy(
                manifest["arm"],
                manifest["adversary"],
                manifest["shock"],
                manifest["seed"],
                params,
            ).run()
        except Exception as exc:  # noqa: BLE001 - report, never crash
            problems.append(f"reproduce failed: {exc!r}")
            reproduced = False
        else:
            reproduced = True
            if result.receipt["head"] != data.get("head"):
                problems.append("reproduce head hash mismatch")
                reproduced = False
            if result.summary != summary:
                problems.append("reproduce summary mismatch")
                reproduced = False
            if len(result.receipt["chain"]) != len(chain):
                problems.append("reproduce chain length mismatch")
                reproduced = False

    return VerifyResult(
        ok=not problems,
        problems=problems,
        ticks=len(chain),
        max_residual=max_residual,
        reproduced=reproduced,
    )


def verify_receipt_file(path: str, *, reproduce: bool = True) -> VerifyResult:
    import json
    from pathlib import Path

    data = json.loads(Path(path).read_text(encoding="utf-8"))
    return verify_receipt_data(data, reproduce=reproduce)
