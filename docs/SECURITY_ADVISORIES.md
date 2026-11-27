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
