'use strict';

// Ethereum RPC with failover across several endpoints.
//
// The bots read the Uniswap L1X price through ETH_RPC_URL (Alchemy). When that
// hit its monthly limit, every call returned HTTP 429 and the volume bot stood
// down for hours. This provider tries the endpoints in order: ETH_RPC_URL
// first (it may itself be a comma-separated list), then the public fallbacks.
// An endpoint that fails (HTTP error, timeout, rate limit, wrong chain) is
// skipped for a cool-down and the next one answers the same request.
//
// Ordinary JSON-RPC errors (a reverted call, "nonce too low", ...) are real
// answers and are passed to ethers unchanged: only endpoint trouble fails over.
// Logs show the host only: the Alchemy URL path holds the API key.

const { ethers } = require('ethers');

// Public Ethereum mainnet endpoints, no key needed. Checked from the server:
// chain id, block number, eth_call and batched requests all answered.
const DEFAULT_FALLBACK_URLS = [
  'https://ethereum-rpc.publicnode.com',
  'https://eth.drpc.org',
  'https://eth-pokt.nodies.app',
  'https://eth.blockrazor.xyz',
  'https://1rpc.io/eth',
];

// Endpoint trouble inside a JSON-RPC error: rate limits, quota, overload.
const ENDPOINT_TROUBLE_RE = /rate.?limit|capacity|limit exceeded|too many requests|throttl|quota|exceeded .*(range|limit)|block range|over ?loaded|temporarily unavailable|upgrade your/i;
const ENDPOINT_TROUBLE_CODES = new Set([429, -32005, -32029, -32098, -32099]);
const ALREADY_SENT_RE = /already known|known transaction|already imported|transaction already exists/i;

function hostOf(url) {
  try { return new URL(url).host; } catch (_) { return 'invalid-url'; }
}

// Ordered, de-duplicated endpoint list.
//   primary:   ETH_RPC_URL (one URL or a comma-separated list)
//   fallbacks: ETH_RPC_FALLBACK_URLS, unset = the public defaults, "none" = no fallbacks
function rpcUrlList(primary, fallbacks) {
  const split = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
  const fb = fallbacks == null || String(fallbacks).trim() === ''
    ? DEFAULT_FALLBACK_URLS
    : String(fallbacks).trim().toLowerCase() === 'none' ? [] : split(fallbacks);
  const out = [];
  for (const u of [...split(primary), ...fb]) if (!out.includes(u)) out.push(u);
  return out;
}

function troubleIn(items) {
  for (const it of items) {
    const e = it && it.error;
    if (!e) continue;
    if (ENDPOINT_TROUBLE_CODES.has(Number(e.code)) || ENDPOINT_TROUBLE_RE.test(String(e.message || ''))) {
      return `${e.code}: ${String(e.message || '').slice(0, 80)}`;
    }
  }
  return null;
}

class FailoverRpcProvider extends ethers.JsonRpcApiProvider {
  // urls: in priority order. chainId: expected chain (each endpoint is checked once).
  constructor(urls, chainId, { timeoutMs = 15000, cooldownMs = 60000, log = (m) => console.log(m), fetchSend } = {}) {
    if (!urls || !urls.length) throw new Error('no Ethereum RPC URL (set ETH_RPC_URL)');
    const network = ethers.Network.from(Number(chainId));
    super(network, { staticNetwork: network });
    this.chainIdHex = '0x' + Number(chainId).toString(16);
    this.timeoutMs = timeoutMs;
    this.cooldownMs = cooldownMs;
    this.log = log;
    this.fetchSend = fetchSend || defaultFetchSend;
    this.endpoints = urls.map((url) => ({ url, host: hostOf(url), downUntil: 0, verified: false, wrongChain: false }));
    this.current = null; // host that answered last (for "switched to" logs)
  }

  // Healthy endpoints in priority order; if every one is cooling down, all of
  // them in order anyway (better a retry than no answer). Wrong-chain ones never.
  order(now = Date.now()) {
    const usable = this.endpoints.filter((e) => !e.wrongChain);
    const healthy = usable.filter((e) => e.downUntil <= now);
    return healthy.length ? healthy : usable;
  }

  markDown(ep, why) {
    ep.downUntil = Date.now() + this.cooldownMs;
    this.log(`⚠️ ETH RPC ${ep.host} failed (${why}), skipping it for ${Math.round(this.cooldownMs / 1000)}s`);
  }

  async post(ep, payload) {
    const { status, body } = await this.fetchSend(ep.url, JSON.stringify(payload), this.timeoutMs);
    if (status < 200 || status >= 300) throw Object.assign(new Error(`HTTP ${status}`), { endpointTrouble: true });
    let json;
    try { json = JSON.parse(body); } catch (_) { throw Object.assign(new Error('response is not JSON'), { endpointTrouble: true }); }
    return json;
  }

  // Once per endpoint: is it really on our chain? (A wrong URL must never feed prices.)
  async verify(ep) {
    if (ep.verified) return;
    const r = await this.post(ep, { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
    const got = r && r.result ? String(r.result).toLowerCase() : null;
    if (!got) throw Object.assign(new Error(`eth_chainId: ${troubleIn([r]) || 'no result'}`), { endpointTrouble: true });
    if (got !== this.chainIdHex) {
      ep.wrongChain = true;
      throw Object.assign(new Error(`wrong chain ${got}, expected ${this.chainIdHex}`), { endpointTrouble: true, wrongChain: true });
    }
    ep.verified = true;
  }

  async _send(payload) {
    const items = Array.isArray(payload) ? payload : [payload];
    let lastErr = null;
    for (const ep of this.order()) {
      try {
        await this.verify(ep);
        let resp = await this.post(ep, payload);
        if (!Array.isArray(resp)) resp = [resp];
        const trouble = troubleIn(resp);
        if (trouble) throw Object.assign(new Error(trouble), { endpointTrouble: true });
        // A raw transaction this endpoint already has (sent through an earlier
        // endpoint that timed out) is a success: return its hash.
        resp = resp.map((r) => {
          const req = items.find((p) => p.id === r.id);
          if (r.error && req && req.method === 'eth_sendRawTransaction' && ALREADY_SENT_RE.test(String(r.error.message || ''))) {
            return { jsonrpc: '2.0', id: r.id, result: ethers.keccak256(req.params[0]) };
          }
          return r;
        });
        if (this.current !== ep.host) {
          if (this.current !== null) this.log(`🔁 ETH RPC now using ${ep.host}`);
          this.current = ep.host;
        }
        return resp;
      } catch (e) {
        lastErr = e;
        this.markDown(ep, e.wrongChain ? e.message : String(e.message || e).slice(0, 90));
      }
    }
    throw Object.assign(new Error(`all ${this.endpoints.length} Ethereum RPC endpoints failed (last: ${String(lastErr && lastErr.message).slice(0, 120)})`), { code: 'SERVER_ERROR' });
  }
}

// One POST. Returns { status, body }; throws on network error / timeout.
async function defaultFetchSend(url, body, timeoutMs) {
  const req = new ethers.FetchRequest(url);
  req.method = 'POST';
  req.body = body;
  req.setHeader('content-type', 'application/json');
  req.timeout = timeoutMs;
  req.retryFunc = async () => false; // no built-in 429 retries (they end as a vague 599): fail over instead
  const res = await req.send();
  return { status: res.statusCode, body: res.bodyText };
}

module.exports = { FailoverRpcProvider, rpcUrlList, hostOf, DEFAULT_FALLBACK_URLS };
