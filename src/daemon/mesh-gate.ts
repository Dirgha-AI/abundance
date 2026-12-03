/**
 * The libp2p mesh is opt-in.
 *
 * The daemon is the spend-authority HTTP service; the mesh is a Bucky-era
 * peer-to-peer feature that opens a second listening socket and dials peers.
 * Keeping it off unless an operator asks for it means the default deployment
 * exposes exactly one port (3000) and never loads libp2p - which also keeps the
 * `@libp2p/peer-store` advisory (GHSA-vrf4-mx87-p53w) off the default path.
 *
 * Accepts `true` or `1`; every other value, including unset, is off. An
 * explicit opt-in is the only way to turn it on.
 */
export function isMeshEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.BUCKY_MESH_ENABLED;
  return value === 'true' || value === '1';
}
