/**
 * WalletConnect v2 Integration for Abundance Protocol 2.0
 *
 * Uses @walletconnect/web3wallet (v2) for Android deep-linking into
 * MetaMask Mobile, Rainbow, or Rabby for QDay Aevum (chain 44005)
 * EIP-191 signatures.
 *
 * Replaces injected window.ethereum with WalletConnect v2.
 */

import { createWeb3Wallet, type IWeb3Wallet } from '@walletconnect/web3wallet';
import { AEVUM_NETWORK } from '../bank/types.js';

export interface WalletConnectSession {
  namespace: string;
  accounts: string[];
  chainId: number;
}

/**
 * WalletConnectService manages the WC v2 client lifecycle:
 *   - Connect/disconnect sessions
 *   - Request EIP-191 signatures (SIWE login)
 *   - Send transactions (tUSD8 transfers)
 */
export class WalletConnectService {
  private readonly client: IWeb3Wallet | null = null;
  private session: any | null = null;
  private onConnectCallback: ((session: WalletConnectSession) => void) | null = null;
  private onDisconnectCallback: (() => void) | null = null;

  constructor() {
    this.client = null;
  }

  /** Initialize WalletConnect v2 client. */
  async init(options: {
    onConnect: (session: WalletConnectSession) => void;
    onDisconnect: () => void;
  }): Promise<void> {
    this.onConnectCallback = options.onConnect;
    this.onDisconnectCallback = options.onDisconnect;

    try {
      this.client = await createWeb3Wallet({
        projectId: process.env.WALLETCONNECT_PROJECT_ID || 'demo',
        metadata: {
          name: 'Abundance Bank',
          description: 'Zero-Human Treasury & x402 Payments on QDay Aevum',
          url: 'https://abundance.bank',
          icons: ['https://abundance.bank/icon.svg'],
        },
      });

      this.client.on('connect', (error: any, payload: any) => {
        if (error) {
          this.onDisconnectCallback?.();
          return;
        }
        const accounts = payload.params?.[0]?.accounts || [];
        const chainId = parseChainId(payload.params?.[0]?.chainId);
        this.session = payload;
        this.onConnectCallback?.({
          namespace: 'eip155',
          accounts,
          chainId,
        });
      });

      this.client.on('disconnect', () => {
        this.session = null;
        this.onDisconnectCallback?.();
      });
    } catch {
      this.client = null;
    }
  }

  /** Connect to a wallet via WalletConnect modal. */
  async connect(): Promise<WalletConnectSession> {
    if (!this.client) {
      throw new Error('WalletConnect client not initialized');
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('WalletConnect connection timed out'));
      }, 60000);

      const handleConnect = (session: WalletConnectSession) => {
        clearTimeout(timeout);
        resolve(session);
      };

      const handleDisconnect = () => {
        clearTimeout(timeout);
        reject(new Error('WalletConnect connection cancelled'));
      };

      this.onConnectCallback = handleConnect;
      this.onDisconnectCallback = handleDisconnect;

      try {
        void this.client.connect({
          optionalChains: [`eip155:${AEVUM_NETWORK.chainId}`],
        });
      } catch (err) {
        clearTimeout(timeout);
        reject(err);
      }
    });
  }

  /** Disconnect the WalletConnect session. */
  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.disconnect();
    }
    this.session = null;
  }

  /** Get current session. */
  getSession(): WalletConnectSession | null {
    if (!this.session) return null;
    const accounts = this.session.params?.[0]?.accounts || [];
    const chainId = parseChainId(this.session.params?.[0]?.chainId);
    return {
      namespace: 'eip155',
      accounts,
      chainId,
    };
  }

  /** Check if connected. */
  isConnected(): boolean {
    return this.session !== null;
  }

  /** Request EIP-191 personal_sign for SIWE login. */
  async signMessage(params: {
    message: string;
    address: string;
  }): Promise<string> {
    if (!this.client || !this.session) {
      throw new Error('WalletConnect not connected.');
    }

    const accounts = this.session.params?.[0]?.accounts || [];
    const account = accounts.find((a: string) => a.toLowerCase() === params.address.toLowerCase());
    if (!account) {
      throw new Error('Address not found in WalletConnect session.');
    }

    const result = await this.client.request({
      chainId: `eip155:${AEVUM_NETWORK.chainId}`,
      request: {
        method: 'personal_sign',
        params: [params.message, account],
      },
    });

    return result as string;
  }

  /** Request eth_sendTransaction (tUSD8 transfer). */
  async sendTransaction(params: {
    to: string;
    value: string;
    data?: string;
    from: string;
  }): Promise<string> {
    if (!this.client || !this.session) {
      throw new Error('WalletConnect not connected.');
    }

    const txParams: any = {
      to: params.to,
      value: params.value,
      ...(params.data ? { data: params.data } : {}),
      from: params.from,
    };

    const result = await this.client.request({
      chainId: `eip155:${AEVUM_NETWORK.chainId}`,
      request: {
        method: 'eth_sendTransaction',
        params: [txParams],
      },
    });

    return result as string;
  }

  /** Switch to QDay Aevum chain (44005). */
  async switchChain(): Promise<void> {
    if (!this.client || !this.session) {
      throw new Error('WalletConnect not connected.');
    }

    await this.client.request({
      chainId: `eip155:${AEVUM_NETWORK.chainId}`,
      request: {
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: `0x${AEVUM_NETWORK.chainId.toString(16)}` }],
      },
    });
  }
}

/** Parse chainId from WalletConnect chain string (e.g., "eip155:44005"). */
function parseChainId(chain?: string): number {
  if (!chain) return 1;
  const match = chain.match(/eip155:(\d+)/);
  return match ? parseInt(match[1], 10) : 1;
}

/** Singleton WalletConnect client instance. */
export const walletConnectService = new WalletConnectService();
