<div align="center">

# Abundance Protocol 2.0

**Decentralized compute and labor network. Rent GPUs, run agents, settle on Bitcoin.**
**Abundance Bank — Zero-Human Treasury for Autonomous AI Companies and Robotics Fleets**

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](./LICENSE)
[![Sponsor](https://img.shields.io/badge/sponsor-%E2%99%A1-ec4899?style=flat-square)](https://dirgha.ai/contribute)

</div>

---

## What it does

Abundance Protocol is a peer-to-peer network for compute and work. Anyone with a GPU can rent it out, anyone running agents can find capacity, and settlement happens on Bitcoin Lightning — escrowed until the work is verified. No central operator. No platform tax. Anyone can join.

Open-source. Self-hostable. Part of the [Dirgha AI OS](https://github.com/Dirgha-AI/Rama-I-Dirgha-AI-OS).

## Protocol Layers

| Layer | What it delivers |
|-------|------------------|
| **Mesh** | libp2p node discovery, gossipsub routing, p2p inference job dispatch |
| **Inference** | Distributed LLM inference across heterogeneous GPU/CPU nodes |
| **Payments** | Lightning HODL invoices — payment escrowed until work is verified |
| **Consensus** | Commit-reveal consensus for task verification and dispute resolution |
| **DAO** | On-chain governance — proposals, voting, quorum, timelock execution |
| **Code Registry** | AST-level semantic deduplication of registered code blocks |
| **VM Isolation** | Firecracker microVM sandbox for untrusted compute tasks |
| **Reputation** | Per-node reputation scoring based on verified work history |

## Abundance Bank — Zero-Human Treasury (2.0)

Built on top of the Abundance Protocol, Abundance Bank is a dedicated institutional treasury platform for autonomous AI companies and robotics fleets on QDay Aevum (Chain ID 44005).

### Institutional Login & Multi-Mode Authentication

| Mode | Description |
|------|-------------|
| **SIWE Wallet** | Sign In with QDay Aevum Wallet — requests a single-use expiring nonce from the server, signs an EIP-191 message with zero gas, verifies the cryptographic signature on the backend before issuing a session token |
| **Sponsoring Member Credentials** | First-run Claim Sponsoring Member Access form; hashes the password on the server with scrypt and locks setup automatically; `ABUNDANCE_ADMIN_PASSWORD` in Settings → Secrets takes precedence |
| **Sandbox Evaluation Mode** | One-click demo entry that authenticates through the backend with a scoped `sandbox_operator` token; Sign Out button revokes tokens server-side |

### Android-Ready PWA Foundation

- Standalone Web App Manifest (`short_name: "Abundance"`)
- Workbox service worker (caching UI assets while bypassing live `/api/*` treasury routes)
- Full 192×192, 512×512, padded maskable Android icons, 180×180 iOS touch icon
- In-app Install App button and offline status banner
- `/.well-known/assetlinks.json` template for Google Play TWA deployment
- WalletConnect v2 for Android deep-linking into MetaMask Mobile, Rainbow, Rabby

### Verified Safeguards

- Protected treasury reads and mutations enforce server-verified `Authorization: Bearer` tokens held strictly in memory (never written to `localStorage` or `sessionStorage`)
- Operator passwords hashed on the server with scrypt and checked in constant time
- Wallet logins enforce single-use nonces to prevent replay
- Static PWA assets served through an allowlisted path-confined handler

### Treasury Features

| Feature | Description |
|---------|-------------|
| **70/20/10 Compute Escrow** | 70% worker · 20% protocol · 10% treasury split with exact 6-decimal conservation |
| **Emergency Kill Switch** | Instant treasury freeze; 2-of-3 MPC multisig for sponsoring member |
| **x402 Payments** | Genuine HTTP 402 Payment Required machine-to-machine commerce with on-chain finality verification |
| **Autonomous Payroll** | Recurring schedules with policy evaluation (kill switch, caps, solvency, trust) |
| **Delaware AIC Incorporation** | Zero-human entity formation with charter ID, sponsoring member, wind-down beneficiary |
| **Entity Policy Controls** | Per-tx caps, daily spend limits, payee allowlists, treasury deposits |

## Source Tree

```
src/
├── bank/                 # Abundance Bank treasury engine + auth
├── server/               # Hono HTTP server + routes
├── mesh/                 # libp2p node, gossipsub, discovery, routing
├── mesh-llm/             # Distributed inference adapter + peer selection
├── consensus/            # Commit-reveal consensus engine
├── payments/             # Lightning (Strike + LND) + HODL invoices
├── dao/                  # DAO governance: modules, persistence, schema
├── governance/           # Proposal lifecycle + voting engine
├── tasks/                # Task dispatch, verification, security pipeline
├── code-registry/        # AST dedup + semantic similarity
├── code/                 # Parser, chunker, registry
├── vm/                   # Firecracker microVM orchestration
├── sandbox/              # Sandbox manager + jailer
├── agents/               # Autonomous task agents
├── audit/                # Consensus verifier + threat modeling
├── reputation/           # Per-node reputation scoring
├── db/                   # SQLite peer store + PostgreSQL ledger migrations
├── config/               # Node configuration
├── middleware/           # Request middleware (auth, security)
├── routes/               # HTTP route handlers
├── services/             # Shared service initialization
├── types/                # Shared TypeScript types
├── utils/                # Utilities (crypto, hash, timing)
├── security/             # CSRF protection, CORS security
├── identity/             # OIDC/SAML SSO, WebAuthn passkeys, RBAC
├── account-abstraction/  # ERC-4337 smart accounts + session keys
├── mpc/                  # Lit Protocol MPC threshold signing
├── custody/              # 2-of-3 multisig custody for kill switch
└── compliance/           # Rate limiting, WAF, KYB/KYC, sanctions, SOC 2 logging
```

## How payments work

Abundance uses Lightning HODL invoices to escrow payment until work is verified:

```
1. Client creates HODL invoice (payment locked by hash preimage)
2. Node does the work
3. ConsensusEngine verifies output (commit-reveal)
4. Preimage revealed → payment settles
5. 70% to worker · 20% to protocol · 10% to treasury
```

If consensus fails or the node doesn't deliver, the HODL invoice expires and
the client gets their sats back. No intermediary holds funds.

## x402 Machine-to-Machine Payments

Abundance Bank implements genuine HTTP 402 Payment Required for autonomous machine commerce:

```
1. Client requests resource → HTTP 402 Payment Required + challenge
2. Client settles with X-PAYMENT proof header → HTTP 200 OK + machine payload
3. Server verifies on-chain tx receipt (eth_getTransactionReceipt)
4. Server verifies ERC-20 Transfer log match (from, to, value)
5. Server verifies paymentId non-reuse
```

## Quick start

```bash
# Install
npm install @dirgha/abundance-protocol

# Environment
export BUCKY_NODE_ID=my-node
export BUCKY_PORT=3002
export BOOTSTRAP_PEERS=                    # optional: comma-separated multiaddrs

# Abundance Bank Operator Authentication
export ABUNDANCE_ADMIN_EMAIL=treasury@company.ai
export ABUNDANCE_ADMIN_PASSWORD=strong-password

# QDay Aevum RPC (required for aevum_live on-chain finality)
export QDAY_AEVUM_RPC_URL=https://rpc-test.qday.info

# Lit Protocol MPC (required for 2-of-3 custody)
export LIT_API_KEY=your-lit-api-key
export LIT_HUB_URL=https://cayenne.litprotocol.io

# Sanctions screening (optional)
export CHAINALYSIS_API_KEY=your-chainalysis-key
export TRM_API_KEY=your-trm-key

# Database (optional — uses in-memory fallback if unset)
export DATABASE_URL=postgres://user:pass@host:5432/db

# Start the daemon
npx tsx src/daemon/index.ts
```

## Programmatic API

```typescript
import { BuckyNode } from '@dirgha/abundance-protocol/mesh/node';
import { MeshLLMAdapter } from '@dirgha/abundance-protocol/mesh-llm/adapter';
import { LightningService } from '@dirgha/abundance-protocol/payments/lightning/service';

const node = new BuckyNode({
  nodeId: 'my-node',
  listenPort: 3002,
  bootstrapPeers: [],
  stakeAmount: 0,
  capabilities: {
    cpu: { cores: 8, model: 'x86_64' },
    memory: 16384,
    storage: 0,
    bandwidth: 0,
    gpu: { model: 'RTX 4090', vram: 24 },
  },
  lightning: { type: 'strike' },
});

await node.start();
console.log('Node ID:', node.getNodeId());
```

## Configuration

```bash
# Node identity
BUCKY_NODE_ID=my-unique-node-id    # default: random string
BUCKY_PORT=3002                    # libp2p listen port (default 3002)
BUCKY_STAKE_AMOUNT=0               # sats staked (for future slashing)

# Bootstrap
BOOTSTRAP_PEERS=                   # comma-separated multiaddrs

# Lightning
LND_SOCKET=localhost:10009
LND_MACAROON=<hex>
LND_CERT=<path-to-tls.cert>        # optional
# Strike (alternative)
STRIKE_API_KEY=<key>

# Database (optional — defaults to SQLite; PostgreSQL for production)
DATABASE_URL=postgres://user:pass@host:5432/db

# VM isolation
FIRECRACKER_SOCKET=/var/run/firecracker.sock
FIRECRACKER_KERNEL=/opt/abundance/vmlinux
FIRECRACKER_ROOTFS=/opt/abundance/rootfs.ext4
MAX_VMS=4

# Abundance Bank Operator Authentication
ABUNDANCE_ADMIN_EMAIL=treasury@company.ai
ABUNDANCE_ADMIN_PASSWORD=strong-password

# QDay Aevum RPC (for aevum_live on-chain finality)
QDAY_AEVUM_RPC_URL=https://rpc-test.qday.info

# MPC Custody (Lit Protocol)
LIT_API_KEY=your-lit-api-key
LIT_HUB_URL=https://cayenne.litprotocol.io

# Sanctions Screening
CHAINALYSIS_API_KEY=your-chainalysis-key
TRM_API_KEY=your-trm-key
```

## Development

```bash
git clone https://github.com/salikshah/abundance-2.0.git
cd abundance-2.0
npm install

npm run typecheck    # 0 errors
npm test             # vitest
npm run dev          # tsx watch src/daemon/index.ts
npm run build        # vite build && tsc
```

## Contributing

Read [`CONTRIBUTING.md`](./CONTRIBUTING.md). New subsystem adapters (storage
backends, alternative payment rails, new VM runtimes) are especially welcome.

The pattern:
1. Implement the relevant interface from `src/types/index.ts`
2. Wire into `src/services/core.ts`
3. Add a test in `tests/` that stubs external dependencies

## Sister projects in the Dirgha AI OS

This repo is one of several products under the [Dirgha AI OS](https://github.com/Dirgha-AI/Rama-I-Dirgha-AI-OS) umbrella. Each repo stands on its own; together they compose a full stack for builders.

| Repo | What it does | License |
|------|-------------|---------|
| [`Rama-I-Dirgha-AI-OS`](https://github.com/Dirgha-AI/Rama-I-Dirgha-AI-OS) | Vision & roadmap for our agentic, sovereign AI operating system. | Apache-2.0 |
| [`dirgha-code`](https://github.com/Dirgha-AI/dirgha-code) | AI coding agent for your terminal. Your keys, your machine, any model. | FSL-1.1-MIT |
| [`writer-studio`](https://github.com/Dirgha-AI/writer-studio) | Long-form writing studio — science, fiction, screenplays, research. | Apache-2.0 |
| [`creator-studio`](https://github.com/Dirgha-AI/creator-studio) | Creator workspace — agents for production, posting, monetization. | Apache-2.0 |
| [`arniko`](https://github.com/Dirgha-AI/arniko) | AI security scanner. Every tool, one unified report. | Apache-2.0 |
| [`abundance-protocol`](https://github.com/Dirgha-AI/abundance-protocol) | Decentralized compute and labor network. | Apache-2.0 |

Visit the umbrella org at [github.com/Dirgha-AI](https://github.com/Dirgha-AI) or the product site at [dirgha.ai](https://dirgha.ai).

## License

**Apache License 2.0** — free for any use: personal, commercial, research, hosted, redistributed. Run nodes, fork the protocol, build a competing network. Full text in [`LICENSE`](./LICENSE).

**Dirgha LLC owns the “Dirgha” name, logo, and product family** as registered trademarks. The code is open — the brand isn't. Forks of this repository must rename the product and remove Dirgha branding before distribution. Reasonable nominative use (“a fork of Abundance Protocol”) is fine.

See [`LICENSE`](./LICENSE) for the full legal text. Related documents:

- [`SECURITY.md`](./SECURITY.md) — vulnerability disclosure policy.
- [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) — Contributor Covenant 2.1.
- [`SUPPORT.md`](./SUPPORT.md) — where to ask for help.
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — how to send a PR.
- [`CHANGELOG.md`](./CHANGELOG.md) — changelog for all releases.

## Contribute

- **Code** — fork, branch, PR against `main`. Recipes in [`CONTRIBUTING.md`](./CONTRIBUTING.md).
- **Bugs** — file an issue using the [bug template](https://github.com/salikshah/abundance-2.0/issues/new?template=bug.md).
- **Features** — file an issue using the [feature template](https://github.com/salikshah/abundance-2.0/issues/new?template=feature.md).
- **Questions** — open a [Discussion](https://github.com/salikshah/abundance-2.0/discussions) rather than an issue.
- **Security** — email `security@dirgha.ai`. Do NOT file a public issue for vulnerabilities.
- **Sponsor** — [dirgha.ai/contribute](https://dirgha.ai/contribute) · Lightning, GitHub Sponsors, OpenCollective.
- **First-time contributor?** Your first PR will ask you to sign the CLA (see [`CLA.md`](./CLA.md)). Small doc fixes don't need one.

## Links

| | |
|---|---|
| Website | [https://dirgha.ai/abundance-protocol](https://dirgha.ai/abundance-protocol) |
| Repository | [github.com/salikshah/abundance-2.0](https://github.com/salikshah/abundance-2.0) |
| Issues | [github.com/salikshah/abundance-2.0/issues](https://github.com/salikshah/abundance-2.0/issues) |
| Discussions | [github.com/salikshah/abundance-2.0/discussions](https://github.com/salikshah/abundance-2.0/discussions) |
| Security | `security@dirgha.ai` |
| Enterprise | `enterprise@dirgha.ai` |
| Press / general | `hello@dirgha.ai` |

---

*Abundance Protocol* is part of the Dirgha OS — open-source infrastructure for builders, shipped by a small bootstrapped team.

Named after Buckminster Fuller — architect of abundance. The protocol's thesis: compute is post-scarcity if you route it right.

Built by [Dirgha LLC](https://dirgha.ai) in India. Open to the world.

Released under **Apache-2.0** · Copyright © 2026 Dirgha LLC · All third-party trademarks are property of their owners.
