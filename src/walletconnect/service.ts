/**
 * WalletConnect v2 integration for Abundance Protocol 2.0.
 *
 * Replaces injected window.ethereum with WalletConnect v2 for Android
 * deep-linking into MetaMask Mobile, Rainbow, or Rabby for QDay Aevum
 * (chain 44005) EIP-191 signatures.
 *
 * Uses @walletconnect/client for the core client and
 * @walletconnect/web3modal for the modal UI.
 */

import {
  Client,
  type ClientOptions,
  type SessionTypes,
  type Struct,
} from '@walletconnect/client';
import { Web3Modal } from '@walletconnect/web3modal';
import { AEVUM_NETWORK } from '../bank/types.js';

export interface WalletConnectSession {
  namespace: string;
  accounts: string[];
  chainId: number;
}

export interface WalletConnectConfig {
  projectId: string; // WalletConnect Cloud project ID
  metadata: {
    name: string;
    description: string;
    url: string;
    icons: string[];
  };
  rpcUrl: string;
}

/**
 * WalletConnectService manages the WC v2 client lifecycle:
 *   - Connect/disconnect sessions
 *   - Request EIP-191 signatures (SIWE login)
 *   - Send transactions (tUSD8 transfers)
 *   - Handle chain switching to QDay Aevum (44005)
 */
export class WalletConnectService {
  private readonly config: WalletConnectConfig;
  private client: Client | null = null;
  private modal: Web3Modal | null = null;
  private session: SessionTypes.Struct | null = null;
  private onConnectCallback: ((session: WalletConnectSession) => void) | null = null;
  private onDisconnectCallback: (() => void) | null = null;

  constructor(config: WalletConnectConfig) {
    this.config = config;
  }

  /** Initialize WalletConnect client and modal. */
  init(options: {
    onConnect: (session: WalletConnectSession) => void;
    onDisconnect: () => void;
  }): void {
    const { projectId, metadata, rpcUrl } = this.config;

    const clientOptions: ClientOptions = {
      projectId,
      metadata,
    };

    this.client = new Client(clientOptions);

    // Handle session events
    this.client.on('session_connect', (session: SessionTypes.Struct) => {
      this.session = session;
      const accounts = session.namespaces.evm?.accounts ?? [];
      const chainId = parseChainId(session.namespaces.evm?.chains?.[0]);
      this.onConnectCallback?.({
        namespace: 'evm',
        accounts,
        chainId,
      });
    });

    this.client.on('session_disconnect', () => {
      this.session = null;
      this.onDisconnectCallback?.();
    });

    this.client.on('session_update', (session: SessionTypes.Struct) => {
      this.session = session;
    });

    // Initialize Web3Modal
    this.modal = new Web3Modal({
      projectId,
      mode: 'production',
      themeMode: 'dark',
      themeVariables: {
        '--w3m-accent-color': '#1F40FF',
        '--w3m-color-mode': 'dark',
      },
      rpcUrl,
      enableExplorer: true,
    });

    this.onConnectCallback = options.onConnect;
    this.onDisconnectCallback = options.onDisconnect;
  }

  /** Connect to a wallet via WalletConnect modal. */
  async connect(): Promise<WalletConnectSession> {
    if (!this.client) throw new Error('WalletConnect client not initialized');
    if (!this.modal) throw new Error('Web3Modal not initialized');

    // Subscribe to session connect via modal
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

      // Open modal
      try {
        this.modal?.open();
        // Also attempt to connect via client (for reconnect scenarios)
        this.client.connect({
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
    if (this.client && this.session) {
      await this.client.disconnect({
        reason: 600, // user requested
      });
    }
    this.session = null;
    this.modal?.close();
  }

  /** Get current session. */
  getSession(): WalletConnectSession | null {
    if (!this.session) return null;
    const accounts = this.session.namespaces.evm?.accounts ?? [];
    const chainId = parseChainId(this.session.namespaces.evm?.chains?.[0]);
    return {
      namespace: 'evm',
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

    const accounts = this.session.namespaces.evm?.accounts ?? [];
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
    value: string; // hex value
    data?: string;
    from: string;
  }): Promise<string> {
    if (!this.client || !this.session) {
      throw new Error('WalletConnect not connected.');
    }

    const txParams: Struct = {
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

export const walletConnectService = new WalletConnectService({
  projectId: process.env.WALLETCONNECT_PROJECT_ID || '',
  metadata: {
    name: 'Abundance Bank',
    description: 'Zero-Human Treasury & x402 Payments on QDay Aevum',
    url: process.env.WEBAUTHN_RP_ID || 'https://abundance.bank',
    icons: ['/pwa-512x512.png'],
  },
  rpcUrl: AEVUM_NETWORK.rpcUrl,
});
