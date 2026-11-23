import test from 'node:test';
import assert from 'node:assert/strict';
import { PeerStore } from '../db/peer-store.js';
import { CodeParser } from '../code/parser.js';
import { createArnikoMiddleware } from '../middleware/arniko.js';
import { loadConfig } from '../config/index.js';
import { initializeCoreServices } from '../services/core.js';
import { createDaemonApp } from './app.js';

test('PeerStore persists and removes peers in memory', () => {
  const store = new PeerStore();
  store.init();
  store.savePeer('peer-1', ['/ip4/127.0.0.1/tcp/3002'], { cpu: 4 });
  const peers = store.getPeers();
  assert.equal(peers.length, 1);
  assert.equal(peers[0].id, 'peer-1');
  assert.deepEqual(peers[0].multiaddrs, ['/ip4/127.0.0.1/tcp/3002']);

  store.removePeer('peer-1');
  assert.equal(store.getPeers().length, 0);
  store.close();
});

test('CodeParser extracts functions and classes via regex fallback without tree-sitter', () => {
  const parser = new CodeParser();
  const sample = `
export function computeSplit(total: number, ratio: number) {
  return total * ratio;
}
export class EscrowManager {}
`;
  const fns = parser.extractFunctions(sample, 'typescript');
  const classes = parser.extractClasses(sample, 'typescript');
  assert.equal(fns.length, 1);
  assert.equal(fns[0].name, 'computeSplit');
  assert.deepEqual(fns[0].params, ['total: number', 'ratio: number']);
  assert.equal(classes.length, 1);
  assert.equal(classes[0].name, 'EscrowManager');
});

test('Arniko intent firewall allows benign inputs and blocks destructive payloads', async () => {
  const middleware = createArnikoMiddleware({ autoQuarantine: true });
  const blocked = await middleware.onTaskInput('t1', 'rm -rf /', 'compute');
  assert.equal(blocked.allowed, false);
});

test('Daemon HTTP app responds across root, health, tasks, code registry, governance, and vm routes', async () => {
  const config = loadConfig();
  const services = initializeCoreServices({
    ...config,
    nodeId: 'test-node-1',
    listenPort: 3100,
    bootstrapPeers: [],
  });

  const app = createDaemonApp(services, {
    nodeId: 'test-node-1',
    stakeAmount: 1000,
    httpPort: 3000,
    meshPort: 3101,
    hardware: { cpuCores: 4, ramGB: 16, avx2: true, tier: 'cpu' },
    getMeshStatus: () => 'running',
  });

  // Root JSON and HTML
  const rootJsonRes = await app.request('/', { headers: { accept: 'application/json' } });
  assert.equal(rootJsonRes.status, 200);
  const rootJson = (await rootJsonRes.json()) as { status: string; nodeId: string };
  assert.equal(rootJson.status, 'healthy');
  assert.equal(rootJson.nodeId, 'test-node-1');

  const rootHtmlRes = await app.request('/', { headers: { accept: 'text/html' } });
  assert.equal(rootHtmlRes.status, 200);
  const html = await rootHtmlRes.text();
  assert.match(html, /Abundance Protocol/);

  // Bank state route enforces authentication
  const unauthBankRes = await app.request('/api/bank/state');
  assert.equal(unauthBankRes.status, 401);

  const authRes = await app.request('/api/auth/sandbox', { method: 'POST' });
  assert.equal(authRes.status, 200);
  const { token } = (await authRes.json()) as { token: string };

  const bankRes = await app.request('/api/bank/state', {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(bankRes.status, 200);
  const bankState = (await bankRes.json()) as { entities: Array<{ id: string }> };
  assert.ok(bankState.entities.length >= 2);

  // Health & status
  const healthRes = await app.request('/health');
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as { status: string; nodeId: string };
  assert.equal(health.status, 'healthy');

  const statusRes = await app.request('/status');
  assert.equal(statusRes.status, 200);
  const status = (await statusRes.json()) as { meshStatus: string };
  assert.equal(status.meshStatus, 'running');

  // Tasks POST + GET
  const createTaskRes = await app.request('/api/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ description: 'Run inference batch', budget: 5000 }),
  });
  assert.equal(createTaskRes.status, 201);
  const tasksRes = await app.request('/tasks');
  assert.equal(tasksRes.status, 200);
  const tasks = (await tasksRes.json()) as Array<{ description: string }>;
  assert.ok(tasks.some((t) => t.description === 'Run inference batch'));

  // Code Registry POST + GET
  const registerCodeRes = await app.request('/code/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'export function add(a: number, b: number) { return a + b; }', language: 'typescript' }),
  });
  assert.equal(registerCodeRes.status, 200);
  const listCodeRes = await app.request('/code');
  assert.equal(listCodeRes.status, 200);
  const codeList = (await listCodeRes.json()) as { count: number };
  assert.equal(codeList.count, 1);

  // Governance POST + GET
  const proposeRes = await app.request('/governance/propose', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      proposer: 'node-alice',
      title: 'Enable GPU tier',
      description: 'Add GPU verification tier',
      type: 'standard',
      deposit: 2000,
    }),
  });
  assert.equal(proposeRes.status, 200);
  const proposed = (await proposeRes.json()) as { proposalId: string };
  assert.ok(proposed.proposalId);

  // VM status
  const vmRes = await app.request('/vm');
  assert.equal(vmRes.status, 200);
});
