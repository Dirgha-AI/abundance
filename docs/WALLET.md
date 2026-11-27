# Wallet layer — Android app, CLI, and the pluggable agent wallet

Where the three products meet. Dirgha does the work, LOKAHI and Arniko authorise
the action, Abundance settles the money. The wallet is the boundary that decides
whether a proposed payment is allowed to exist at all.

Every star count, license and date below was read from GitHub or npm on
2026-11-27.

---

## 1. The chain of custody, stated once

```
agent proposes work            Dirgha CLI / app / MCP tool call
        │
        ├─ action gate           LOKAHI: deterministic policy, fail-closed
        ├─ code gate             Arniko:  pre-spend scan, fail-closed
        │
        ├─ payment intent        "pay 5 tUSD8 to worker X for purpose Y"
        │
        ├─ wallet boundary       AgentWallet: caps, allowlist, expiry, EIP-712 signature
        │
        └─ settlement            Abundance: x402 / escrow / ledger, chain-aware
```

The wallet is not a convenience wrapper around a private key. It is the last
place where a bad instruction can still be turned into a refusal, and it sits in
the same process as the key so it cannot be lied to by the network.

## 2. Android: what to fork, and what to take pieces from

| Repo | Stars | License | Last push | What it gives us | Verdict |
|---|---|---|---|---|---|
| `trustwallet/wallet-core` | 3,599 | Apache-2.0 | 2026-11-27 | Cross-platform C++ signing core, 130+ chains, JNI bindings for Android | **Use as the signing engine** |
| `AlphaWallet/alpha-wallet-android` | 651 | MIT | 2026-06-28 | A whole native Java Android wallet: Keystore integration, key import paths, token UI | **Best fork base**, trim the swap/market surface |
| `cake-tech/cake_wallet` | 2,041 | MIT | 2026-11-27 | Flutter wallet, strong multi-currency UX patterns | Reference for UX, not the base |
| `BlueWallet/BlueWallet` | 3,360 | MIT | 2026-11-27 | Bitcoin-focused; Lightning and watch-only patterns | Reference for Lightning |
| `web3j/web3j` | 5,400 | Apache-2.0 (metadata says NOASSERTION) | 2026-11-26 | Java/Kotlin Ethereum client and ABI codegen | **Use for Android chain access** |
| `google/tink` | 13,527 | Apache-2.0 | 2024-04-17 | Audited crypto primitives, AEAD, envelope encryption | **Use for at-rest secrets** |
| `WalletConnect/walletconnect-monorepo` | 1,688 | Apache-2.0 (NOASSERTION) | 2026-11-26 | dApp pairing protocol | Optional, for third-party dApp connects |
| `MetaMask/metamask-mobile` | 3,087 | NOASSERTION | 2026-11-27 | Reference React Native wallet | Do not fork: huge surface, no clear license |
| `rainbow-me/rainbow` | 4,403 | **GPL-3.0** | 2026-11-26 | Polished RN wallet | **Cannot embed** in a permissive product |
| `safe-global/safe-android` | 92 | **GPL-3.0** | 2026-06-05 | Gnosis Safe mobile | **Cannot embed** |
| `eth-infinitism/account-abstraction` | 1,943 | **GPL-3.0** | 2026-01-25 | ERC-4337 reference contracts | **Cannot embed**; read it, reimplement |

The license column is the decision, not a footnote. Three of the most attractive
forks — Rainbow, Safe Android, and the canonical 4337 implementation — are GPL-3.0
and cannot go into a distributed product under this repository's Apache-2.0 terms.
`permissionless` (npm, 0.5.2, **MIT**) covers the 4337 client side without the
GPL burden.

### Recommended composition

Fork **AlphaWallet** as the shell (it is MIT, native Java, and already does
Keystore-backed key handling), replace its signing core with **Trust Wallet Core**
behind a thin JNI adapter, and use **web3j** for chain reads. Add **Tink** for
anything encrypted at rest. Strip the swap, DEX and market surfaces: every feature
you keep is a dependency an attacker can reach, and an agent wallet needs a
payment screen, not a trading terminal.

### Android security controls, and why each is non-optional

| Control | What it prevents |
|---|---|
| Android Keystore with **StrongBox** (`setIsStrongBoxBacked`) where available | Key extraction even from a rooted device with a full filesystem copy |
| `setUserAuthenticationRequired(true)` + biometric for signing above a threshold | A stolen unlocked phone paying out |
| Play Integrity attestation reported to the rails | A repackaged APK masquerading as the wallet |
| `FLAG_SECURE` on key-bearing screens | Screenshot/screen-record exfiltration |
| No seed export in the default build; export behind re-auth and a delay | The most common real-world loss: a phished seed phrase |

