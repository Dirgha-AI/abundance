# Abundance Protocol 2.0 — Security Checks, Signals & Practices Framework

This document defines the **non-negotiable security practices, runtime signals, and
verification checks** that must be in place before Abundance Protocol 2.0 handles
real stablecoins or enterprise treasury funds.

It is divided into four layers:
1. **Developer practices** (pre-commit, CI, code review)
2. **Runtime signals** (metrics, logs, alerts)
3. **Verification checks** (tests, fuzzing, audits)
4. **Emergency signals** (incident response triggers)

---

## 1. Developer Practices (Pre-Commit / CI)

### 1.1 Dependency Security
| Check | Tool | Frequency | Fail Condition |
|-------|------|-----------|----------------|
| Vulnerability audit | `npm audit --audit-level=moderate` | Every CI run | Any `high` or `critical` vuln |
| License compliance | `npm-license-crawler` | Every CI run | Non-Apache-compatible licenses |
| Outdated packages | `npm outdated` | Weekly | Major version lag > 12 months |
| Lockfile integrity | `npm ci` (not `npm install`) | Every CI run | Lockfile drift |

### 1.2 Secrets Detection
| Check | Tool | Frequency | Fail Condition |
|-------|------|-----------|----------------|
| Secret scanning | Pre-commit + CI secret scanner | Pre-commit + CI | Any secret detected |
| `.env` committed | Custom pre-commit hook | Pre-commit | `.env`, `.env.local`, `*.key`, `*.pem` in repo |
| Hardcoded keys | Secret-pattern rules | Pre-commit | `sk_live`, `rk_live`, `api_key=` patterns |

### 1.3 Code Quality
| Check | Tool | Frequency | Fail Condition |
|-------|------|-----------|----------------|
| Type checking | `tsc --noEmit` | Every CI run | Any type error |
| Linting | `eslint` | Every CI run | Any error |
| Prettier | `prettier --check` | Every CI run | Formatting drift |
| Test coverage | `vitest --coverage` | Every CI run | < 80% lines, < 70% branches, < 75% functions |
| Mutating testing | `stryker` | Weekly | Mutation score < 70% |

### 1.4 Smart Contract Security
| Check | Tool | Frequency | Fail Condition |
|-------|------|-----------|----------------|
| Compilation | `forge build` | Every CI run | Any compile error |
| Static analysis | `slither` | Every CI run | Any `high` or `critical` finding |
| Fuzz testing | `forge fuzz --runs 10000` | Every CI run | Any invariant violation |
| Invariant tests | `forge test --match-path test/*Invariant*` | Every CI run | Any invariant failure |

### 1.5 Pre-Commit Hooks (`.husky/pre-commit`)
```bash
npx lint-staged
npx tsc --noEmit
npx vitest run --coverage
if git diff --cached | grep -nE '(sk_live_|rk_live_|api_key=|BEGIN [A-Z ]*PRIVATE KEY)'; then echo "Secret pattern detected in staged diff" >&2; exit 1; fi
```

> Pair this staged-diff check with the repository's configured pre-commit and CI secret scanner.

---

## 2. Runtime Signals (Metrics, Logs, Alerts)

### 2.1 Structured Logging (Required Format)
Every security-relevant event must emit JSON with these fields:

```json
{
  "timestamp": "2026-11-23T08:30:00.000Z",
  "level": "warn",
  "service": "abundance-bank",
  "event_type": "auth_failure",
  "actor_type": "user",
  "actor_id": "user-123",
  "entity_id": "ent-helios-aic",
  "ip_address": "203.0.113.45",
  "risk_score": 80,
  "requires_review": true,
  "detail": "SIWE wallet login failed: nonce replay detected",
  "metadata": { "replay_attack": true, "method": "siwe_wallet" }
}
```

