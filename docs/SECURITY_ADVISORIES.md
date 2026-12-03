# Security Advisory Ledger

This document is the standing answer to "why does `npm audit` still report
advisories?" It records every advisory that `npm audit` reports on the
dependency tree, what was done about it, whether the vulnerable code is
reachable in the running daemon, and what risk remains if it is not fixed.

The current snapshot is the **2026-12-03** round. It was produced with
`npm audit --json` against `package-lock.json` on a tree of **1,044**
dependencies. Earlier sections are kept as history; their counts are superseded
by the summary below.

## Summary - 2026-12-03

"Before" is the tree at `7d01293`, the last commit before the advisory work, with
`ws@8.21.0` and no `ws` override (measured with `npm audit --package-lock-only`
on that lockfile). "After" is this tree, with the scoped override applied.

| Severity | Before | After | Change |
|----------|--------|-------|--------|
| Critical | 0 | 0 | 0 |
| High | 12 | 2 | −10 |
| Moderate | 13 | 12 | −1 |
| Low | 12 | 15 | +3 |
| **Total** | **37** | **29** | **−8** |

The ten high advisories that disappeared are all one root: `ws`. The two that
remain are `libp2p` and its `@libp2p/peer-store`. The low count rose from 12 to
15 because deduplicating `ws` changed which packages inherit the dev-only
`elliptic` low (`ethers@5.8.0` and `@ethersproject/providers` moved from "via
`ws`" to "via `elliptic`", and `@gnosis.pm/zodiac` became visible under them);
no package newly entered the tree.

Production-only dependency tree (`npm audit --omit=dev --json`):

| Severity | Count |
|----------|-------|
| Critical | 0 |
| High | 2 |
| Moderate | 8 |
| Low | 0 |
| **Total** | **10** |

Those ten are exactly the libp2p pair and the eight OpenTelemetry packages
below. The build chain and the `ethers@5` dev chain are not in a production
install.

## Bumps applied before this round

| Package | Before | After | Reason |
|---------|--------|-------|--------|
| `ln-service` | 58.1.0 | 61.1.0 | Pulls patched `invoices`, `lightning`, `psbt`, `bitcoinjs-lib`, `tiny-secp256k1`, `@grpc/grpc-js` |
| `vitest` | 2.1.9 | 5.1.2 | `tinypool`, `@vitest/mocker`, nested `vite`, nested `esbuild` |
| `@vitest/coverage-v8` | 2.1.9 | 5.1.2 | Peer-locked to vitest 5 |
| `@types/node` | 20.19.43 | 24.19.4 | vitest 5 requires `^22 \|\| >=24`; matches the Node 24 runtime |
| `zod` | 3.25.76 | 4.6.7 | Fix target for the memory-exhaustion advisory |
| `@hono/node-server` | 1.19.19 | 2.1.11 | Path double-decode in `serveStatic` |
| `cross-spawn` | 7.0.6 | 7.1.2 | GHSA-ghv9-86vm-4v8m — command injection when spawning batch files on Windows |
| `protobufjs` (under OTel) | 8.0.0 | 8.8.1 | GHSA-xq3m-2v4x-88gg and its high/moderate dependants |

`vite` (8.3.8) and `vite-plugin-pwa` (2.0.0) were already at the newest
published versions; the advisories naming them came from older copies nested
inside `vitest@2` and from their own build dependencies.

## Resolved advisories

Exposure is graded as **runtime** (shipped code the daemon executes),
**opt-in runtime** (runtime code only active when a feature is configured),
**dev** (test runner) or **build** (PWA/service-worker generation).

| Package | Was | Now | Severity | Advisory | Exposure | Action | Residual risk |
|---------|-----|-----|----------|----------|----------|--------|---------------|
| `ln-service` | 58.1.0 | 61.1.0 | Critical | GHSA via `invoices`, `lightning` | Opt-in runtime | Bumped to 61.1.0 | None |
| `lightning` | 11.1.0 | 14.1.0 | Critical | GHSA via `@grpc/grpc-js`, `invoices`, `psbt` | Opt-in runtime | Bumped transitively | None |
| `invoices` | 6.3.2 | 6.3.6 | Critical | GHSA via `bitcoinjs-lib`, `tiny-secp256k1` | Opt-in runtime | Bumped transitively | None |
| `psbt` | 6.0.2 | 8.0.0 | Critical | GHSA via `bitcoinjs-lib` | Opt-in runtime | Bumped transitively | None |
| `bitcoinjs-lib` | 6.1.7 | 6.1.10 | Critical | GHSA-8vv3-6qpc-gpw6 (merkle node duplication) | Opt-in runtime | Bumped transitively | None |
| `tiny-secp256k1` | 2.2.4 | 2.2.5 | Moderate | GHSA-hj9c-qx2w-g7mh (stale buffer accepts invalid infinity tweak) | Opt-in runtime | Bumped transitively | None |
| `@grpc/grpc-js` | 1.14.4 | 1.14.7 | High | GHSA-5375-pq7m-f5r2, GHSA-99f4-grh7-6pcq, GHSA-m9gg-hp2v-232j, GHSA-f596-whhp-79r4 | Opt-in runtime | Bumped transitively | None |
| `vitest` | 2.1.9 | 5.1.2 | Critical | GHSA-5xrq-8626-4rwp (CVSS 9.8), GHSA-82fw-gwwq-j7x9 | Dev | Bumped to 5.1.2 | None |
| `tinypool` | 2.1.1 | removed | Critical | GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr (prototype pollution → RCE) | Dev | Dropped with vitest 2 | None |
| `@vitest/mocker` | 2.1.9 | 5.1.2 | Moderate | GHSA-qxg6-89mg-rqv8, GHSA-82fw-gwwq-j7x9 | Dev | Bumped with vitest 5 | None |
| `vite` (nested) | 5.x/6.x | 8.3.8 | High | GHSA-4w7w-66w2-5vf9, GHSA-v6wh-96g9-6wx3, GHSA-698v-4r3x-3vcv, GHSA-r825-w8mm-5pxw, GHSA-587h-7wmj-h5pm, GHSA-9jrq-w75r-8gcw, GHSA-rq7h-c2jc-7f22, GHSA-fx2h-pf6j-xcff | Build | Nested copy dropped with vitest 5 | None |
| `esbuild` (nested) | ≤0.24.2 | 0.28.2 | Moderate | GHSA-67mh-4wv8-2f99 (dev server cross-origin read) | Build | Nested copy dropped with vitest 5 | None |
| `zod` | 3.25.76 | 4.6.7 | High | GHSA-mrhx-c7xc-m3w5 (memory exhaustion on oversized constrained collections) | Runtime | Bumped to 4.6.7 | None |
| `@hono/node-server` | 1.19.19 | 2.1.11 | Moderate | GHSA-rmxm-3fg6-px4f (`serveStatic` double-decodes request path) | Runtime | Bumped to 2.1.11 | None; `serveStatic` is not used (only `serve`) |
| `cross-spawn` | 7.0.6 | 7.1.2 | Critical | GHSA-ghv9-86vm-4v8m (Windows batch-file command injection) | Dev/build | `npm audit fix` | None |
| `protobufjs` (under OTel) | 8.0.0 | 8.8.1 | Critical | GHSA-xq3m-2v4x-88gg + 5 high + 6 moderate | Opt-in runtime | `overrides` pin to `^8.8.1` | None; the exporter only serialises, never parses attacker descriptors |
| `ws` | 8.21.0 / 8.18.0 | 8.23.1 | High | GHSA-58qx-3vcg-4xpx, GHSA-96hv-2xvq-fx4p, GHSA-37g9-w4hg-h9qr | Opt-in runtime | Scoped `overrides` pin to `^8.23.1` | None; no `ws://`/`wss://` transport is constructed, and the package is out of the advisory range |

## Remaining advisories

Rows are grouped by root cause; `npm audit` reports one row per package, which is
why the package count is higher than the root-cause count.

| Package(s) | Installed | Severity | Advisory | Exposure | Action | Why not fixed |
|------------|-----------|----------|----------|----------|--------|---------------|
| `libp2p` | 2.10.0 | High | GHSA-vrf4-mx87-p53w (CVSS 8.2) | Runtime only when the mesh is enabled; the mesh is opt-in and off by default | Deferred | Fixed in `libp2p@3.5.3`, a coordinated major bump |
| `@libp2p/peer-store` | 11.2.7 | High | GHSA-vrf4-mx87-p53w | Same | Deferred | Fixed in `12.0.24`, which `libp2p@2.x` does not accept |
| `@opentelemetry/core` and its dependants (`exporter-trace-otlp-http`, `otlp-exporter-base`, `otlp-transformer`, `resources`, `sdk-logs`, `sdk-metrics`, `sdk-trace-base`) | 2.3.0 / 0.209.0 | Moderate (8 packages) | GHSA-8988-4f7v-96qf — unbounded memory allocation in W3C Baggage propagation | Opt-in runtime; tracing is off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set, and no baggage propagator is installed | Deferred | Fix is the 2.8/0.302 OpenTelemetry line; the 0.209 exporter this repo pins cannot use it without a larger upgrade |
| `glob` | 11.1.0 | Moderate | GHSA-3g3m-2fjr-6pw4 (AbortSignal bypass) | Build | Accepted | `workbox-build` pins `glob@^11`; fixed only in `glob@14` |
| `minimatch` | 10.2.6 | Moderate | GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4 (globparts amplification) | Build | Accepted | Fixed in `minimatch@11.1+`; pinned by `workbox-build` |
| `workbox-build` | 7.4.1 | Moderate | via `glob` / `minimatch` | Build | Accepted | 7.4.1 is the newest release |
| `vite-plugin-pwa` | 2.0.0 | Moderate | via `workbox-build` | Build | Accepted | 2.0.0 is the newest release; npm's "fix" is a downgrade to 1.1.0 |
| `elliptic` via `@ethersproject/*` (13 packages), `ethers@5.8.0` and `@gnosis.pm/zodiac` | 6.6.1 / 5.8.0 / 3.4.1 | Low (15 packages) | GHSA-848j-6mx2-7j84 (risky cryptographic primitive) | dev/build only; the JS chain is never imported | Accepted | The chain exists only because `@gnosis.pm/zodiac` declares `ethers@^5.7.1`; this repo uses only its Solidity (`.npmrc`, `foundry.toml`, `test/ZodiacRoles.t.sol`). Fixed by `@gnosis.pm/zodiac@4`, a dev-tooling major |

## Residual risk assessment

### libp2p peer-store poisoning (2 high, one root cause)

The advisory lets an attacker store certified addresses for a peer ID it does
not control, so traffic intended for a victim peer can be steered to the
attacker. It matters wherever libp2p peers are untrusted.

It is not fixed here because the fix is `libp2p@3.5.3` /
`@libp2p/peer-store@12.0.24`, a major release that changes the node
construction and peer/transport APIs used in `src/mesh/` (`node.ts`,
`transport.ts`, `discovery.ts`, `routing.ts`, `libp2p.ts`). That is a migration
in its own right and is deliberately out of scope for a dependency-advisory
change: doing it in the same branch would mix a rewrite of the mesh layer with a
lockfile bump and make both unreviewable.

**Is accepting it defensible?** Conditionally. The exposure depends on the
deployment:

- The mesh is now **opt-in**. `src/daemon/mesh-gate.ts` requires
  `BUCKY_MESH_ENABLED=true` (or `1`); unset or any other value leaves the mesh
  offline and never loads libp2p. `tests/daemon/mesh-gate.test.ts` fails if that
  default changes.
- The shipped image publishes only `:3000` (`Dockerfile`, `docker-compose.yml`),
  the mesh port is not published, and no bootstrap peers are configured by
  default.
- In the default single-tenant treasury deployment the daemon talks to
  operator-configured peers, so an attacker must already be an admitted peer to
  exploit this.
- For any deployment that turns the mesh on and dials untrusted or public peers,
  the risk is real and this should be treated as a blocking issue.

**Tracked follow-up:** migrate `src/mesh/**` to libp2p 3.x and add a test that
rejects peer records signed by a key other than the record's own peer ID. Until
then, do not enable the mesh against untrusted peers.

### OpenTelemetry baggage propagation (8 moderate, one root cause)

GHSA-8988-4f7v-96qf is an unbounded-allocation bug in `@opentelemetry/core`'s
W3C Baggage handling: an oversized `baggage` header can allocate without a
bound. The vulnerable code runs only if a propagator *extracts* baggage from an
incoming request.

In this repo no propagator is installed. `src/observability/otel.ts` registers a
`BasicTracerProvider` and a batch span processor, and `src/middleware/tracing.ts`
creates spans from the Hono request; neither calls `propagation.extract`, and
there is no `@opentelemetry/instrumentation-http` package in the tree. Tracing
is also gated on `OTEL_EXPORTER_OTLP_ENDPOINT`, which is unset in the shipped
`docker-compose.yml`, so the pipeline is not even started by default.

**Is accepting it defensible?** Yes, for this dependency set. The fix is a jump
to the 2.8 / 0.302 OpenTelemetry line; forcing `@opentelemetry/core@2.8` under
the pinned `0.209` exporter is an unverified same-major mix, and the tracing
path has no test that would catch a silent break. Revisit when the exporter is
upgraded deliberately, with tracing tests alongside it.

### Workbox / PWA build chain (4 moderate, one root cause)

`glob` and `minimatch` are pulled in by `workbox-build` when generating the
service worker. Neither advisory is reachable from attacker input at runtime:
the globs are static patterns from the build configuration, and the daemon
never loads `workbox-build`. The AbortSignal and globparts issues concern
untrusted patterns and cancellation semantics, neither of which exists in this
build path.

`npm audit` proposes "fixing" this by downgrading `vite-plugin-pwa` to 1.1.0,
which would reintroduce older dependencies; that is a net regression and was
rejected. Forcing `glob@14` through an `overrides` entry was also rejected:
`workbox-build` calls `glob`'s v11 API, and a silent API mismatch would break
PWA generation with no test coverage to catch it.

**Is accepting it defensible?** Yes. These are build-time-only packages with no
untrusted input, they are absent from the shipped runtime, and the alternatives
are strictly worse. Revisit when `workbox-build` releases a version with a
patched `glob`.

### `elliptic` in the dev-only `ethers@5` chain (15 low, one root cause)

`@gnosis.pm/zodiac` is a dev dependency installed for its Solidity sources (the
Zodiac Roles proof in `test/ZodiacRoles.t.sol`). It declares `ethers@^5.7.1`,
which pulls the whole `@ethersproject/*` 5.x tree and `elliptic@6.6.1`. Nothing
in `src/` imports that chain; the runtime uses `ethers@6.17.0`. `.npmrc` records
the exclusion and `foundry.toml` maps only the Solidity path.

**Is accepting it defensible?** Yes. The advisory needs that JS to execute, and
it does not on any path this repository runs. The fix is
`@gnosis.pm/zodiac@4`, a dev-tooling major that is not required for the
contract test.

## Verification

```
$ npm audit --package-lock-only --json     # at 7d01293, pre-round lockfile
before: {"critical":0,"high":12,"moderate":13,"low":12,"total":37}

$ npm audit --json                         # this tree
after:  {"critical":0,"high":2,"moderate":12,"low":15,"total":29}

$ npm audit --omit=dev --json
prod:   {"critical":0,"high":2,"moderate":8,"low":0,"total":10}

$ node -e "console.log(require('./node_modules/ws/package.json').version)"
8.23.1

$ npm run lint                             # typecheck (app + web), exit 0
$ npm run build                            # exit 0, dist/cli/abundance.js + dist/mcp/server.js emitted
$ node dist/cli/abundance.js --help        # lists serve, mcp, health, status
$ node dist/mcp/server.js --help           # prints MCP usage, exit 0
$ npx vitest run                           # see counts below
```

Full suite (`npx vitest run`, no `DATABASE_URL`, no anvil):

```
Test Files  51 passed | 14 skipped (65)
     Tests  598 passed | 68 skipped (666)
```

The only database-backed cases that run here are the in-memory fallbacks; the
durable suites stay skipped without `DATABASE_URL`, as documented in
`AGENTS.md`.

## Maintenance

Re-run `npm audit --json` before each release and update the summary and the
remaining table. An advisory may only be accepted with a written reachability
argument; "it is only a dev dependency" is not sufficient on its own, because
dev dependencies still execute on developer machines and in CI.

The repository ships both `package-lock.json` and `bun.lock`. The npm tree is
what `npm ci` and CI install; `bun.lock` exists for contributors who use Bun and
must be regenerated (`bun install --lockfile-only`) whenever a dependency or
override changes, or scanners that read it will report versions npm no longer
installs.

## Known pre-existing defects found during this audit

These are not advisories, but they surfaced while verifying the `ln-service`
bump and are recorded so they are not lost.

1. `src/payments/lightning-v2.ts` calls `queryRoutes`, which `ln-service` has
   never exported (verified against both 58.1.0 and 61.1.0). The call is
   unreachable in practice because it sits behind a try/catch and returns an
   error result, but the route-estimation path has never worked.
2. Before this branch, `src/payments/hodl/settle.ts` and
   `src/payments/lightning/hodl.ts` called `settleInvoice`, also never
   exported, so HODL settlement silently always failed. Both call sites now
   use `settleHodlInvoice({ lnd, secret })`.
3. HODL invoice creation passed `id` (payment hash) to `createInvoice`, which
   current `ln-service` ignores; the result was an ordinary auto-settling
   invoice rather than a held one. HODL creation now passes the preimage as
   `secret`, which is the only supported way to create a held invoice.

## Audit round — 2026-12-02

A second independent scan (trivy, osv-scanner, grype, syft) reported 3 critical
and 10 high advisories and named `bitcoinjs-lib`, `cross-spawn`, `protobufjs`,
`@grpc/grpc-js` and `tinypool`. This section reproduced the list with
`npm audit` and the OSV API. Its fixed rows are history; its remaining rows were
cleared by later rounds (see below).

### Fixed in this round

| Package | Before | After | Lockfile | Advisory |
|---------|--------|-------|----------|----------|
| `cross-spawn` | 7.0.6 | 7.1.2 | `package-lock.json`, `bun.lock` | GHSA-ghv9-86vm-4v8m / CVE-2026-137199 — command injection when spawning batch files on Windows |
| `bitcoinjs-lib` | 6.1.7 | 6.1.10 | `bun.lock` | GHSA-8vv3-6qpc-gpw6 (merkle node duplication, critical) |
| `@grpc/grpc-js` | 1.14.3 | 1.14.7 | `bun.lock` | GHSA-5375-pq7m-f5r2, GHSA-99f4-grh7-6pcq, GHSA-m9gg-hp2v-232j, GHSA-f596-whhp-79r4 |
| `tinypool` | 1.1.1 | removed | `bun.lock` | GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr (prototype pollution → RCE, critical) |
| `vitest` | 2.1.9 | 5.1.2 | `bun.lock` | realigned with `package.json`; drops `tinypool` |

`cross-spawn` was applied with `npm audit fix` — no `--force`. No
`package.json` range changed; only lockfile resolutions moved.

**Why `bun.lock` mattered.** The repository ships both `package-lock.json` and a
stale `bun.lock`. The npm tree used by `npm ci`, CI and the release gates was
already patched, but `bun.lock` still pinned the pre-bump `vitest@2.1.9`,
`tinypool@1.1.1`, `bitcoinjs-lib@6.1.7`, `@grpc/grpc-js@1.14.3` and
`cross-spawn@7.0.6`. Any scanner that reads `bun.lock` therefore reports them as
live. Regenerating it (`bun install --lockfile-only`, which migrated the tree
from `package-lock.json`) removes them. Neither the build nor CI reads
`bun.lock`; it is kept only for contributors who use Bun.

### Remaining at the time, now superseded

`protobufjs@8.0.0` was cleared by the `overrides` pin to `^8.8.1` (`ceaa88d`,
T-184/T-182) and `ws@8.21.0/8.18.0` by the scoped override below. The viem,
`@x402/*`, `@turnkey/*`, `@safe-global/*` and `ethers` rows were all "via `ws`"
and disappeared with it. The only root causes carried into the current table
are libp2p, the OpenTelemetry line, the Workbox build chain and the dev-only
`ethers@5` chain.

## Audit round — 2026-12-03 (T-183, T-125)

This round fixed `ws` without a major bump and triaged what was left. Counts
and the current remaining table are in the summary at the top of this file; this
section records the decisions behind them.

`ws` is only loaded by a WebSocket transport. Every RPC client in the tree
constructs viem's `http()` transport (`src/payments/x402-v2.ts:341,552,628`,
`src/payments/onchain-verifier.ts:164,178`, `src/erc8004/client.ts:57`,
`src/account-abstraction/smart-account.ts:69`, `src/manufacturing/*.ts`). A
search for `webSocket`, `ws://` and `wss://` under `src/` and `web/src/` has no
runtime match, and libp2p carries its own transports. The advisory therefore
needed an actual `ws://`/`wss://` connection to an adversarial peer, which this
daemon never opens.

