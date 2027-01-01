"""Offline verifier for Astra v2 receipts (chain, signature, reproduction)."""

from __future__ import annotations

from pathlib import Path
import json
from typing import Any

from postlabor_sim.receipts import GENESIS, chain_link

from .engine_v2 import ExtremeEconomy
from .gate import run_key, sign_head
from .params import Params
from .v2_params import V2Params
from .verify import VerifyResult

SCHEMA_V2 = "astra-exp.run-receipt/v2"


def verify_receipt_v2(data: dict[str, Any], *, reproduce: bool = True, tolerance: float = 1e-9) -> VerifyResult:
    problems: list[str] = []
    if data.get("schema") != SCHEMA_V2:
        problems.append(f"unexpected schema {data.get('schema')!r}")
    chain = data.get("chain")
    if not isinstance(chain, list) or not chain:
        problems.append("chain is missing or empty")
        return VerifyResult(ok=False, problems=problems)

    prev = GENESIS
    max_residual = 0.0
    for index, entry in enumerate(chain):
        if not isinstance(entry, dict) or entry.get("seq") != index + 1:
            problems.append(f"chain entry {index} sequence error")
            continue
        if entry.get("prev") != prev:
            problems.append(f"chain entry {index} prev does not link")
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
                problems.append(f"chain entry {index} residual {residual} exceeds {tolerance}")
        prev = link

    if data.get("head") != prev:
        problems.append("head does not match last chain link")

    manifest, summary = data.get("manifest"), data.get("summary")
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
            params = Params(**manifest["params"])
            v2p = V2Params(**manifest["v2_params"])
            result = ExtremeEconomy(
                manifest["arm"], manifest["adversary"], manifest["shock"], manifest["seed"], params, v2p=v2p
            ).run()
        except Exception as exc:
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

    return VerifyResult(ok=not problems, problems=problems, ticks=len(chain), max_residual=max_residual, reproduced=reproduced)


def verify_receipt_v2_file(path: str | Path, *, reproduce: bool = True) -> VerifyResult:
    return verify_receipt_v2(json.loads(Path(path).read_text(encoding="utf-8")), reproduce=reproduce)
