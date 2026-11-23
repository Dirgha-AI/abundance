# Abundance Protocol 2.0 — Changelog

All notable changes to Abundance Protocol 2.0 are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased] — Abundance Protocol 2.0

### Added

#### Security & Authentication
- **Institutional Login Page** — Dedicated sign-in page with three authentication modes:
  - QDay Aevum Wallet (SIWE): EIP-191 single-use nonce, zero-gas cryptographic signature verification
  - Sponsoring Member Credentials: First-run claim form with server-side scrypt hashing and automatic setup lock
  - Sandbox Evaluation Mode: One-click demo entry with scoped `sandbox_operator` token
- **Server-enforced session authentication**: Bearer tokens held strictly in memory (never `localStorage`/`sessionStorage`), server-verified on all `/api/bank/*` routes
- **Sign-out revocation**: Token revocation server-side via JTI revocation set
- **scrypt password hashing**: Random 16-byte salt, 64-byte key derivation
- **Constant-time comparison**: `timingSafeEqual` for all password and signature comparisons
- **Single-use nonce**: Wallet challenges consumed immediately on verification to prevent replay attacks
- **`ABUNDANCE_ADMIN_PASSWORD` / `ABUNDANCE_ADMIN_EMAIL`**: Environment variable precedence for operator credentials

#### PWA & Android Path A (Trusted Web Activity)
- **Web App Manifest**: `short_name: "Abundance"`, `display: standalone`, theme/background colors
- **PWA Icons**: 192×192, 512×512, maskable-512×512, 180×180 iOS touch icon
- **Workbox Service Worker**: Caches UI assets, bypasses live `/api/*` treasury routes
- **PWA Install Button**: "Install App" button with iOS Add-to-Home-Screen walkthrough dialog
- **Offline Status Banner**: Displays when offline, indicates cached interface mode
- **Digital Asset Links**: `/.well-known/assetlinks.json` template for TWA domain verification
- **Bubblewrap TWA Manifest**: `twa-manifest.json` for Google Play .aab packaging
- **WalletConnect v2**: Replaced injected `window.ethereum` with WalletConnect v2 client for Android deep-linking into MetaMask Mobile, Rainbow, Rabby

#### Smart Contracts & On-Chain Policy
- **AbundanceTreasuryEscrow.sol**: 70/20/10 split (worker/protocol/treasury), per-tx cap, daily cap with day-boundary reset, kill switch, payee allowlist, nonReentrant guard, `onlySponsorOrManager` access control
- **ERC-4337 Smart Accounts**: Session keys with max-per-tx, daily rolling limit, expiry timestamp, approved target contracts; Safe/Kernel multisig support for sponsoring member
- **Paymaster**: Gas sponsorship so robots pay fees in stablecoins only
- **Foundry Invariant Fuzzing**: `test/AbundanceTreasuryEscrow.t.sol` — reentrancy, access control, cap enforcement, kill switch, zero-address, deadline, split conservation tests

#### Durable Ledger & Audit Storage
- **PostgreSQL Double-Entry Ledger**: `ledger_accounts`, `ledger_entries` (UNIQUE idempotency keys), `ledger_transactions`, `entity_policies` tables
- **Hash-Chained Audit Log**: `audit_events` table with `prev_hash` → `row_hash` SHA-256 chain; `audit_chain_integrity` verification view
- **WORM Streaming Hook**: `streamAuditToWorm()` for S3 Object Lock / GCS Bucket Lock export
- **Row-level tenant isolation**: All queries filtered by `entity_id`
- **Optimistic concurrency**: Account version counter for concurrent write safety

#### x402 Hardened Payment Verification
- **On-chain tx finality**: `eth_getTransactionReceipt` verification before HTTP 200 OK
- **ERC-20 Transfer log matching**: Verifies `from`/`to`/`value` against tUSD8 contract
- **paymentId non-reuse**: Each payment ID settles exactly once
- **`aevum_live` mode**: Requires real on-chain txHash; sandbox mode retains synthetic hash for backward compatibility

#### Enterprise Identity, Compliance & Operations
- **OIDC / SAML SSO**: Keycloak / Casdoor / Logto integration with Okta, Google Workspace
- **WebAuthn Passkeys**: Registration and authentication flow (replaces passwords where possible)
- **RBAC (4 roles)**: Viewer, Fleet Operator, Treasury Approver, Sponsoring Member with granular permissions
- **Rate Limiting**: Per-identifier rate limits with configurable windows and block durations
- **WAF**: SQL injection, path traversal, XSS, bot/user-agent detection and blocking
- **KYB/KYC Onboarding**: Entity incorporation with sanctions screening
- **Sanctions Screening**: Chainalysis / TRM integration with risk scoring
- **SOC 2 Type II Logging**: Immutable audit events streamable to WORM object storage