It was fixed anyway because the fix is same-major: nested `overrides` pin
`ws@^8.23.1` under `viem`, `ethers`, `isows` and `@ethersproject/providers`.
WalletConnect keeps `ws@7.5.14`, which is outside the advisory range
(`>=8.0.0 <8.23.0`). This cleared the high advisories npm attributes to `viem`,
`@x402/*`, `@turnkey/*`, `@safe-global/*` and `ethers`.

### Per-advisory verdict for the `ws` cluster

| Advisory (as npm reported it) | Vulnerable path | Reachable here? | Action |
|------------------------------|-----------------|-----------------|--------|
| `ws` (GHSA-58qx-3vcg-4xpx, GHSA-96hv-2xvq-fx4p, GHSA-37g9-w4hg-h9qr) | WebSocket framing: uninitialised memory disclosure, memory-exhaustion DoS from fragments / automatic pongs | **No.** Requires a `ws://` / `wss://` connection; every client uses `http()`. | Fixed, same-major, via scoped overrides. |
| `viem` | via `ws` | **No** — only `http()` is constructed. | Cleared by the `ws` override. |
| `@x402/*` (`core`, `evm`, `hono`, `extensions`) | via `viem` → `ws` | **No** — x402 settlement uses `http(resolveRpcUrl(...))`. | Cleared by the `ws` override. |
| `@signinwithethereum/siwe` | via `viem` → `ws` | **No** — SIWE messages are signed locally; no WebSocket transport is constructed. | Cleared by the `ws` override. |
| `@turnkey/*` (`sdk-server`, `wallet-stamper`) | via `viem` → `ws` | **No** — the Turnkey signer is an optional custody adapter and uses HTTP RPC. | Cleared by the `ws` override. |
| `@safe-global/protocol-kit` | via `viem` → `ws` | **No** — Safe proposals are signed locally and broadcast over HTTP RPC. | Cleared by the `ws` override. |
| `ethers` | via `ws` | **No** — no Wallet or WebSocketProvider is constructed. | Cleared by the `ws` override. |

### Mesh gate (T-183)

`src/daemon/index.ts` now calls `services.node.start()` only when
`isMeshEnabled()` is true. `tests/daemon/mesh-gate.test.ts` fails if
`isMeshEnabled({})` becomes true, if `false`/empty/`yes`/`TRUE` enables it, or
if `true`/`1` stops enabling it. A `docker run` with no `BUCKY_MESH_ENABLED`
logs `Mesh disabled (set BUCKY_MESH_ENABLED=true to join the libp2p mesh)` and
never loads libp2p; a run with `BUCKY_MESH_ENABLED=true` still boots the mesh
through the dynamic import (T-185). The HTTP API and `/health` are identical in
both.

### Bin and MCP surface (T-125)

`package.json` exposes `abundance` and `abundance-mcp`. `abundance serve` starts
the existing daemon, `abundance mcp` delegates to the same stdio MCP server, and
`abundance health` / `abundance status` probe a running HTTP API. The HTTP MCP
surface with OAuth 2.1 (`src/mcp/http.ts`) is unchanged. Tests drive a real MCP
client over an in-memory transport (`tests/mcp/server.test.ts`) and the CLI's
commands and probe (`tests/cli/abundance.test.ts`).