### 2.2 Required Metrics (Prometheus)
| Metric | Type | Labels | Alert Threshold |
|--------|------|--------|-----------------|
| `auth_failures_total` | Counter | method, outcome, risk_score | > 10 / 5min per IP |
| `rate_limit_exceeded_total` | Counter | identifier | > 5 / 1min |
| `waf_blocks_total` | Counter | reason, risk_score | > 3 / 5min |
| `kill_switch_toggles_total` | Counter | entity_id, actor | Any toggle |
| `x402_payments_blocked_total` | Counter | reason, entity_id | > 10 / 10min |
| `session_tokens_revoked_total` | Counter | reason | Any revocation |
| `mpc_operations_pending_total` | Gauge | status | > 0 for > 1hr |
| `sanctions_hits_total` | Counter | entity_id, risk_level | Any hit |
| `api_keys_revoked_total` | Counter | key_prefix | Any revocation |

### 2.3 Required Logs (SIEM-Forwardable)
| Event | Log Level | Required Fields |
|-------|-----------|-----------------|
| Login success/failure | info/warn | actor_id, ip, user_agent, method, risk_score |
| Kill switch toggle | warn | entity_id, actor_id, before/after state |
| Spend cap change | warn | entity_id, old_cap, new_cap, actor_id |
| Large transfer (>1000 tUSD8) | warn | entity_id, amount, counterparty, tx_hash |
| MPC proposal created | info | operation_id, type, required_signatures |
| MPC signature submitted | info | operation_id, signer_id, signature_count |
| Sanctions hit | critical | entity_id, risk_score, screened_by |
| Rate limit exceeded | warn | identifier, retry_after_ms |
| WAF block | warn | ip, reason, risk_score |

### 2.4 Alert Rules (PagerDuty / Opsgenie)
| Alert | Condition | Severity | Response Time |
|-------|-----------|----------|---------------|
| Kill switch engaged | `kill_switch_toggles_total > 0` | Critical | 15 min |
| Sanctions hit | `sanctions_hits_total > 0` | Critical | 15 min |
| Rate limit abuse | `auth_failures_total > 50 / 5min` | High | 30 min |
| WAF block spike | `waf_blocks_total > 10 / 5min` | High | 30 min |
| MPC operation stuck | `mpc_operations_pending_total > 0 for 1h` | High | 1 hour |
| High-value transfer | `x402_amount > 10000 tUSD8` | Medium | 1 hour |
| Session revocation burst | `session_tokens_revoked_total > 5 / 10min` | Medium | 1 hour |

---

## 3. Verification Checks (Tests & Audits)

### 3.1 Unit Tests Required (Vitest)

Every security-critical module must have tests covering:

**Authentication (`src/bank/auth.test.ts`):**
- [ ] scrypt hash comparison is constant-time (timing attack resistance)
- [ ] Wrong password rejected with 401
- [ ] First-run setup locks on second attempt (409)
- [ ] SIWE nonce is single-use (replay → 401)
- [ ] Expired nonce rejected (401)
- [ ] Invalid signature rejected (401)
- [ ] Token revocation on logout (subsequent request → 401)
- [ ] Token with tampered HMAC rejected
- [ ] Expired token rejected (8h TTL)
- [ ] Env password takes precedence over claimed admin

**Ledger (`src/db/ledger.test.ts`):**
- [ ] Double-entry: every credit matched by equal debit
- [ ] Idempotency: same idempotency key → no-op on retry
- [ ] Tenant isolation: entity A cannot read entity B's balance
- [ ] Optimistic concurrency: version counter prevents lost updates
- [ ] Hash chain integrity: recompute hashes, detect tampering
- [ ] WORM streaming: correct count returned
- [ ] PostgreSQL connection failure → graceful fallback to in-memory

