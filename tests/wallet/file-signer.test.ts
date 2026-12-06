/**
 * Encrypted-file signer (E0.2) — the CLI/dev `WalletSigner` backend.
 *
 * Pins: round-trip sign/verify, wrong passphrase refuses, tampered file
 * refuses (and never yields key material), short passphrases are rejected
 * at creation, and the signer composes with `AgentWallet` policy limits
 * exactly like the plaintext `privateKeySigner` it replaces.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { verifyTypedData, type Hex } from 'viem';
import {
  AgentWallet,
  PAYMENT_TYPES,
  paymentDomain,
  type SpendLimits,
} from '../../src/wallet/agent-wallet.js';
import { EncryptedFileSigner, createEncryptedKeyFile } from '../../src/wallet/file-signer.js';

const CHAIN_ID = 8453;
const TOKEN = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as Hex;
const PAYEE = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65' as Hex;
const NOW = 1_800_000_000;
const PASSPHRASE = 'correct horse battery staple';

const dirs: string[] = [];
async function tempKeyPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'abundance-file-signer-'));
  dirs.push(dir);
  return join(dir, 'key.json');
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function limits(): SpendLimits {
  return {
    chainId: CHAIN_ID,
    token: TOKEN,
    maxPerPaymentMicro: 10_000_000n,
    dailyLimitMicro: 25_000_000n,
    allowlistedPayees: [PAYEE],
    expiresAt: NOW + 3600,
  };
}

describe('EncryptedFileSigner', () => {
  it('round-trips: created signer verifies its own EIP-712 signatures', async () => {
    const path = await tempKeyPath();
    const key = generatePrivateKey();
    const expected = privateKeyToAccount(key).address;

    const signer = await EncryptedFileSigner.create(path, key, PASSPHRASE);
    expect(signer.address).toBe(expected);

    const loaded = await EncryptedFileSigner.load(path, PASSPHRASE);
    expect(loaded.address).toBe(expected);

    const typedData = {
      domain: paymentDomain(CHAIN_ID),
      types: PAYMENT_TYPES,
      primaryType: 'Payment' as const,
      message: {
        payer: expected,
        payee: PAYEE,
        token: TOKEN,
        amountMicro: 5_000_000n,
        chainId: CHAIN_ID,
        nonce: 0n,
        deadline: NOW + 600,
        purposeHash: '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex,
      },
    };
    const signature = await loaded.signTypedData(typedData);
    await expect(verifyTypedData({ address: expected, ...typedData, signature })).resolves.toBe(true);
  });

  it('composes with AgentWallet policy limits', async () => {
    const path = await tempKeyPath();
    const key = generatePrivateKey();
    await createEncryptedKeyFile(path, key, PASSPHRASE);
    const signer = await EncryptedFileSigner.load(path, PASSPHRASE);
    const wallet = new AgentWallet({ signer, limits: limits(), now: () => NOW });

    const auth = await wallet.authorize({ payee: PAYEE, amountMicro: 5_000_000n, purpose: 'gpu rental' });
    expect(auth.signature).toMatch(/^0x[0-9a-f]{130}$/);

    await expect(
      wallet.authorize({ payee: PAYEE, amountMicro: 10_000_001n, purpose: 'over cap' })
    ).rejects.toMatchObject({ code: 'EXCEEDS_PER_PAYMENT_LIMIT' });
  });

  it('refuses wrong passphrase and tampered files without leaking key material', async () => {
    const path = await tempKeyPath();
    const key = generatePrivateKey();
    await createEncryptedKeyFile(path, key, PASSPHRASE);

    await expect(EncryptedFileSigner.load(path, 'wrong passphrase entirely')).rejects.toThrow(
      /wrong passphrase or tampered/
    );

    const raw = JSON.parse(await readFile(path, 'utf8')) as { ciphertext: string };
    raw.ciphertext = `0x${'00'.repeat(32)}`;
    await writeFile(path, JSON.stringify(raw));
    await expect(EncryptedFileSigner.load(path, PASSPHRASE)).rejects.toThrow(
      /wrong passphrase or tampered/
    );
  });

  it('rejects short passphrases at creation', async () => {
    const path = await tempKeyPath();
    await expect(createEncryptedKeyFile(path, generatePrivateKey(), 'short')).rejects.toThrow(
      /passphrase too short/
    );
  });
});
