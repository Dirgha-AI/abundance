# Zodiac Roles v2.1.1 (vendored)

These files are an unmodified copy of the `packages/evm/contracts` tree from
[`zodiaceco/zodiac-modifier-roles-v2`](https://github.com/zodiaceco/zodiac-modifier-roles-v2)
at commit `4df666333f6844a3cb023dc422eddf6b594b8e8e` (`packages/evm/package.json`
version `2.1.1`). The package is not published to npm, so the source is vendored
rather than installed.

- Licence: LGPL-3.0-only (per-file SPDX headers are kept as upstream ships them).
- Do not edit these files: re-vendor from a newer pinned commit when upgrading.
  Roles v3 is BUSL-1.1 until 2030-03-01 and is deliberately not used.
- Solidity dependencies come from npm: `@gnosis.pm/zodiac@3.4.1`,
  `@gnosis.pm/safe-contracts@1.3.0`, `@openzeppelin/contracts-upgradeable@5.6.1`
  (remappings in `foundry.toml`).
- `WriteOnce.sol` stores condition blobs through the Zodiac singleton factory at
  `0xce0042B868300000d44A59004Da54A005ffdcf9f`. That factory exists on real
  chains; on a bare test chain the test etches its runtime code first (see
  `test/ZodiacRoles.t.sol`).

The proof that the hot path stays inside its role lives in
`test/ZodiacRoles.t.sol`.