#### Android Path B (Native Kotlin / Jetpack Compose)
- **Android Keystore / StrongBox**: Hardware-backed key custody for operator signing keys and MPC shares
- **BiometricPrompt**: Fingerprint/face confirmation before kill-switch disarm, spend-cap raise, escrow release
- **Play Integrity API**: Device attestation blocking rooted/tampered devices and emulators
- **TLS Certificate Pinning**: OkHttp CertificatePinner for transport hardening
- **FLAG_SECURE**: Blocks screenshots/screen recording on sensitive approval screens
- **Firebase Cloud Messaging**: Push alerts for spend cap triggers and Kill Switch events

### Changed
- **`src/bank/engine.ts`**: `settleX402Payment`, `createEscrowJob`, `runPayrollCycle`, `incorporateEntity`, `updateEntityPolicy`, `fulfillBounty` now write to durable PostgreSQL double-entry ledger (fire-and-forget, in-memory fallback when `DATABASE_URL` unset)
- **`src/bank/engine.ts`**: `settleX402Payment` now performs on-chain receipt verification in `aevum_live` mode; rejects duplicate `paymentId`
- **`src/bank/engine.ts`**: `updateEntityPolicy` kill switch changes require 2-of-3 MPC custody approval (not direct execution)
- **`src/routes/bank.ts`**: Added WAF, CORS, CSRF middleware on all routes; rate limiting on auth routes; API key validation and scope checking on `/api/bank/*`; enterprise session upgrade from bank session
- **`.env.example`**: Added `QDAY_AEVUM_RPC_URL`, `QDAY_AEVUM_RPC_URL`, `LIT_API_KEY`, `LIT_HUB_URL`, `CHAINALYSIS_API_KEY`, `TRM_API_KEY`

### Removed
- **Synthetic `makeSyntheticTxHash`**: Replaced with real `viem` receipt verification in `aevum_live` mode (synthetic retained for sandbox mode)

### Fixed
- **Session nonce replay**: Nonce consumed immediately on wallet signature verification
- **Session token revocation**: JTI-based revocation on sign-out
- **Double-entry imbalance**: Conservation enforced (credits must equal debits)
- **WalletConnect v1 → v2**: Replaced deprecated injected `window.ethereum` with WalletConnect v2 client

### Security
- **CORS**: Strict allowlist, no origin reflection, no wildcard with credentials
- **CSRF**: Double-submit cookie pattern on all state-changing endpoints
- **WAF**: SQL injection, path traversal, XSS, bot/user-agent blocking
- **Rate Limiting**: Per-identifier with configurable windows; block duration on exceed
- **Certificate Pinning**: OkHttp `CertificatePinner` for MITM protection
- **Android Keystore / StrongBox**: Hardware-backed key storage (non-exportable keys)
- **FLAG_SECURE**: Blocks screenshots/screen recording on sensitive screens

---

[1.0.0] — 2026-11-23

### Added
- Initial project setup with governance and standards (CLA, CODE_OF_CONDUCT, CONTRIBUTING, LICENSE, NOTICE, SECURITY, SUPPORT)
- Vite + React + Tailwind CSS frontend
- Hono HTTP server with health/status endpoints
- libp2p mesh node with gossipsub, discovery, routing
- Distributed LLM inference adapter (mesh-llm)
- Commit-reveal consensus engine
- Lightning payments (Strike + LND) + HODL invoices
- DAO governance: proposals, voting, quorum, timelock
- Code registry: AST deduplication, semantic similarity
- Firecracker microVM sandbox
- Autonomous task agents (DAO, Security, Treasury, Routing)
- Consensus verifier + threat modeling
- Per-node reputation scoring
- SQLite peer store

---

## Upgrading

See [UPGRADING.md](UPGRADING.md) for migration instructions between versions.

## Security

See [SECURITY.md](SECURITY.md) for our security disclosure policy.

## License

Apache License 2.0 — see [LICENSE](LICENSE) for details.

---

*Abundance Protocol 2.0 — Zero-Human Treasury for Autonomous AI Companies and Robotics Fleets*
