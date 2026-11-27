# Abundance Protocol 2.0 — Enterprise-Grade Roadmap

> **Purpose:** Transform this repository from a localhost prototype into an enterprise-grade codebase that passes inspection by any CTO, security auditor, compliance officer, or institutional investor.

> **Read this as a plan, not a status page.** Every item below is future work unless the status table says otherwise. Current verified state lives in [`STATUS_AND_REMAINING.md`](STATUS_AND_REMAINING.md) and [`docs/RELEASE_0.2.0.md`](docs/RELEASE_0.2.0.md).

## Current state against this roadmap (2026-11-27)

| Roadmap item | State today | Evidence in the repo |
|---|---|---|
| Deployment platform (Coolify/Dokploy) | **Not adopted** | `Dockerfile` + `docker-compose.yml` exist; no Coolify/Dokploy config |
| Secrets management (Infisical) | **Not adopted** | `.env` equivalents still used; `src/security/secrets.ts` is an in-process vault |
| CI/CD (Woodpecker) | **Config only** | `.woodpecker.yml` (tsc, vitest, forge, Slither `|| true`) and `.github/workflows/ci.yml` (lint, test with Postgres service, Foundry); neither pipeline was executed for 0.2.0 |
| Observability (SigNoz / OTel) | **Not adopted** | Structured JSON logs (`src/utils/logger.ts`) and Prometheus metrics (`/metrics`); no tracing, no SigNoz |
| Static analysis (Slither/Echidna) | **Partial** | Slither is a non-blocking step in `.woodpecker.yml`; Echidna is absent; no report is archived |
| API gateway (Tyk/Traefik) | **Not adopted** | In-app rate limiting and WAF middleware only |
| Developer portal (Zudoku/Scalar) | **Not started** | Markdown docs in `docs/` only; no OpenAPI spec exists to generate from |
| SDK generation | **Not started** | — |
| Sanctions screening (yente) | **Not adopted** | Simulated screener; no provider calls |
| Real MPC custody | **Not adopted** | `src/mpc/lit-client.ts` is a simulation |
| Bug bounty / disclosure tooling | **Partial** | `SECURITY.md` has a disclosure policy and response targets; no bounty program |

---

## Philosophy: Why Integrate vs. Build?

**Abundance Protocol's core business is programmable treasury for autonomous AI companies and robotics fleets.** That means:

- **What we build:** The treasury engine, custody logic, x402 payment protocol, escrow settlement, RBAC, and compliance rules that are unique to zero-human AI companies.
- **What we integrate:** Everything else — deployment, observability, secrets, CI/CD, API docs, MPC signing, sanctions screening. These are **solved problems** where mature open-source tools already exist.

**Why this matters for enterprise inspection:**

| Inspector asks | Without integration | With integration |
|----------------|---------------------|------------------|
| "How do you deploy?" | "npm start on a laptop" | "Coolify + Docker + managed Postgres, one-command deploy" |
| "How do you monitor prod?" | "console.log" | "SigNoz with OTel traces, metrics, and alerts" |
| "Where are secrets stored?" | ".env file" | "Infisical with E2E encryption and rotation" |
| "How do you ship safely?" | "git push" | "Woodpecker CI: tsc + vitest + forge test + Slither on every PR" |
| "Is MPC real?" | "Simulation mode" | "mpcium/guardian-wallet with real threshold signatures" |
| "How do you screen sanctions?" | "Typed interface, no provider" | "OpenSanctions yente, self-hosted, 40+ lists" |
| "Where are the docs?" | "README" | "Zudoku/Scalar portal with OpenAPI + SDKs" |

**The rule:** If it's not the treasury engine, custody model, or payment protocol — integrate, don't reinvent.

---

## Phase 1: Foundation (Weeks 1–2)

### 1.1 Deployment Platform — Coolify or Dokploy

