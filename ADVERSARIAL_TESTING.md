# Abundance Protocol 2.0 — Adversarial Testing Plan

This document defines attack scenarios and test cases to verify that Abundance
Protocol 2.0 is resistance-hardened against real-world attacks before
mainnet deployment.

---

## 1. Smart Contract Attacks (Foundry Fuzz Tests)

### A. Reentrancy
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Reentrant `settleX402Payment` | Malicious contract calls back into `settleX402Payment` during `tusd8.transferFrom` | `nonReentrant` modifier reverts with "REENTRANCY" |
| Reentrant `lockTaskEscrow` | Re-entrant call during token lock | `nonReentrant` reverts |
| Reentrant `settleTaskEscrow` | Re-entrant call during 70/20/10 split | `nonReentrant` reverts |

### B. Access Control
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Non-sponsor sets kill switch | `randomUser` calls `setKillSwitch` | `onlySponsorOrManager` reverts with "UNAUTHORIZED" |
| Non-sponsor sets allowlist | `randomUser` calls `setPayeeAllowlist` | Reverts with "UNAUTHORIZED" |
| Non-sponsor incorporates entity | `randomUser` calls `incorporateEntity` on existing ID | Reverts with "ENTITY_EXISTS" or "UNAUTHORIZED" |

### C. Cap Enforcement
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Per-tx cap bypass | `amount > perTxCap` | `_enforcePolicyAndTrackSpend` reverts with "EXCEEDS_PER_TX_CAP" |
| Daily cap bypass | Multiple payments exceeding daily cap | Second payment reverts with "EXCEEDS_DAILY_CAP" |
| Day boundary reset | Wait past day boundary, daily spent should reset | `dailySpent` resets to 0 at new day |

### D. Zero-Address & Invalid Inputs
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Zero treasury recipient | `tusd8.transfer(address(0), ...)` | "ZERO_ADDRESS" / "ZERO_PAYEE" |
| Zero worker | `lockTaskEscrow(address(0), ...)` | "ZERO_WORKER" |
| Invalid deadline | `deadline <= block.timestamp` | "INVALID_DEADLINE" |
| Zero amount | `amount == 0` | `_enforcePolicyAndTrackSpend` reverts (amount > 0 check) |

### E. 70/20/10 Split Conservation
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Dust loss | Split for arbitrary amounts | `worker + protocol + treasury == total` exactly |
| Rounding edge cases | Amounts like 1, 333.33, 9999.99 | Exact conservation, zero dust loss |

---

## 2. Authentication & Session Attacks

### A. Session Token Attacks
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Token replay | Reuse a revoked token | `verifyBearerToken` returns null (401) |
| Token tampering | Modify HMAC signature | `constantTimeEquals` fails, returns null |
| Expired token | Token past 8-hour TTL | `expiresAt < Date.now()`, returns null |
| Missing token | No `Authorization: Bearer` header | 401 on `/api/bank/*` routes |

### B. Nonce Replay (SIWE Wallet)
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Reuse same signature | Submit same signature twice | Nonce consumed on first verify; second returns 401 |
| Expired nonce | Nonce older than 5 minutes | `expiresAt < Date.now()`, 401 |
| Invalid signature | Wrong signature for challenge | `verifyMessage` returns false, 401 |

### C. First-Run Setup Lock
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Second setup attempt | `claimFirstRunAdmin` called twice | Second call throws 409 "already configured" |
| Weak password | Password < 8 characters | 400 "Password must be at least 8 characters" |
| Invalid email | Malformed email | 400 "Enter a valid operator email address" |

### D. Password Security
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Timing attack | Compare password char-by-char | `timingSafeEqual` constant-time comparison |
| Env password precedence | `ABUNDANCE_ADMIN_PASSWORD` set | Env password takes precedence over claimed admin |
| Scrypt cost | Password hashing | `scryptSync(password, salt, 64)` — memory-hard |

---

## 3. x402 Payment Attacks

### A. PaymentId Non-Reuse
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Double spend same paymentId | Submit same `paymentId` twice | Second settle returns 403 "Payment ID already settled" |
| Replay x402 settlement | Replay settled payment | On-chain verifier rejects (receipt already consumed) |