Our repository already documents an Android implementation with StrongBox,
BiometricPrompt, Play Integrity and `FLAG_SECURE` in `android/`. It has **never
been compiled** — there is no Android SDK on the build machine — so treat that
code as a design, not a working app.

## 3. What is built here: the pluggable agent wallet

`src/wallet/agent-wallet.ts` is the piece both the CLI and the Android app plug
into. It is deliberately small and dependency-free beyond `viem`.

```ts
const wallet = new AgentWallet({
  signer,                    // Android Keystore | encrypted file | hot key | KMS
  limits: {                  // drawn from the entity policy, never chosen by the agent
    chainId: 8453,
    token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    maxPerPaymentMicro: 10_000_000n,
    dailyLimitMicro: 25_000_000n,
    allowlistedPayees: [workerAddress],
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  },
});

const auth = await wallet.authorize({ payee, amountMicro: 5_000_000n, purpose: 'gpu rental' });
// Abundance re-verifies before settling:
const check = await verifyPaymentAuthorization(auth, { chainId: 8453, token });
```

Properties, each pinned by a test:

- **Caps are enforced in the key-holding process**, so a compromised agent cannot
  exceed them by lying to the server. The server re-checks the same caps — defence
  in depth, not trust.
- **`authorize` throws** rather than returning a refusal, so a caller that forgets
  to inspect a result cannot accidentally spend.
- **Budget is only consumed after a signature exists**, so a locked keystore does
  not silently eat the day's allowance.
- **EIP-712 with chain id, nonce, deadline and purpose hash**, so an authorization
  cannot be replayed on another chain, twice, or after it expires.
- **The verifier is independent of the wallet**: the rails check a signature
  produced by an app they did not run, on a key they do not hold.
- **Tampering fails**: change the amount and the recovered signer no longer
  matches the payer.

## 4. Plugging Abundance into someone else's app

Three surfaces, in increasing order of integration depth:

1. **Signature only.** Your app keeps its own wallet; it produces an `AgentWallet`
   authorization with `verifyPaymentAuthorization` in your test suite. Nothing from
   this repo runs in your process.
2. **In-process wallet.** Embed `AgentWallet` and supply a `WalletSigner` — Keystore
   on Android, KMS on a server. You get the caps and the typed data for free.
3. **Full rails.** Point at the Abundance HTTP API (`/api/bank/*`, `/api/x402/*`)
   with a scoped bearer token. Entity scoping in the middleware means a token bound
   to `entityId=X` cannot act on `entityId=Y`, whatever the wallet signs.

## 5. Threat model — what this does and does not stop

| Threat | Covered | How |
|---|---|---|
| Compromised agent tries to overspend | Yes | Caps enforced before signing; server re-checks |
| Replay of a signed payment | Yes | Chain id + nonce + deadline inside the signature |
| Cross-chain replay | Yes | Chain id is in the EIP-712 domain |
| Tampering with the amount in transit | Yes | Amount is signed |
| Stolen device | Partly | Depends on the signer: StrongBox + biometric, not a plain file |
| Malicious scanner, silent approval | Yes | Arniko gate is fail-closed (`tests/security/arniko-gate.test.ts`) |
| Bridge or SDK supply-chain compromise | Covered only if you avoid SDKs | See [`CROSSCHAIN.md`](./CROSSCHAIN.md): transport untrusted, verification local |
| Compromised RPC returning false receipts | **No** | A lying RPC can mislead verification today; a second independent RPC per chain and comparing receipts is the mitigation, not yet built |
| Compromised signing key | **No** | Nothing above the signer can help once the key is gone; that is what MPC/2-of-3 is for, and it is still simulated here |

That last row is the honest gap in the current architecture, and the reason
custody refuses to claim production readiness.

## 6. What is built versus planned

**Built and tested (17 tests):** `AgentWallet` policy enforcement, EIP-712
authorization, independent verification, purpose hashing, pluggable signers.

**Planned, in dependency order:** CLI wiring (`dirgha wallet`), the Android app on
the AlphaWallet base with Trust Wallet Core behind StrongBox, second-RPC receipt
cross-checks, and real threshold custody to replace the simulated Lit client.
