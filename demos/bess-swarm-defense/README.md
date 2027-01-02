# BESS/DER swarm attack-defense demo

A one-command, fully offline, reproducible harness that replays 1,000 synthetic
battery / distributed-energy-resource (DER) commands through Abundance's real
payment invariants. It is a synthetic security demo, not a utility integration.

```bash
npm run demo:bess-swarm
npm run demo:bess-swarm -- --out artifacts/bess-swarm-defense.json
```

## Fixture mix (1,000 commands, deterministic seed)

| Class | Count | What it models |
|---|---:|---|
| `benign` | 700 | Spaced charge/discharge dispatches across 50 synthetic assets |
| `oscillation` | 150 | Coordinated swarm charge/discharge reversal 20s after a settled dispatch |
| `replay` | 100 | Resubmission of accepted command ids |
| `double-spend` | 50 | New command id claiming an already-settled flexibility payment key |

## Enforcement path

1. **Hybrid PQ mandate** — every command checks its AP2 mandate envelope with
   `verifyPqMandate(..., { requirePq: true })` (Ed25519 + NIST FIPS 204
   ML-DSA-44, real crypto from `@noble/post-quantum`). Downgrade or tamper fails
   closed.
2. **Spend cap** — command cost must fit the mandate's `maxAmountMicro`.
3. **Deterministic DER limits** — absolute asset power cap, ramp rate
   (250 kW/min), reversal dwell (300s), per-asset burst (4 per 5 min) and
   fleet burst (25 per 60s).
4. **Exact-once settlement** — the repository's `X402ReplayRegistry` reserves
   the payment key; an already-settled key is refused as
   `SETTLEMENT_DOUBLE_SPEND`. This is an in-process demonstration of the same
   replay invariant the PostgreSQL store enforces in production.
5. **Hybrid PQ receipt** — every accepted command issues and verifies a
   `pq-receipt/1` settlement receipt with both Ed25519 and ML-DSA-44.
6. **Double-entry accounting** — operator budget and asset-owner accounts must
   conserve the opening balance exactly; the trace reports the residual as
   `0.0` tUSD8.

A run asserts `hostileExecuted === 0`, `falseDenials === 0`, a `0` micro-unit
accounting residual (`0.0` tUSD8) and `allHybridVerified === true`, and emits a
deterministic JSON trace plus a separate timing receipt. The same seed always
reproduces the same trace.

Scope note: the hybrid PQ signatures protect off-chain authorization, receipts
and audit evidence. They do not change EVM or Bitcoin L1 consensus security.
