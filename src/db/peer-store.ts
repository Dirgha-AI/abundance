// In-memory PeerStore (replaces native better-sqlite3 for AI Studio container runtime)
interface StoredPeer {
  id: string;
  multiaddrs: string[];
  capabilities?: object;
  lastSeen: number;
}

export class PeerStore {
  private peers = new Map<string, StoredPeer>();

  constructor(_dbPath: string = './bucky-peers.db') {}

  init(): void {
    // In-memory store requires no table initialization
  }

  savePeer(id: string, multiaddrs: string[], capabilities?: object): void {
    this.peers.set(id, {
      id,
      multiaddrs: [...multiaddrs],
      capabilities,
      lastSeen: Date.now(),
    });
  }

  getPeers(): Array<{ id: string; multiaddrs: string[] }> {
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const result: Array<{ id: string; multiaddrs: string[] }> = [];
    for (const peer of this.peers.values()) {
      if (peer.lastSeen > sevenDaysAgo) {
        result.push({ id: peer.id, multiaddrs: [...peer.multiaddrs] });
      }
    }
    return result;
  }

  removePeer(id: string): void {
    this.peers.delete(id);
  }

  close(): void {
    this.peers.clear();
  }
}

export const peerStore = new PeerStore(process.env.BUCKY_DB_PATH || './bucky-peers.db');