### B. On-Chain Finality
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Fake txHash | Synthetic/invalid hash | `eth_getTransactionReceipt` returns null, 403 |
| Failed on-chain tx | `receipt.status != 'success'` | 403 "Transaction failed on-chain" |
| Wrong from/to/value | Transfer log doesn't match | 403 "No matching tUSD8 Transfer event" |
| Pending tx | txHash not yet mined | 403 "Transaction not yet mined" |

### C. aevum_live Mode
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| No txHash in live mode | `onChainTxHash` missing | 403 "On-chain txHash required for live settlement" |
| Sandbox bypass in live mode | Synthetic hash in live mode | Rejected — real receipt required |

---

## 4. Session Key Attacks (ERC-4337)

### A. Policy Violations
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Expired session key | `Date.now() > expiresAt` | `validateSessionKey` returns `allowed: false` |
| Per-tx cap exceeded | `amountMicro > maxPerTxMicro` | Rejected with "Per-Transaction Cap" |
| Daily cap exceeded | `dailySpent + amount > dailyLimit` | Rejected with "Daily Spend Cap" |
| Unapproved target | `targetContract` not in `approvedTargets` | Rejected with "Approved Target Contract" |

### B. Key Revocation
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Revoked key used | `active = false` | `getSessionKey` returns inactive, operation blocked |
| Stolen session key | Attacker has session signer key | Key scoped to per-tx/daily limits — bounded damage |

---

## 5. Mobile Security Attacks (Android Path B)

### A. Device Attestation
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Rooted device | Play Integrity returns MEETS_DEVICE_INTEGRITY = false | Treasury API requests blocked |
| Emulator | Play Integrity detects emulator | Token rejected |
| Unlocked bootloader | Integrity check fails | `X-Play-Integrity` header missing/invalid |

### B. Biometric Bypass
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Cancel biometric prompt | User taps Cancel | `onAuthenticationError` / `onAuthenticationFailed` — action blocked |
| No biometric enrolled | `canAuthenticate` returns error | Graceful fallback to passcode/ PIN |

### C. Key Extraction
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| StrongBox key extraction | App compromised, attempt to export key | `KeyStore.SecretKeyEntry` not exportable; StrongBox-backed |
| Rooted device key access | Keystore on rooted device | StrongBox prevents key extraction even with root |

### D. Screen Capture
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Screenshot on SecureScreen | `FLAG_SECURE` set | Screen capture returns black/blocked |
| Screen recording | `FLAG_SECURE` set | Recording blocked |

### E. Network
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Cleartext HTTP | `usesCleartextTraffic="false"` | Blocked by Network Security Config |
| MITM attack | Certificate pinning | `CertificatePinner` rejects untrusted cert |

---

## 6. Server-Side Attacks

### A. SQL Injection (PostgreSQL ledger)
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Idempotency key injection | Malicious `idempotency_key` | Parameterized queries — injection blocked |
| Entity ID injection | Malicious `entity_id` | Parameterized queries — tenant isolation enforced |

### B. Privilege Escalation
| Test | Attack Vector | Expected Result |
|------|-------------|-----------------|
| Viewer attempts kill switch | Role `viewer` calls `kill_switch:toggle` | `requirePermission` throws — 403 |
| Fleet operator incorporates entity | Role `fleet_operator` calls `entity:incorporate` | `requirePermission` throws — 403 |
| No auth session | Missing `enterpriseSession` | `requirePermission` returns null session — operation allowed only for backward-compat (sandbox) |

---

## 7. Test Implementation

Run Foundry fuzz tests:

```bash
cd D:\Projects\Public\abundance protocol 2.0
forge test --contracts test/AbundanceTreasuryEscrow.t.sol -vv
```

Run TypeScript adversarial tests (to be added to `tests/`):

```bash
npx vitest run tests/adversarial/
```

---

## 8. Acceptance Criteria (Before Mainnet)

- [ ] All Foundry invariant fuzz tests pass (1000+ fuzz runs)
- [ ] All session nonce replay tests return 401
- [ ] All kill-switch bypass attempts are rejected
- [ ] All per-tx/daily cap bypasses are rejected
- [ ] Play Integrity blocks rooted/emulator devices
- [ ] StrongBox keys are non-exportable
- [ ] FLAG_SECURE blocks screenshots on secure screens
- [ ] Certificate pinning blocks MITM
- [ ] RBAC blocks unauthorized role actions
