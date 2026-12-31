'use strict';

// Run: node --test uniswap/rpcFailover.test.js   (no network: a fake transport)
const test = require('node:test');
const assert = require('node:assert');
const { ethers } = require('ethers');
const { FailoverRpcProvider, rpcUrlList, DEFAULT_FALLBACK_URLS } = require('./rpcFailover');

const ALCHEMY = 'https://eth-mainnet.g.alchemy.com/v2/SECRETKEY123';
const PUB1 = 'https://ethereum-rpc.publicnode.com';
const PUB2 = 'https://eth.drpc.org';

// Fake transport. handlers[url](req) -> { status, json } | throws. Records calls.
function fakeNet(handlers) {
  const calls = [];
  const fetchSend = async (url, body) => {
    const req = JSON.parse(body);
    calls.push({ url, method: Array.isArray(req) ? req.map((r) => r.method).join('+') : req.method });
    const h = handlers[url];
    if (!h) throw new Error('connect ECONNREFUSED');
    const one = (r) => (r.method === 'eth_chainId' && !h.wrongChain ? { jsonrpc: '2.0', id: r.id, result: '0x1' } : null);
    const out = h(req, one);
    return { status: out.status || 200, body: typeof out.json === 'string' ? out.json : JSON.stringify(out.json) };
  };
  return { fetchSend, calls };
}
const ok = (value) => (req, one) => ({
  json: Array.isArray(req) ? req.map((r) => one(r) || { jsonrpc: '2.0', id: r.id, result: value }) : (one(req) || { jsonrpc: '2.0', id: req.id, result: value }),
});
const alchemyQuota = () => ({ status: 429, json: { jsonrpc: '2.0', id: 1, error: { code: 429, message: 'Monthly capacity limit exceeded. Visit https://dashboard.alchemy.com/settings/billing to upgrade' } } });
const mk = (urls, net, opts = {}) => {
  const logs = [];
  const p = new FailoverRpcProvider(urls, 1, { fetchSend: net.fetchSend, log: (m) => logs.push(m), ...opts });
  return { p, logs };
};
const block = (p) => p._send({ jsonrpc: '2.0', id: 7, method: 'eth_blockNumber', params: [] });

test('rpcUrlList: ETH_RPC_URL first, then the 5 public fallbacks; custom list; none; no duplicates', () => {
  assert.strictEqual(DEFAULT_FALLBACK_URLS.length, 5);
  assert.deepStrictEqual(rpcUrlList(ALCHEMY, undefined), [ALCHEMY, ...DEFAULT_FALLBACK_URLS]);
  assert.deepStrictEqual(rpcUrlList(ALCHEMY, ''), [ALCHEMY, ...DEFAULT_FALLBACK_URLS]);
  assert.deepStrictEqual(rpcUrlList(ALCHEMY, 'none'), [ALCHEMY]);
  assert.deepStrictEqual(rpcUrlList(`${ALCHEMY}, ${PUB2}`, `${PUB2},${PUB1}`), [ALCHEMY, PUB2, PUB1]);
});

test('Alchemy over its monthly limit (HTTP 429): the next endpoint answers the same call', async () => {
  const net = fakeNet({ [ALCHEMY]: alchemyQuota, [PUB1]: ok('0x1983969') });
  const { p, logs } = mk([ALCHEMY, PUB1], net);
  const r = await block(p);
  assert.strictEqual(r[0].result, '0x1983969');
  assert.ok(logs.some((l) => /eth-mainnet\.g\.alchemy\.com failed/.test(l)));
  assert.ok(logs.every((l) => !l.includes('SECRETKEY123')), 'the API key never reaches the logs');
});

test('a failed endpoint is skipped during its cool-down, then tried again', async () => {
  let now = 1000000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const net = fakeNet({ [ALCHEMY]: alchemyQuota, [PUB1]: ok('0x10') });
    const { p } = mk([ALCHEMY, PUB1], net, { cooldownMs: 60000 });
    await block(p);
    const before = net.calls.filter((c) => c.url === ALCHEMY).length;
    await block(p); await block(p);
    assert.strictEqual(net.calls.filter((c) => c.url === ALCHEMY).length, before, 'not retried while cooling down');
    now += 61000;
    await block(p);
    assert.ok(net.calls.filter((c) => c.url === ALCHEMY).length > before, 'tried again after the cool-down');
  } finally { Date.now = realNow; }
});