**Repo:** [`coollabsio/coolify`](https://github.com/coollabsio/coolify) (40k+ ★, MIT) or [`Dokploy/dokploy`](https://github.com/Dokploy/dokploy) (Apache 2.0)

**Why integrate (not build):**
- Building a PaaS is a company, not a feature. Coolify gives you Heroku/Vercel-quality deploys on your own VPS with managed Postgres, Redis, SSL, and rollback.
- Enterprise inspectors expect `docker-compose up` or a one-click deploy, not manual `npm install` instructions.

**What it replaces:**
- Manual server provisioning
- Hand-written nginx configs
- Certbot SSL renewal scripts

**Acceptance criteria:**
- [ ] `coolify deploy` or `docker compose up` brings up the full stack (API + Postgres + Redis)
- [ ] SSL auto-renewal configured
- [ ] Database backups scheduled
- [ ] Staging environment mirrors production

---

### 1.2 Secrets Management — Infisical

**Repo:** [`Infisical/infisical`](https://github.com/Infisical/infisical) (12k+ ★, MIT core)

**Why integrate (not build):**
- `ABUNDANCE_SESSION_SECRET`, DB URLs, MPC key shares, and API keys cannot live in `.env` files for an enterprise deployment.
- Infisical provides E2E encryption, access control, rotation, and audit logs — all self-hosted.
- Enterprise inspectors will ask: "How do you rotate the session secret without downtime?" Infisical answers that.

**What it replaces:**
- `.env` files in production
- Manual secret rotation runbooks
- Shared passwords in Slack/DM

**Acceptance criteria:**
- [ ] All production secrets stored in Infisical, injected at runtime
- [ ] `ABUNDANCE_SESSION_SECRET` rotation tested (old tokens invalidate gracefully)
- [ ] Audit log of secret access enabled
- [ ] Local dev uses Infisical dev environment, not `.env`

---

### 1.3 CI/CD Pipeline — Woodpecker CI

**Repo:** [`woodpecker-ci/woodpecker`](https://github.com/woodpecker-ci/woodpecker) (4k+ ★, Apache 2.0)

**Why integrate (not build):**
- Enterprise repos have automated gates: type-check, lint, test, security scan, build. A human running `npm test` before pushing is not a gate.
- Woodpecker is Docker-native, YAML-configured, and runs on your own infrastructure (no per-minute GitHub Actions billing).

**What it replaces:**
- Manual pre-push checklists
- "Works on my machine" deployments
- GitHub Actions minutes billing

**Pipeline stages (`.woodpecker.yml`):**
```yaml
steps:
  - name: typecheck
    image: node:20
    commands: npx tsc --noEmit
  - name: test
    image: node:20
    commands: npx vitest run
  - name: solidity
    image: ghcr.io/foundry-rs/foundry
    commands: forge test
  - name: slither
    image: trailofbits/slither
    commands: slither contracts/ --json slither-report.json
  - name: build
    image: node:20
    commands: npm run build
```

**Acceptance criteria:**
- [ ] Every PR runs typecheck + vitest + forge test + Slither
- [ ] Merge blocked on any failure
- [ ] Build artifacts stored as pipeline outputs
- [ ] Deploy to staging triggered on `main` merge

---

## Phase 2: Observability & Security (Weeks 3–4)

### 2.1 Observability Stack — SigNoz

**Repo:** [`SigNoz/signoz`](https://github.com/SigNoz/signoz) (32k+ ★, MIT core)

**Why integrate (not build):**
- An enterprise inspector asks: "Show me the trace for the last failed x402 settlement." Without distributed tracing, the answer is `grep` in logs.
- SigNoz is OpenTelemetry-native: instrument the Hono API once, get metrics, logs, and traces in one pane.
- Self-hosted with ClickHouse — no data leaves your infrastructure (critical for a treasury product).

**What it replaces:**
- `console.log` debugging
- Scattered log files across servers
- "It's slow sometimes" with no metrics

**Instrumentation points:**
- Hono middleware → OTel spans for every `/api/bank/*` request
- Postgres queries → slow query tracing
- MPC signing operations → custom spans for threshold signature collection
- x402 settlement → end-to-end trace from challenge to on-chain receipt

**Acceptance criteria:**
- [ ] Every API request produces a trace with latency, status, and entity ID
- [ ] Dashboards: request rate, error rate, p99 latency, settlement volume
- [ ] Alerts: error rate > 1%, p99 > 500ms, failed settlements > 0
- [ ] Audit logs retained per compliance policy

---

### 2.2 Smart Contract Static Analysis — Slither + Echidna

**Repos:**
- [`crytic/slither`](https://github.com/crytic/slither) (Trail of Bits, AGPL-3.0)
- [`crytic/echidna`](https://github.com/crytic/echidna) (AGPL-3.0)
- [`AuditForge-org/AuditForge`](https://github.com/AuditForge-org/AuditForge) (wrapper, MIT)

**Why integrate (not build):**
- No auditor will accept "we tested it manually" for Solidity. Slither is the industry baseline; Echidna proves invariants with fuzzing.
- Running these in CI means every PR is checked, not just the pre-audit snapshot.

**What it replaces:**
- Manual code review as the only Solidity gate
- "We'll get audited later" (too late — findings cost 10x more post-deploy)

**Acceptance criteria:**
- [ ] Slither runs on every PR, zero new high/medium findings
- [ ] Echidna invariant tests: split conservation, daily cap enforcement, kill-switch dual-control
- [ ] Slither report archived per release
- [ ] False positives documented and suppressed with justification

---

### 2.3 API Gateway — Tyk or Traefik

**Repos:**
- [`TykTechnologies/tyk`](https://github.com/TykTechnologies/tyk) (10k+ ★, MPL 2.0) — Go/Python/JS middleware
- [`traefik/traefik`](https://github.com/traefik/traefik) (65k+ ★, MIT) — container-native, auto-discovery

**Why integrate (not build):**
- Your `rateLimitMiddleware` and `wafMiddleware` are good, but a gateway adds: per-consumer quotas, IP allowlisting, request transformation, and hitless config reloads.
- Enterprise inspectors expect a gateway, not custom middleware as the only edge.

**What it replaces:**
- Custom rate-limit code as the sole traffic control
- Manual IP blocking
- No per-API-key quota tiers

**Acceptance criteria:**
- [ ] All `/api/bank/*` traffic routed through gateway
- [ ] Per-API-key rate tiers enforced at gateway (not just app)
- [ ] WAF rules managed in gateway config, version-controlled
- [ ] Hitless reload tested (config change drops zero requests)

---

## Phase 3: Product Surface (Weeks 5–6)

### 3.1 API Documentation & Developer Portal — Zudoku or Scalar

**Repos:**
- [`zuplo/zudoku`](https://github.com/zuplo/zudoku) (622 ★, MIT) — MDX + OpenAPI + auth + playground
- [`scalar/scalar`](https://github.com/scalar/scalar) (16k ★, MIT) — modern REST client + beautiful refs

**Why integrate (not build):**
- An enterprise buyer integrates via docs and SDKs, not by reading source. If the OpenAPI spec doesn't exist, the product doesn't exist for them.
- Zudoku/Scalar turn your OpenAPI spec into a live portal with authentication and API playground.

**What it replaces:**
- README as the only documentation
- "Contact us for API access" (enterprise buyers self-serve)

**Acceptance criteria:**
- [ ] OpenAPI 3.1 spec generated from Hono routes (or hand-authored and linted)
- [ ] Public developer portal with auth, playground, and code samples
- [ ] Every endpoint documented: params, responses, errors, rate limits
- [ ] Portal deployed and linked from README

---

### 3.2 SDK Generation — Perseid or OpenAPI Generator

**Repos:**
- [`meteroid-oss/perseid`](https://github.com/meteroid-oss/perseid) (MIT) — GitHub-native, no cloud
- [`openapitools/openapi-generator`](https://github.com/OpenAPITools/openapi-generator) (20k+ ★, Apache 2.0)

**Why integrate (not build):**
- Enterprise customers want `npm install @abundance/sdk` and typed clients, not raw `fetch` calls.
- Hand-writing SDKs in 5 languages is 6 months of work; generation is a CI step.

**What it replaces:**
- "Here's a curl example" as integration support
- Untyped client errors in customer code

**Acceptance criteria:**
- [ ] TypeScript SDK published (npm)
- [ ] Python SDK published (PyPI)
- [ ] SDKs regenerated on every OpenAPI spec change in CI
- [ ] Contract tests: SDK calls match live API responses

---

### 3.3 Sanctions Screening — OpenSanctions (yente)

**Repo:** [`opensanctions/yente`](https://github.com/opensanctions/yente) (1k+ ★, MIT)

**Why integrate (not build):**
- Your `SanctionsScreeningResult` type is good, but "screenedBy: 'none'" is not compliance. Enterprise inspectors (and regulators) require real screening against OFAC, UN, EU, OFSI + 40 lists.
- yente runs on-premises: customer data never leaves your infrastructure.

**What it replaces:**
- `screenedBy: 'none'` placeholder
- Manual compliance review as the only check

**Acceptance criteria:**
- [ ] yente deployed alongside the API
- [ ] Every KYB submission screened against all lists
- [ ] Screening results stored with timestamp and list versions
- [ ] `sanctions_hit` compliance event triggers review workflow

---

## Phase 4: Custody & Advanced Compliance (Weeks 7–8)

### 4.1 Real MPC Custody — mpcium or guardian-wallet

**Repos:**
- [`fystack/mpcium`](https://github.com/fystack/mpcium) (Apache 2.0) — general MPC engine
- [`AgentaOS/guardian-wallet`](https://github.com/Agentokratia/guardian-wallet) (MIT) — 2-of-3 threshold for AI agents
- [`chainapsis/oko`](https://github.com/chainapsis/ewallet) (Apache 2.0) — embedded wallet stack

**Why integrate (not build):**
- Your Lit MPC client is in "simulation mode" — signatures are collected in-memory with no real threshold cryptography. An enterprise inspector will find this in 5 minutes.
- Real MPC means the private key is never constructed in one place. guardian-wallet's 2-of-3 threshold ECDSA matches your custody model exactly.

**What it replaces:**
- `LitMPCClient` simulation mode
- In-memory signature collection
- "MPC" that is actually a single operator with extra steps

**Acceptance criteria:**
- [ ] Real threshold signatures generated (not simulation)
- [ ] Private key never exists in a single memory space
- [ ] 2-of-3 custody policy enforced cryptographically, not just in application logic
- [ ] Key rotation tested without fund migration

---

### 4.2 Bug Bounty Scope Tracking — bbscope or Huntdeck

**Repos:**
- [`sw33tLie/bbscope`](https://github.com/sw33tLie/bbscope) (MIT)
- [`mdpsec/huntdeck`](https://github.com/mdpsec/huntdeck) (MIT, one Docker container)

**Why integrate (not build):**
- An enterprise security program includes a disclosure path. Enterprise inspectors ask: "What happens when a researcher finds a bug?"
- These tools aggregate your program across HackerOne, Bugcrowd, Intigriti, YesWeHack, and Immunefi.

**What it replaces:**
- No disclosure policy
- Security@ email with no triage process

**Acceptance criteria:**
- [ ] `SECURITY.md` updated with disclosure policy and scope
- [ ] Bug bounty program listed on at least one platform
- [ ] Scope tracked and triaged via bbscope/Huntdeck
- [ ] Response SLA documented (e.g., 48h acknowledgment, 30d fix)

---

## What "Enterprise-Grade" Looks Like to an Inspector

After Phases 1–4, any inspector (CTO, auditor, investor) will find:

| Area | Before | After |
|------|--------|-------|
| **Deploy** | `npm start` | `docker compose up` or Coolify one-click |
| **Secrets** | `.env` file | Infisical with rotation and audit |
| **CI** | Local runs of tsc/vitest/forge; two CI configs, neither executed for 0.2.0 | Woodpecker: typecheck + test + Slither + build on every PR |
| **Observability** | `console.log` | SigNoz: traces, metrics, logs, alerts |
| **Contracts** | 9 Foundry tests, no third-party audit | Slither + Echidna in CI, reports archived |
| **Edge** | Custom middleware only | Tyk/Traefik gateway with per-key quotas |
| **Docs** | README | Zudoku/Scalar portal + SDKs |
| **Compliance** | `screenedBy: 'none'` | OpenSanctions yente, 40+ lists |
| **Custody** | Simulation MPC | Real threshold signatures (mpcium/guardian-wallet) |
| **Disclosure** | `SECURITY.md` policy with 24h acknowledgement target; no bounty | Bug bounty + SECURITY.md + SLA |

---

## License Notes

| Repo | License | Safe to embed? |
|------|---------|----------------|
| Coolify | MIT | ✅ Yes |
| Dokploy | Apache 2.0 | ✅ Yes |
| Infisical | MIT (core) | ✅ Yes |
| Woodpecker | Apache 2.0 | ✅ Yes |
| SigNoz | MIT (core) | ✅ Yes (enterprise SSO/RBAC is paid) |
| Tyk | MPL 2.0 | ✅ Yes (file-level copyleft, not project) |
| Traefik | MIT | ✅ Yes |
| Slither | AGPL-3.0 | ⚠️ Internal/CI only; don't embed in distributed product |
| Echidna | AGPL-3.0 | ⚠️ Internal/CI only |
| Zudoku | MIT | ✅ Yes |
| Scalar | MIT | ✅ Yes |
| Perseid | MIT | ✅ Yes |
| yente (OpenSanctions) | MIT | ✅ Yes |
| mpcium | Apache 2.0 | ✅ Yes |
| guardian-wallet | MIT | ✅ Yes |
| bbscope / Huntdeck | MIT | ✅ Yes |

**Rule:** AGPL tools (Slither, Echidna) are fine for internal CI and audit workflows. Do not embed AGPL code into the distributed product without counsel review.

---

## Execution Order (Critical Path)

```
Week 1:  Coolify + Infisical + Woodpecker (foundation)
Week 2:  SigNoz + Slither/Echidna in CI (observability + security gates)
Week 3:  Tyk/Traefik + Zudoku/Scalar + Perseid (product surface)
Week 4:  yente + mpcium/guardian-wallet + bbscope (compliance + custody)
```

Each phase builds on the previous: you can't observe what you can't deploy, and you can't generate SDKs without an OpenAPI spec from the documented API.

---

## Definition of Done

This roadmap is complete when:

- [ ] `docker compose up` (or Coolify deploy) brings up the full stack with SSL
- [ ] All secrets in Infisical, zero `.env` in production
- [ ] Every PR passes Woodpecker: tsc + vitest + forge + Slither
- [ ] SigNoz shows traces for every `/api/bank/*` request
- [ ] Slither + Echidna reports archived per release
- [ ] Public developer portal live with OpenAPI + SDKs
- [ ] Every KYB submission screened via yente
- [ ] MPC custody uses real threshold signatures (no simulation)
- [ ] `SECURITY.md` has a disclosure policy and bug bounty scope

At that point, the repo is **enterprise-grade for any inspector** — not because we built everything, but because we integrated the best open-source tools for everything that isn't our core business.