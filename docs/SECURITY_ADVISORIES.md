# Security Advisory Ledger

This document is the standing answer to "why does `npm audit` still report
advisories?" It records every advisory that `npm audit` reported on the
dependency tree, what was done about it, whether the vulnerable code is
reachable in the running daemon, and what risk remains if it is not fixed.

Audit snapshots in this file were produced with `npm audit --json` on
2026-11-27 against a tree of 1008 dependencies.

## Summary

| Severity | Before | After | Change |
|----------|--------|-------|--------|
| Critical | 8 | 0 | −8 |
| High | 5 | 2 | −3 |
| Moderate | 10 | 4 | −6 |
| Low | 0 | 0 | 0 |
| **Total** | **23** | **6** | **−17** |

All critical advisories are resolved. The two remaining highs and all four
remaining moderates share two root causes: the libp2p 2.x → 3.x migration and
the Workbox/PWA build chain. Both are analysed below.

## Bumps applied

| Package | Before | After | Reason |
|---------|--------|-------|--------|
| `ln-service` | 58.1.0 | 61.1.0 | Pulls patched `invoices`, `lightning`, `psbt`, `bitcoinjs-lib`, `tiny-secp256k1`, `@grpc/grpc-js` |
| `vitest` | 2.1.9 | 5.1.2 | `tinypool`, `@vitest/mocker`, nested `vite`, nested `esbuild` |
| `@vitest/coverage-v8` | 2.1.9 | 5.1.2 | Peer-locked to vitest 5 |
| `@types/node` | 20.19.43 | 24.19.4 | vitest 5 requires `^22 \|\| >=24`; matches the Node 24 runtime |
| `zod` | 3.25.76 | 4.6.7 | Fix target for the memory-exhaustion advisory |
| `@hono/node-server` | 1.19.19 | 2.1.11 | Path double-decode in `serveStatic` |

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

## Remaining advisories

| Package | Installed | Severity | Advisory | Exposure | Action | Why not fixed |
|---------|-----------|----------|----------|----------|--------|---------------|
| `libp2p` | 2.10.0 | High | GHSA-vrf4-mx87-p53w (reported via `@libp2p/peer-store` 11.2.7) | Runtime when the mesh is enabled | Deferred | Requires libp2p 3.x |
| `@libp2p/peer-store` | 11.2.7 | High | GHSA-vrf4-mx87-p53w (CVSS 8.2) | Runtime when the mesh is enabled | Deferred | Fixed in 12.0.24, which libp2p 2.x does not accept |
| `glob` | 11.1.0 | Moderate | GHSA-3g3m-2fjr-6pw4 (AbortSignal bypass) | Build | Accepted | `workbox-build` pins `glob@^11`; fixed only in `glob@14` |
| `minimatch` | 10.2.6 | Moderate | GHSA-g3hv-75wg-m249 (globparts amplification DoS) | Build | Accepted | Fixed in `minimatch@11.1+`; pinned by `workbox-build` |
| `workbox-build` | 7.4.1 | Moderate | via `glob` | Build | Accepted | 7.4.1 is the newest release |
| `vite-plugin-pwa` | 2.0.0 | Moderate | via `workbox-build` | Build | Accepted | 2.0.0 is the newest release; npm's "fix" is a downgrade to 1.1.0 |

## Residual risk assessment

### libp2p peer-store poisoning (2 high, one root cause)

The advisory lets an attacker store certified addresses for a peer ID it does
not control, so traffic intended for a victim peer can be steered to the
attacker. It matters wherever libp2p peers are untrusted.

It is not fixed here because the fix is `libp2p@3.5.2`, a major release that
changes the node construction and peer/transport APIs used in `src/mesh/`
(`node.ts`, `transport.ts`, `discovery.ts`, `routing.ts`, `libp2p.ts`). That
is a migration in its own right and is deliberately out of scope for a
dependency-advisory change: doing it in the same branch would mix a rewrite of
the mesh layer with a lockfile bump and make both unreviewable.

**Is accepting it defensible?** Conditionally. The exposure depends on the
deployment:

- In the default single-tenant treasury deployment, the daemon talks to
  operator-configured peers, so an attacker must already be an admitted peer
  to exploit this.