test('rate limit inside a 200 response (code -32005) and timeouts also fail over', async () => {
  const limited = (req) => ({ json: { jsonrpc: '2.0', id: req.id, error: { code: -32005, message: 'Rate limit exceeded' } } });
  const net = fakeNet({ [ALCHEMY]: limited, [PUB1]: () => { throw new Error('request timeout'); }, [PUB2]: ok('0x20') });
  const { p } = mk([ALCHEMY, PUB1, PUB2], net);
  assert.strictEqual((await block(p))[0].result, '0x20');
});

test('an ordinary JSON-RPC error (reverted call) is a real answer: no failover', async () => {
  const revert = (req, one) => ({ json: one(req) || { jsonrpc: '2.0', id: req.id, error: { code: 3, message: 'execution reverted', data: '0x' } } });
  const net = fakeNet({ [PUB1]: revert, [PUB2]: ok('0xdead') });
  const { p } = mk([PUB1, PUB2], net);
  const r = await p._send({ jsonrpc: '2.0', id: 9, method: 'eth_call', params: [{ to: ethers.ZeroAddress, data: '0x' }, 'latest'] });
  assert.strictEqual(r[0].error.message, 'execution reverted');
  assert.ok(!net.calls.some((c) => c.url === PUB2), 'second endpoint not asked');
});

test('an endpoint on the wrong chain is never used for answers', async () => {
  const wrong = Object.assign((req) => ({ json: { jsonrpc: '2.0', id: req.id, result: req.method === 'eth_chainId' ? '0x38' : '0xbad' } }), { wrongChain: true });
  const net = fakeNet({ [PUB1]: wrong, [PUB2]: ok('0x30') });
  const { p, logs } = mk([PUB1, PUB2], net);
  assert.strictEqual((await block(p))[0].result, '0x30');
  assert.strictEqual((await block(p))[0].result, '0x30');
  assert.ok(logs.some((l) => /wrong chain 0x38/.test(l)));
  assert.strictEqual(net.calls.filter((c) => c.url === PUB1 && c.method !== 'eth_chainId').length, 0);
});

test('every endpoint down: one clear error, still no key in it', async () => {
  const net = fakeNet({ [ALCHEMY]: alchemyQuota });
  const { p } = mk([ALCHEMY, PUB1], net);
  await assert.rejects(block(p), (e) => /all 2 Ethereum RPC endpoints failed/.test(e.message) && !e.message.includes('SECRETKEY123'));
});

test('a raw transaction the next endpoint already has counts as sent (returns its hash)', async () => {
  const raw = '0x02f86b0180843b9aca00850ba43b74008252089400000000000000000000000000000000000000008080c080a0' + '11'.repeat(32) + 'a0' + '22'.repeat(32);
  const known = (req, one) => ({ json: one(req) || { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'already known' } } });
  const net = fakeNet({ [PUB1]: () => { throw new Error('request timeout'); }, [PUB2]: known });
  const { p } = mk([PUB1, PUB2], net);
  const r = await p._send({ jsonrpc: '2.0', id: 4, method: 'eth_sendRawTransaction', params: [raw] });
  assert.strictEqual(r[0].result, ethers.keccak256(raw));
});

test('works through ethers itself (getBlockNumber, batched calls)', async () => {
  const net = fakeNet({ [ALCHEMY]: alchemyQuota, [PUB1]: ok('0x1983969') });
  const { p } = mk([ALCHEMY, PUB1], net);
  assert.strictEqual(await p.getBlockNumber(), 0x1983969);
  assert.strictEqual((await p.getNetwork()).chainId, 1n);
  p.destroy();
});

test('uniswap/lib getProvider: one shared failover provider per process', () => {
  const uni = require('./lib');
  const cfg = { rpcUrl: ALCHEMY, rpcFallbackUrls: undefined, chainId: 1 };
  const a = uni.getProvider(cfg);
  const b = uni.getProvider({ ...cfg });
  assert.ok(a instanceof FailoverRpcProvider);
  assert.strictEqual(a, b);
  assert.deepStrictEqual(a.endpoints.map((e) => e.url), [ALCHEMY, ...DEFAULT_FALLBACK_URLS]);
  a.destroy();
});
