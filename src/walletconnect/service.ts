/**
 * WalletConnect v2 (dApp-side) integration for Abundance Protocol 2.0.
 *
 * Abundance Bank is a dApp that connects to user wallets (MetaMask Mobile,
 * Rainbow, Rabby) for QDay Aevum (chain 44005) EIP-191 signatures. The correct
 * SDK for this is the dApp-side @walletconnect/sign-client (NOT web3wallet,
 * which is the wallet-side SDK).
 *
 * ACTIVATION REQUIREMENTS (cannot be verified without these):
 *   - A WalletConnect Cloud project ID (WALLETCONNECT_PROJECT_ID)
 *   - On-device testing with a real mobile wallet
 * Until a project ID is configured, `isConfigured()` returns false and callers
 * should fall back to the injected window.ethereum path.
 */

import SignClient from '@walletconnect/sign-client';
import { AEVUM_NETWORK } from '../bank/types.js';

export interface WalletConnectSession {
  topic: string;
  accounts: string[];
  chainId: number;
}

/** Minimal structural shape of a WalletConnect session (avoids @walletconnect/types resolution issues). */
interface WCSession {
  topic: string;
  namespaces: Record<string, { accounts?: string[] }>;
}

const AEVUM_CHAIN = `eip155:${AEVUM_NETWORK.chainId}`;

export class WalletConnectService {
  private client: InstanceType<typeof SignClient> | null = null;
  private session: WCSession | null = null;

  /** Whether a WalletConnect project ID is configured (required to activate). */
  isConfigured(): boolean {
    return Boolean(process.env.WALLETCONNECT_PROJECT_ID);
  }

  /** Initialize the dApp-side SignClient. No-op if no project ID is configured. */
  async init(): Promise<void> {
    const projectId = process.env.WALLETCONNECT_PROJECT_ID;
    if (!projectId) return; // fall back to injected wallet
    this.client = await SignClient.init({
      projectId,
      metadata: {
        name: 'Abundance Bank',
        description: 'Zero-Human Treasury & x402 Payments on QDay Aevum',
        url: 'https://abundance.bank',
        icons: ['https://abundance.bank/pwa-512x512.png'],
      },
    });
    // Restore the most recent active session if present.
    const sessions = this.client.session.getAll();
    if (sessions.length > 0) this.session = sessions[sessions.length - 1];
  }

  /**
   * Initiate a pairing. Returns the wc: URI (render as QR / deep-link) and an
   * approval promise that resolves to the established session.
   */
  async connect(): Promise<{ uri: string | undefined; approval: () => Promise<WalletConnectSession> }> {
    if (!this.client) throw new Error('WalletConnect not configured (set WALLETCONNECT_PROJECT_ID).');
    const { uri, approval } = await this.client.connect({
      requiredNamespaces: {
        eip155: {
          methods: ['personal_sign', 'eth_sendTransaction', 'wallet_switchEthereumChain'],
          chains: [AEVUM_CHAIN],
          events: ['accountsChanged', 'chainChanged'],
        },
      },
    });
    return {
      uri,
      approval: async () => {
        this.session = await approval();
        return this.toSession(this.session);
      },
    };
  }

  async disconnect(): Promise<void> {
    if (this.client && this.session) {
      await this.client.disconnect({
        topic: this.session.topic,
        reason: { code: 6000, message: 'User disconnected' },
      });
    }
    this.session = null;
  }

  getSession(): WalletConnectSession | null {
    return this.session ? this.toSession(this.session) : null;
  }

  isConnected(): boolean {
    return this.session !== null;
  }

  /** EIP-191 personal_sign for SIWE login. */
  async signMessage(params: { message: string; address: string }): Promise<string> {
    if (!this.client || !this.session) throw new Error('WalletConnect not connected.');
    const result = await this.client.request({
      topic: this.session.topic,
      chainId: AEVUM_CHAIN,
      request: { method: 'personal_sign', params: [params.message, params.address] },
    });
    return result as string;
  }

  /** eth_sendTransaction (tUSD8 transfer). */
  async sendTransaction(params: { to: string; value: string; data?: string; from: string }): Promise<string> {
    if (!this.client || !this.session) throw new Error('WalletConnect not connected.');
    const result = await this.client.request({
      topic: this.session.topic,
      chainId: AEVUM_CHAIN,
      request: {
        method: 'eth_sendTransaction',
        params: [{ to: params.to, value: params.value, from: params.from, ...(params.data ? { data: params.data } : {}) }],
      },
    });
    return result as string;
  }

  private toSession(s: WCSession): WalletConnectSession {
    const accounts: string[] = s.namespaces.eip155?.accounts ?? [];
    // accounts are "eip155:44005:0xabc"; extract the address portion
    const addresses = accounts.map((a: string) => a.split(':')[2]).filter(Boolean);
    return { topic: s.topic, accounts: addresses, chainId: AEVUM_NETWORK.chainId };
  }
}

export const walletConnectService = new WalletConnectService();