- For any deployment that dials untrusted or public peers, the risk is real
  and this should be treated as a blocking issue.

**Tracked follow-up:** migrate `src/mesh/**` to libp2p 3.x and add a test that
rejects peer records signed by a key other than the record's own peer ID. Until
then, do not deploy the mesh against untrusted peers.

### Workbox / PWA build chain (4 moderate, one root cause)

`glob` and `minimatch` are pulled in by `workbox-build` when generating the
service worker. Neither advisory is reachable from attacker input at runtime:
the globs are static patterns from the build configuration, and the daemon
never loads `workbox-build`. The AbortSignal and globparts issues concern
untrusted patterns and cancellation semantics, neither of which exists in this
build path.

`npm audit` proposes "fixing" this by downgrading `vite-plugin-pwa` to 1.1.0,
which would reintroduce older dependencies; that is a net regression and was
rejected. Forcing `glob@14` through an npm `overrides` entry was also rejected:
`workbox-build` calls `glob`'s v11 API, and a silent API mismatch would break
PWA generation with no test coverage to catch it.

**Is accepting it defensible?** Yes. These are build-time-only packages with
no untrusted input, they are absent from the shipped runtime, and the
alternatives are strictly worse. Revisit when `workbox-build` releases a
version with a patched `glob`.

## Verification

```
$ npm audit --json | jq '.metadata.vulnerabilities'
before: {"critical":8,"high":5,"moderate":10,"low":0,"total":23}
after:  {"critical":0,"high":2,"moderate":4,"low":0,"total":6}

$ npx tsc --noEmit
exit 0

$ npx vitest run --maxWorkers=1
Test Files  19 passed (19)
     Tests  268 passed (268)
```

Note that vitest 5 removed the `--minWorkers` CLI flag. Use
`--maxWorkers=1`, which already bounds the run to a single worker; on
memory-constrained machines that is the flag that matters.

## Maintenance

Re-run `npm audit --json` before each release and add any new advisory to the
table above with the same fields. An advisory may only be accepted with a
written reachability argument; "it is only a dev dependency" is not sufficient
on its own, because dev dependencies still execute on developer machines and in
CI.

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
`@grpc/grpc-js` and `tinypool`. This section reproduces the list with
`npm audit` and the OSV API, records what was fixed, and gives reachability for
everything left. It supersedes the snapshot at the top of this document, which
predates several of these dependency trees.

### Measured counts

`npm audit --json` against `package-lock.json`, 2026-12-02:

| Severity | Before | After | Change |
|----------|--------|-------|--------|
| Critical | 2 | 1 | −1 |
| High | 12 | 12 | 0 |
| Moderate | 12 | 12 | 0 |
| Low | 12 | 12 | 0 |
| **Total** | **38** | **37** | **−1** |

Per-tool counts differ, so the external "3 critical / 10 high" does not map
one-to-one onto npm's package-level numbers. The named packages resolve as
follows:

- `cross-spawn` — critical, present in both lockfiles. Fixed.
- `bitcoinjs-lib`, `@grpc/grpc-js`, `tinypool` — flagged from the stale
  `bun.lock` only. Not present at those versions in `package-lock.json`; the
  versions npm installs (`bitcoinjs-lib@6.1.10`, `@grpc/grpc-js@1.14.7`) score
  clean against OSV, and `tinypool` is not installed. Fixed by regenerating
  `bun.lock`.
- `protobufjs` — critical, present in `package-lock.json` only. Not fixed;
  reachability below.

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

### Remaining advisories and reachability

