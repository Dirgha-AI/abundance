import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import type { Hex, TypedDataDefinition } from 'viem';
import type { WalletSigner } from './agent-wallet.js';

/**
 * Encrypted-file signer (E0.2) — the CLI/dev backend behind `WalletSigner`.
 *
 * Format v1 (JSON): scrypt(passphrase, salt) → AES-256-GCM over the UTF-8
 * private key, with the auth tag stored separately. Wrong passphrase and
 * tampered ciphertext are indistinguishable by design (GCM fails closed) —
 * both surface as one error, never as partial key material.
 *
 * Scope honesty: this is a developer/CLI fallback, not custody. Production
 * paths are Turnkey (remote signer, policy next to the key) and platform
 * keystores (Android Keystore / Secure Enclave via the same interface).
 * File permissions are set 0o600 best-effort at creation.
 */

const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const MIN_PASSPHRASE_LENGTH = 12;

interface EncryptedKeyFileV1 {
  version: 1;
  kdf: 'scrypt';
  salt: Hex;
  iv: Hex;
  ciphertext: Hex;
  tag: Hex;
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, KEY_LENGTH, { N: 16384, r: 8, p: 1 });
}

function assertPassphrase(passphrase: string): void {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(
      `passphrase too short: need at least ${MIN_PASSPHRASE_LENGTH} characters for an encrypted key file`
    );
  }
}

/** Encrypt `privateKey` under `passphrase` and write the v1 JSON key file. */
export async function createEncryptedKeyFile(
  path: string,
  privateKey: Hex,
  passphrase: string
): Promise<Hex> {
  assertPassphrase(passphrase);
  const account = privateKeyToAccount(privateKey); // validates the key
  const salt = randomBytes(SALT_LENGTH);
  const iv = randomBytes(IV_LENGTH);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(privateKey, 'utf8')),
    cipher.final(),
  ]);
  const file: EncryptedKeyFileV1 = {
    version: 1,
    kdf: 'scrypt',
    salt: `0x${salt.toString('hex')}`,
    iv: `0x${iv.toString('hex')}`,
    ciphertext: `0x${ciphertext.toString('hex')}`,
    tag: `0x${cipher.getAuthTag().toString('hex')}`,
  };
  await writeFile(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  return account.address;
}

/** A `WalletSigner` backed by an encrypted key file. */
export class EncryptedFileSigner implements WalletSigner {
  readonly address: Hex;
  private readonly account: PrivateKeyAccount;

  private constructor(account: PrivateKeyAccount) {
    this.account = account;
    this.address = account.address;
  }

  /** Create a new encrypted key file and return its signer. */
  static async create(path: string, privateKey: Hex, passphrase: string): Promise<EncryptedFileSigner> {
    const address = await createEncryptedKeyFile(path, privateKey, passphrase);
    const signer = await EncryptedFileSigner.load(path, passphrase);
    if (signer.address.toLowerCase() !== address.toLowerCase()) {
      throw new Error('encrypted key file round-trip produced a different address');
    }
    return signer;
  }

  /** Decrypt a v1 key file. Wrong passphrase or tampering throws — never partial material. */
  static async load(path: string, passphrase: string): Promise<EncryptedFileSigner> {
    let parsed: EncryptedKeyFileV1;
    try {
      parsed = JSON.parse(await readFile(path, 'utf8')) as EncryptedKeyFileV1;
    } catch {
      throw new Error(`cannot read encrypted key file at ${path}`);
    }
    if (parsed.version !== 1 || parsed.kdf !== 'scrypt') {
      throw new Error(`unsupported encrypted key file version/kdf in ${path}`);
    }
    const salt = Buffer.from(parsed.salt.slice(2), 'hex');
    const iv = Buffer.from(parsed.iv.slice(2), 'hex');
    const key = deriveKey(passphrase, salt);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(Buffer.from(parsed.tag.slice(2), 'hex'));
    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([
        decipher.update(Buffer.from(parsed.ciphertext.slice(2), 'hex')),
        decipher.final(),
      ]);
    } catch {
      throw new Error('failed to decrypt key file: wrong passphrase or tampered file');
    }
    const privateKey = plaintext.toString('utf8') as Hex;
    return new EncryptedFileSigner(privateKeyToAccount(privateKey));
  }

  signTypedData(typedData: TypedDataDefinition): Promise<Hex> {
    return this.account.signTypedData(typedData);
  }
}
