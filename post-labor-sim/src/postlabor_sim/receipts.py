"""BLAKE3 run receipts: canonical JSON digest and hash chaining.

Canonical JSON here is compact sorted-key JSON using Python's float repr
(``json.dumps(..., sort_keys=True, separators=(",", ":"), allow_nan=False)``).
It is deterministic for the values this package writes, but it is not claimed
to be RFC 8785 (JCS) compliant for arbitrary inputs.
"""

from __future__ import annotations

import json
from typing import Any

from blake3 import blake3

SCHEMA = "postlabor-sim.run-receipt/v1"
GENESIS = "0" * 64


def canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def blake3_hex(data: str | bytes) -> str:
    if isinstance(data, str):
        data = data.encode("utf-8")
    return blake3(data).hexdigest()


def chain_link(prev_hash: str, payload: dict) -> tuple[str, str]:
    """Return ``(payload_sha, link_hash)`` for one chain entry."""
    payload_sha = blake3_hex(canonical_json(payload))
    link_hash = blake3_hex(prev_hash + payload_sha)
    return payload_sha, link_hash


def build_receipt(manifest: dict, chain: list[dict], final: dict) -> dict:
    body = {
        "schema": SCHEMA,
        "engine": {"name": "post-labor-sim", "version": "0.1.0a0"},
        "manifest": manifest,
        "chain": chain,
        "final": final,
    }
    body["receipt_hash"] = blake3_hex(canonical_json(body))
    return body
