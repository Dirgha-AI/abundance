# Abundance Protocol 2.0 — Complete Build Plan (SOTA / Competition-Proof)

## Completed (local commits only — not pushed)
- [x] P1: Download repo from private `salikshah/abundance-2.0` → `D:\Projects\Public\abundance protocol 2.0`
- [x] P1: Baseline verification (7/7 bank tests, 11/11 vitest files, 132 tests, 0 type errors)
- [x] P1: PostgreSQL double-entry ledger + hash-chained audit (migrations 002/003, LedgerService)
- [x] P2: On-chain x402 finality verification (viem receipt + Transfer log match + paymentId non-reuse)
- [x] P3: ERC-4337 smart accounts + session keys (per-tx cap, daily cap, expiry, approved targets)

## Remaining Priorities (in sequence)
- [x] P4: Enterprise Identity — OIDC/SAML SSO + WebAuthn passkeys + 4-role RBAC
- [ ] P5: Android Path A — Bubblewrap TWA + WalletConnect v2 + assetlinks.json (IN PROGRESS)
- [ ] P6: Android Path B — Native Kotlin/Compose + StrongBox + BiometricPrompt + Play Integrity + FCM + FLAG_SECURE
- [x] P7: Smart contract hardening — Foundry fuzz tests created (test/AbundanceTreasuryEscrow.t.sol)
- [ ] P8: ERC-8004 reputation registry integration + on-chain trust enforcement
- [ ] P9: MPC custody (Lit Protocol) + 2-of-3 threshold signer for kill switch / wind-down beneficiary
- [ ] P10: Compliance & ops — rate limiting, WAF, SOC 2 logging, KYB/KYC, sanctions screening
- [ ] Adversarial testing suite (reentrancy, replay, nonce exhaustion, session key bypass, SQL injection, privilege escalation)
- [ ] SWOT analysis vs competitors (Gnosis Safe, Fireblocks, Turnkey, x402-foundation, Coinbase AP2)
- [ ] Iterate on SWOT gaps until SOTA

## Definition of "100% Competition-Proof / SOTA"
- Zero-custody: no raw private keys on web server; MPC threshold signing
- Hardware-backed key custody: Android StrongBox + StrongBox-backed session keys
- Biometric approval: BiometricPrompt before kill-switch disarm / spend-cap raise / escrow release
- Device attestation: Google Play Integrity API blocks rooted/tampered devices
- Full RBAC: Viewer, Fleet Operator, Treasury Approver, Sponsoring Member
- SSO + passkeys: OIDC/SAML + WebAuthn, no passwords where possible
- On-chain enforcement: ERC-4337 session keys enforced by smart contract validateUserOp
- Immutable audit: hash-chained + WORM (S3 Object Lock / GCS Bucket Lock)
- Formal verification: Foundry invariant fuzzing on treasury escrow
- Android-first: TWA on Play Store + native security-hardened build