**On-chain Verifier (`src/payments/onchain-verifier.test.ts`):**
- [ ] Valid receipt with matching Transfer log → verified
- [ ] Pending transaction → rejected ("not yet mined")
- [ ] Failed transaction (status != success) → rejected
- [ ] Transfer log from/to/value mismatch → rejected
- [ ] paymentId non-reuse: second verify with same ID → rejected
- [ ] Non-existent txHash → rejected ("receipt not found")
- [ ] aevum_live mode without txHash → rejected

**Session Keys (`src/account-abstraction/session-key-store.test.ts`):**
- [ ] Expired session key rejected
- [ ] Amount exceeding per-tx cap rejected
- [ ] Amount exceeding daily cap rejected
- [ ] Unapproved target contract rejected
- [ ] Inactive/revoked key rejected
- [ ] Daily spending recorded correctly
- [ ] Daily spending reset at day boundary

**Custody (`src/custody/two-of-three.test.ts`):**
- [ ] Policy requires exactly 3 signers with correct roles
- [ ] Proposal requires 2-of-3 signatures to approve
- [ ] Single signature insufficient (status stays pending)
- [ ] Double-signing by same signer rejected
- [ ] Expired proposal cannot be executed
- [ ] Non-signer cannot sign proposal
- [ ] Executed proposal cannot be re-executed
- [ ] Rejected proposal cannot be executed

**Compliance (`src/compliance/service.test.ts`):**
- [ ] Rate limit: N requests allowed, N+1 blocked
- [ ] Rate limit retry-after header correct
- [ ] WAF blocks SQL injection patterns
- [ ] WAF blocks path traversal patterns
- [ ] WAF blocks XSS patterns
- [ ] WAF blocks known bot user agents
- [ ] KYB application with sanctions match → rejected
- [ ] KYB application clean → pending/under_review
- [ ] API key creation returns plaintext key once
- [ ] API key validation: valid key → returned, invalid → null
- [ ] API key scope check: has scope → true, lacks scope → false
- [ ] API key revocation → subsequent validation fails
- [ ] SOC 2 control events recorded
- [ ] Compliance summary counts correct

**Routes (`src/routes/bank.test.ts`):**
- [ ] CSRF token required on state-changing POST
- [ ] CORS preflight returns allowed origins
- [ ] Auth required on `/api/bank/*` without session/key
- [ ] Invalid API key → 401
- [ ] API key without scope → 403
- [ ] Rate limit exceeded → 429 with Retry-After
- [ ] WAF block on SQL injection path → 403
- [ ] x402 blocked payment → compliance event logged
- [ ] x402 successful payment → compliance event logged
- [ ] Login success → auth_success event logged
- [ ] Login failure → auth_failure event logged
- [ ] SIWE nonce replay → auth_failure with replay_attack=true

### 3.2 Integration Tests Required
| Test | Description |
|------|-------------|
| PostgreSQL double-entry | Deploy test Neon/Cloud SQL, run migrations, verify data persists |
| Redis rate limiting | Replace in-memory rate limit with Redis, verify distributed limiting |
| Lit Protocol testnet | Connect to Lit cayenne testnet, execute 2-of-3 threshold sign |
| Chainalysis/TRM API | Sanction a test entity, verify screening blocks KYB |
| WalletConnect v2 | Connect to real WalletConnect relay, complete SIWE signing |
| Android TWA | Build .aab, install on test device, verify PWA launches full-screen |
| Certificate pinning | Connect with valid pinned cert → success; MITM cert → failure |

### 3.3 Smart Contract Tests (Foundry)
| Test File | Tests |
|-----------|-------|
| `test/Reentrancy.t.sol` | Reentrant `settleX402Payment`, `lockTaskEscrow`, `settleTaskEscrow` |
| `test/AccessControl.t.sol` | Non-sponsor sets kill switch, non-manager sets allowlist |
| `test/CapEnforcement.t.sol` | Per-tx cap bypass, daily cap bypass, day boundary reset |
| `test/ZeroAddress.t.sol` | Zero address for payee, worker, manager, beneficiary |
| `test/SplitConservation.t.sol` | 70/20/10 for edge amounts (0, 1, 333.33, 9999.99, max uint) |
| `test/Deadline.t.sol` | Invalid deadline (past), valid deadline (future) |
| `test/DoubleIncorporate.t.sol` | Incorporate same entity ID twice |