| Package | Installed | Sev | Advisory | Reachable? | What would fix it |
|---------|-----------|-----|----------|-----------|-------------------|
| `protobufjs` (nested) | 8.0.0 | Critical | GHSA-xq3m-2v4x-88gg (RCE) + 5 high + 6 moderate | Opt-in runtime | `@opentelemetry/exporter-trace-otlp-http` → 0.301.2, or override `protobufjs` ≥ 8.6.6 |
| `ws` | 8.21.0 / 8.18.0 | High | GHSA-96hv-2xvq-fx4p, GHSA-37g9-w4hg-h9qr (+ moderate GHSA-58qx-3vcg-4xpx) | Opt-in runtime | `ws` ≥ 8.23.0 via an ethers/viem release or an override |
| `@libp2p/peer-store` | 11.2.7 | High | GHSA-vrf4-mx87-p53w | Runtime when the mesh is enabled | libp2p 3.x (see above) |
| `@opentelemetry/otlp-transformer`, `@opentelemetry/core` | 0.209.0 | High / Mod | via `protobufjs`; GHSA-8988-4f7v-96qf | Opt-in runtime | same OTel bump |
| `viem` and its dependents (`@x402/*`, `@safe-global/protocol-kit`, `@turnkey/*`) | 2.58.8 | High | all "via `ws`" | Opt-in runtime | resolved when `ws` is fixed |
| `ethers` | 6.17.0 | High | via `ws` and the dev-only `@ethersproject/*` 5.x chain | Opt-in runtime / dev | `ws` fix; dev chain is never shipped |
| `glob`, `minimatch`, `workbox-build`, `vite-plugin-pwa` | — | Moderate | build chain | Build | unchanged from the section above |
| `elliptic` | — | Low | GHSA-848j-6mx2-7j84 | dev/build | not on any runtime path |

**`protobufjs` (the one remaining critical).** It is nested under
`@opentelemetry/otlp-transformer@0.209.0` ← `@opentelemetry/exporter-trace-otlp-http@0.209.0`.
The whole OTLP pipeline is gated on `OTEL_EXPORTER_OTLP_ENDPOINT` in
`src/observability/otel.ts` and returns early when it is unset, which is the
case for the shipped `docker-compose.yml` — so the vulnerable code is not
loaded on the default path. Even with tracing enabled, the exporter *serialises*
pre-generated protobuf and never parses attacker-supplied `.proto` descriptors
or protobuf payloads, so the code-generation/RCE advisories have no input path
here and the DoS advisories need attacker-controlled descriptors this codebase
does not ingest. The 0.301.2 bump is a large OpenTelemetry jump with no test
coverage for tracing; an `overrides` pin to `protobufjs@8.6.6` is same-major but
unverified against 0.209.0. Both were left out deliberately, consistent with the
`glob@14` decision above.

**`ws`.** It is only loaded by a WebSocket transport. The daemon uses HTTP(S)
JSON-RPC (`QDAY_AEVUM_RPC_URL`) and libp2p carries its own transports, so `ws`
is off the default path — the advisories (memory-exhaustion and uninitialised
memory in the WebSocket framing layer) require an actual `ws://`/`wss://`
connection to an adversarial peer.

### Verification for this round

```
$ npm ci --no-audit --no-fund          # exit 0
$ npm audit --json | jq .metadata.vulnerabilities
before: {"critical":2,"high":12,"moderate":12,"low":12,"total":38}
after:  {"critical":1,"high":12,"moderate":12,"low":12,"total":37}
$ npm run lint                         # typecheck (app + web), exit 0
$ npx vitest run                       # see result below
$ git diff --stat
 package-lock.json | 46 +-
 bun.lock          | 968 +-
 docs/SECURITY_ADVISORIES.md
 Dockerfile
```

## Audit round - 2026-12-03: reachability triage (T-183)

This round does not accept an advisory because a scanner printed it. Each
remaining high is checked against the code path that would have to run, and the
one that is genuinely reachable by a peer is gated off by default.

`npm audit --json` against `package-lock.json`, 2026-12-03:

| Severity | Before | After | Change |
|----------|--------|-------|--------|
| Critical | 0 | 0 | 0 |
| High | 11 | 2 | -9 |
| Moderate | 13 | 12 | -1 |
| Low | 12 | 15 | +3 |
| **Total** | **36** | **29** | **-7** |

The nine high advisories that disappeared are all one root: `ws`. The two left
are `libp2p` and its `@libp2p/peer-store`. The low/moderate churn is the
`npm install` that applied the override; none of those packages is on a runtime
path. No `npm audit fix --force` was run; its proposed "fix" for several of
these is a downgrade to `viem@0.2.1` or `ethers@5.8.0`.

### Per-advisory verdict