Run: `forge test --runs 10000` for fuzz variants.

---

## 4. Emergency Signals (Incident Response)

### 4.1 Immediate Response Triggers
| Signal | Detection | Automatic Action | Manual Action |
|--------|-----------|------------------|---------------|
| Kill switch toggled | `kill_switch_toggles_total > 0` | Page on-call engineer | Verify authorization, confirm legitimacy |
| Sanctions hit | `sanctions_hits_total > 0` | Freeze entity transactions | Legal review, law enforcement if needed |
| Large unauthorized transfer | `x402_amount > threshold AND auth_failure > 0` | Emergency kill switch | Incident response, fund recovery |
| MPC operation stuck > 1h | `mpc_operations_pending_total > 0` | Alert on-call | Manual signature collection |
| Rate limit abuse | `auth_failures_total > 100 / 5min` | Temporary IP block | Investigate source, update WAF |
| Server compromise | Multiple session revocations + unusual transfers | Full incident response | Forensics, key rotation, user notification |

### 4.2 Incident Response Playbook
1. **Detect** — Signal fires → Page on-call engineer (< 15 min)
2. **Triage** — Verify signal is real (< 30 min)
3. **Contain** — Kill switch, revoke sessions, block IPs (< 1 hour)
4. **Eradicate** — Remove attacker access, rotate keys (< 4 hours)
5. **Recover** — Restore from backup, verify integrity (< 24 hours)
6. **Post-mortem** — Document lessons learned (< 1 week)

### 4.3 Key Rotation Schedule
| Key Type | Rotation Frequency | Trigger Event |
|----------|-------------------|---------------|
| Session signing secret | Every 90 days | On any suspected compromise |
| API keys | Every 180 days | On employee offboarding |
| MPC key shares | Every 365 days | On signer compromise |
| TLS certificates | Per CA validity (90 days) | On pin change |
| WalletConnect project key | Every 180 days | On suspected abuse |

---

## 5. Definition of Done (Before Mainnet)

| Item | Criterion |
|------|-----------|
| Unit tests | ≥ 80% line coverage, ≥ 70% branch coverage |
| Integration tests | PostgreSQL + Redis + Lit testnet all passing |
| Smart contract tests | Foundry fuzz: 10,000+ runs, zero invariant violations |
| Third-party audit | Reputable firm (OpenZeppelin, Trail of Bits, Spearbit) |
| Penetration test | External firm, network + application layer |
| SOC 2 Type II | Auditor engaged, evidence collected |
| Android TWA | Published to Google Play internal track, tested on 3+ devices |
| Native Android | Compiled, signed, StrongBox + Biometric + Play Integrity verified |
| Certificate pinning | Real SPKI pins, rotation process documented |
| Backup/restore | Tested restore from WORM storage |
| Incident response | Playbook written, on-call roster established, drills conducted |

---

## 6. Immediate Next Steps (Do This Week)

1. [ ] Wire a pre-commit secret-scanning hook (starting with the staged-diff check in §1) to block staged API keys and private keys
2. [ ] Remove `--no-audit` from npm install; fix vulnerabilities
3. [ ] Add CSRF middleware to all state-changing routes
4. [ ] Add CORS configuration with explicit origins
5. [ ] Implement structured JSON logging with correlation IDs
6. [ ] Add Prometheus metrics endpoint (`/metrics`)
7. [ ] Write unit tests for all security-critical modules (see Section 3.1)
8. [ ] Install Foundry and run fuzz tests
9. [ ] Set up rate limit alerts in monitoring
10. [ ] Document incident response playbook and on-call roster