| Advisory (as npm reports it) | Vulnerable path | Reachable here? | Action |
|------------------------------|-----------------|-----------------|--------|
| `ws` (GHSA-58qx-3vcg-4xpx, GHSA-96hv-2xvq-fx4p, GHSA-37g9-w4hg-h9qr) | WebSocket framing: uninitialised memory disclosure, memory-exhaustion DoS from fragments / automatic pongs | **No.** A `ws://` / `wss://` connection is required. Every RPC client in the tree constructs viem's `http()` transport (`src/payments/x402-v2.ts:341,552,628`, `src/payments/onchain-verifier.ts:164,178`, `src/erc8004/client.ts:57`, `src/account-abstraction/smart-account.ts:69`, `src/manufacturing/*.ts`). `rg "webSocket|ws://|wss://" src web/src` has no runtime match. | **Fixed anyway, same-major.** Nested `overrides` pin `ws@8.23.1` under `viem`, `ethers`, `isows` and `@ethersproject/providers`. WalletConnect keeps `ws@7`, which is outside the affected range. |
| `viem` | via `ws` | **No** - same argument: only `http()` is constructed. | Cleared by the `ws` override. |
| `@x402/*` (`core`, `evm`, `hono`, `extensions`) | via `viem` -> `ws` | **No** - x402 settlement uses `http(resolveRpcUrl(...))` and the HTTP client, not WebSocket. | Cleared by the `ws` override. |
| `@turnkey/*` (`sdk-server`, `wallet-stamper`) | via `viem` -> `ws` | **No** - the Turnkey signer is an optional custody adapter and uses HTTP RPC. | Cleared by the `ws` override. |
| `@safe-global/protocol-kit` | via `viem` -> `ws` | **No** - Safe proposals are signed locally and broadcast over HTTP RPC. | Cleared by the `ws` override. |
| `ethers` | via `ws`, plus the dev-only `@ethersproject/*@5` chain | **No** - no Wallet/WebSocketProvider is constructed; the 5.x chain is installed for Solidity sources only. | Cleared by the `ws` override. |
| `@libp2p/peer-store` / `libp2p` (GHSA-vrf4-mx87-p53w) | Peer store accepts attacker-signed `PeerRecord`s for a victim peer ID and stores attacker-certified addresses | **Only when the mesh is enabled.** It needs a libp2p connection to a malicious peer. Since this round the mesh is **opt-in**: `src/daemon/mesh-gate.ts` requires `BUCKY_MESH_ENABLED=true` (or `1`), and the default is off. The shipped image exposes only `:3000` (`Dockerfile`, `docker-compose.yml`), the mesh port is not published, and no bootstrap peers are configured by default. | **Not fixed; not forced.** The fix is `libp2p@3.5.3` / `@libp2p/peer-store@12.0.24`, a coordinated major bump across `@libp2p/tcp`, `bootstrap`, `identify`, `mdns`, `@chainsafe/libp2p-noise`, `-yamux` and `-gossipsub`. Forcing it for a path that is off by default would trade a known, gated risk for an untested transport stack. |

### Why the mesh gate is a real change, not a doc comment

`tests/daemon/mesh-gate.test.ts` fails if `isMeshEnabled({})` becomes true, if
`false`/empty/`yes`/`TRUE` enables it, or if `true`/`1` stops enabling it. A
`docker run` with no `BUCKY_MESH_ENABLED` logs
`Mesh disabled (set BUCKY_MESH_ENABLED=true to join the libp2p mesh)` and never
loads libp2p; a run with `BUCKY_MESH_ENABLED=true` still boots the mesh through
the dynamic import (T-185). The HTTP API and `/health` are identical in both.

### Verification for this round

```
$ npx tsc --noEmit                      # exit 0
$ npm run build                         # exit 0, dist/cli/abundance.js + dist/mcp/server.js emitted
$ node dist/cli/abundance.js --help     # lists serve, mcp, health, status
$ node dist/mcp/server.js --help        # prints MCP usage, exit 0
$ npx vitest run tests/cli tests/mcp tests/daemon/mesh-gate.test.ts
  Test Files  4 passed (4)
       Tests  25 passed (25)
$ npm audit --json
  before: {"critical":0,"high":11,"moderate":13,"low":12,"total":36}
  after:  {"critical":0,"high":2,"moderate":12,"low":15,"total":29}
```
