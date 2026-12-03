'use strict';

// LBank V3 REST client (https://www.lbank.com/apidocs/) with the same method
// names and return shapes as the ccxt lbank methods our bots use, so a bot can
// swap clients without changing its logic. ccxt has no V3 support yet.
//
// Spot only. Symbols can be given as 'L1X/USDT' or 'l1x_usdt'.
//
// Auth (private endpoints): headers ex-api-key, ex-timestamp (Unix ns, 19
// digits), ex-nonce (random hex), ex-signature = HMAC-SHA256(secret, payload)
// as lowercase hex, where payload is 6 lines:
//   METHOD \n path \n sortedQuery \n sha256hex(body) \n timestamp \n nonce
// GET signs the sorted query with an empty body hash; POST signs an empty
// query with the hash of the exact body bytes sent.

const crypto = require('crypto');

const HOST = 'https://openapi.lbank.com';
const CATEGORY = 'spot';

// ── pure helpers (exported for tests) ───────────────────────────────────────

// 'L1X/USDT' -> 'l1x_usdt'; 'l1x_usdt' stays.
function toId(symbol) {
  return String(symbol).trim().replace('/', '_').toLowerCase();
}

// 'l1x_usdt' -> 'L1X/USDT'
function toSymbol(id) {
  const [b, q] = String(id).split('_');
  return `${String(b).toUpperCase()}/${String(q || '').toUpperCase()}`;
}

// Sort a raw query string as LBank's docs require: by key, then value (ASCII),
// keeping each pair's encoding as it is and dropping any #fragment.
function canonicalQuery(raw) {
  if (!raw) return '';
  const parts = String(raw).split('#')[0].split('&').filter((p) => p !== '');
  const kv = (p) => { const i = p.indexOf('='); return i < 0 ? [p, ''] : [p.slice(0, i), p.slice(i + 1)]; };
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  parts.sort((a, b) => { const [ka, va] = kv(a); const [kb, vb] = kv(b); return cmp(ka, kb) || cmp(va, vb); });
  return parts.join('&');
}

// Query string from an object (undefined/null left out), in canonical order.
function buildQuery(params) {
  const parts = [];
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return canonicalQuery(parts.join('&'));
}

function signaturePayload({ method, path, query = '', body = '', timestamp, nonce }) {
  const bodyHash = method === 'POST' ? crypto.createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex') : '';
  return `${method}\n${path}\n${method === 'POST' ? '' : query}\n${bodyHash}\n${timestamp}\n${nonce}`;
}

function sign(secret, payload) {
  return crypto.createHmac('sha256', Buffer.from(String(secret), 'utf8')).update(Buffer.from(payload, 'utf8')).digest('hex');
}

// Decimal places of a step like "0.0001" (4) or "1" (0).
function stepDecimals(step) {
  const s = String(step);
  if (/e-/i.test(s)) return Number(s.split(/e-/i)[1]) || 0;
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.replace(/0+$/, '').length - i - 1;
}

// Plain decimal string (no exponent) for a number or numeric string.
function plain(x) {
  if (typeof x === 'string' && /^-?\d+(\.\d+)?$/.test(x.trim())) return x.trim();
  const n = Number(x);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${x}`);
  const s = String(n); // shortest exact form, e.g. 0.1 -> "0.1"
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/i.exec(s);
  if (!m) return s;
  const [, sign, lead, frac = '', expStr] = m;
  const exp = Number(expStr);
  const digits = lead + frac;
  if (exp < 0) return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`.replace(/\.?0+$/, '');
  const intLen = 1 + exp;
  return sign + (digits.length <= intLen ? digits + '0'.repeat(intLen - digits.length) : `${digits.slice(0, intLen)}.${digits.slice(intLen)}`);
}

// Round (price) or truncate (amount) to a step, returned with the step's decimals.
function toStep(value, step, mode) {
  const n = Number(value);
  const s = Number(step);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${value}`);
  if (!(s > 0)) return plain(n);
  const d = stepDecimals(step);
  const units = n / s;
  const k = mode === 'truncate' ? Math.floor(units + 1e-9) : Math.round(units);
  return (k * s).toFixed(d);
}

// V3 order status -> ccxt status. Strings from the open-orders / detail
// endpoints; numbers from the history endpoint.
const STATUS = {
  NEW: 'open', PARTIALLY_FILLED: 'open', PARTIALLYFILLED: 'open', UNTRIGGERED: 'open', TRIGGERED: 'open',
  FILLED: 'closed',
  CANCELED: 'canceled', CANCELLED: 'canceled', PARTIALLYFILLEDCANCELED: 'canceled',
  PARTIALLY_FILLED_CANCELED: 'canceled', DEACTIVATED: 'canceled', EXPIRED: 'canceled',
  REJECTED: 'rejected',
  5: 'rejected', 7: 'canceled', 9: 'closed', 10: 'canceled', 11: 'canceled'
};
function mapStatus(s) {
  if (s === undefined || s === null || s === '') return undefined;
  const key = typeof s === 'number' || /^\d+$/.test(String(s)) ? Number(s) : String(s).toUpperCase();
  return STATUS[key];
}

const num = (x) => (x === undefined || x === null || x === '' ? undefined : Number(x));

// One V3 order (open-orders or detail shape) -> ccxt-like order.
function parseOrder(o, symbolHint) {
  if (!o) return null;
  const amount = num(o.orderQty);
  const filled = num(o.cumExecQty);
  const leaves = num(o.leavesQty);
  const avg = num(o.avgPrice) || num(o.averagePrice) || num(o.orderAvgPrice);
  const id = o.symbol ? String(o.symbol) : (symbolHint ? toId(symbolHint) : undefined);
  const cid = o.orderLinkId || undefined;
  return {
    id: o.orderId != null ? String(o.orderId) : undefined,
    clientOrderId: cid,
    symbol: id ? toSymbol(id) : undefined,
    type: String(o.orderType || 'LIMIT').toLowerCase(),
    side: o.side ? String(o.side).toLowerCase() : undefined,
    price: num(o.orderPrice) ?? num(o.price),
    amount,
    filled,
    remaining: leaves !== undefined ? leaves : (amount !== undefined && filled !== undefined ? amount - filled : undefined),
    average: avg > 0 ? avg : undefined,
    status: mapStatus(o.orderStatus),
    timestamp: num(o.createdTime),
    lastUpdateTimestamp: num(o.updatedTime),
    info: { ...o, custom_id: cid } // custom_id: what the V2 orders carried
  };
}

// ── client ──────────────────────────────────────────────────────────────────

class LbankV3 {
  // nonceFn / timestampFn: for tests only.
  constructor({ apiKey = '', secret = '', timeout = 20000, host = HOST, minGapMs = 110, fetchImpl, nonceFn, timestampFn } = {}) {
    this.id = 'lbank';
    this.apiVersion = 'v3';
    this.apiKey = apiKey;
    this.secret = secret;
    this.timeout = timeout;
    this.host = host;
    this.minGapMs = minGapMs;        // LBank V3: 10 requests/s per UID or IP
    this.fetchImpl = fetchImpl || ((...a) => fetch(...a));
    this._nonceFn = nonceFn || (() => crypto.randomBytes(16).toString('hex'));
    this._timestampFn = timestampFn || null;
    this.has = { fetchCurrencies: false }; // bots set this on ccxt clients; harmless here
    this.markets = {};
    this.marketsById = {};
    this.timeOffsetMs = 0;
    this._queue = Promise.resolve();
    this._lastAt = 0;
  }

  // Requests run one at a time with a small gap (like ccxt's enableRateLimit).
  _throttle(fn) {
    const run = async () => {
      const wait = this._lastAt + this.minGapMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this._lastAt = Date.now();
      return fn();
    };
    const p = this._queue.then(run, run);
    this._queue = p.catch(() => {});
    return p;
  }

  _timestampNs() {
    if (this._timestampFn) return String(this._timestampFn());
    return (BigInt(Date.now() + this.timeOffsetMs) * 1000000n).toString();
  }

  async request(method, path, { params, auth = false } = {}, retried = false) {
    const query = method === 'GET' ? buildQuery(params) : '';
    const body = method === 'POST' ? JSON.stringify(params || {}) : '';
    const timestamp = this._timestampNs();
    const headers = { 'Content-Type': 'application/json', 'ex-timestamp': timestamp, 'ex-client-type': 'API' };
    if (auth) {
      if (!this.apiKey || !this.secret) throw new Error('lbank v3: API key/secret not set');
      const nonce = this._nonceFn();
      headers['ex-api-key'] = this.apiKey;
      headers['ex-nonce'] = nonce;
      headers['ex-signature'] = sign(this.secret, signaturePayload({ method, path, query, body, timestamp, nonce }));
    }
    const url = this.host + path + (query ? `?${query}` : '');

    const res = await this._throttle(async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeout);
      try {
        return await this.fetchImpl(url, { method, headers, body: method === 'POST' ? body : undefined, signal: ctrl.signal });
      } catch (e) {
        if (e && e.name === 'AbortError') throw new Error(`lbank v3 ${method} ${path} request timed out (${this.timeout} ms)`);
        throw new Error(`lbank v3 ${method} ${path} fetch failed: ${e && e.message}`);
      } finally {
        clearTimeout(timer);
      }
    });

    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch (_) {
      throw new Error(`lbank v3 ${method} ${path} HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    if (json.code !== 200) {
      const code = Number(json.code);
      // Timestamp rejected by the gateway (never reached the engine): resync the
      // clock once and resend.
      if (!retried && (code === 1710006 || code === 1710007)) {
        await this.syncTime();
        return this.request(method, path, { params, auth }, true);
      }
      const err = new Error(`lbank v3 ${path} ${json.code}: ${json.message}`);
      err.code = code;
      err.lbank = json;
      throw err;
    }
    return json.data;
  }

  // ── public ──
  async fetchTime() {
    const d = await this.request('POST', '/api/v3/market/time', { params: {} });
    return Number(d.serverTime);
  }

  async syncTime() {
    const t0 = Date.now();
    const server = await this.fetchTime();
    const t1 = Date.now();
    this.timeOffsetMs = server - Math.round((t0 + t1) / 2);
    return this.timeOffsetMs;
  }

  async loadMarkets(reload = false) {
    if (!reload && Object.keys(this.markets).length) return this.markets;
    if (this.apiKey) { try { await this.syncTime(); } catch (_) { /* best effort */ } }
    const d = await this.request('POST', '/api/v3/market/symbols', { params: { category: CATEGORY } });
    const markets = {};
    const byId = {};
    for (const m of (d && d.list) || []) {
      const id = String(m.symbol);
      const symbol = toSymbol(id);
      markets[symbol] = byId[id] = {
        id, symbol,
        base: String(m.baseCoin || '').toUpperCase(),
        quote: String(m.quoteCoin || '').toUpperCase(),
        active: m.status === 'online',
        precision: { price: Number(m.pricePrecision), amount: Number(m.quantityPrecision) },
        priceStep: String(m.pricePrecision),
        amountStep: String(m.quantityPrecision),
        limits: {
          amount: { min: num(m.minOrderQty), max: num(m.maxOrderQty) },
          cost: { min: num(m.minOrderAmount), max: num(m.maxOrderAmount) },
          priceLimitPct: { buy: num(m.buyLimitPriceRatio), sell: num(m.sellLimitPriceRatio) }
        },
        maker: num(m.makerFeeRate),
        taker: num(m.takerFeeRate),
        info: m
      };
    }
    this.markets = markets;
    this.marketsById = byId;
    return markets;
  }

  market(symbol) {
    const m = this.markets[symbol] || this.marketsById[toId(symbol)];
    if (!m) throw new Error(`lbank v3: market ${symbol} not loaded (call loadMarkets first)`);
    return m;
  }

  priceToPrecision(symbol, price) { return toStep(price, this.market(symbol).priceStep, 'round'); }
  amountToPrecision(symbol, amount) { return toStep(amount, this.market(symbol).amountStep, 'truncate'); }

  async fetchTicker(symbol) {
    const d = await this.request('POST', '/api/v3/market/tickers', { params: { category: CATEGORY, symbols: [toId(symbol)] } });
    const t = (d && d.list && d.list[0]) || null;
    if (!t) throw new Error(`lbank v3: no ticker for ${symbol}`);
    return {
      symbol: toSymbol(t.symbol),
      timestamp: num(t.ts),
      last: num(t.lastPrice),
      close: num(t.lastPrice),
      open: num(t.openPrice24),
      high: num(t.highestPrice24),
      low: num(t.lowestPrice24),
      bid: num(t.bid1Price),   // empty for spot: read the order book instead
      ask: num(t.ask1Price),
      baseVolume: num(t.volume24),
      quoteVolume: num(t.turnover24),
      percentage: t.price24hPcnt !== undefined && t.price24hPcnt !== '' ? Number(t.price24hPcnt) * 100 : undefined,
      info: t
    };
  }

  async fetchOrderBook(symbol, limit = 100) {
    const depth = Math.max(1, Math.min(200, Number(limit) || 100));
    const d = await this.request('POST', '/api/v3/market/depth', { params: { category: CATEGORY, symbol: toId(symbol), depth } });
    const side = (arr) => (arr || []).map((l) => [Number(l.price), Number(l.quantity)]);
    return { symbol: toSymbol(d.symbol || toId(symbol)), bids: side(d.bids), asks: side(d.asks), timestamp: num(d.snapshotTime), nonce: undefined, info: d };
  }

  // ── private ──
  async fetchBalance() {
    const d = await this.request('GET', '/api/v3/account/wallet-balance', { params: { category: CATEGORY }, auth: true });
    const out = { info: d, free: {}, used: {}, total: {} };
    for (const w of (d && d.currencyWalletList) || []) {
      const c = String(w.currency || '').toUpperCase();
      if (!c) continue;
      const free = Number(w.availableBalance) || 0;
      const used = Number(w.assetFrozenAmount) || 0;
      const total = free + used;
      out[c] = { free, used, total };
      out.free[c] = free; out.used[c] = used; out.total[c] = total;
    }
    return out;
  }

  async createOrder(symbol, type, side, amount, price, params = {}) {
    if (String(type).toLowerCase() !== 'limit') throw new Error('lbank v3 client: only limit orders are supported (market makers cannot place market orders)');
    const body = {
      category: CATEGORY,
      symbol: toId(symbol),
      side: String(side).toUpperCase(),
      orderType: 'Limit',
      qty: plain(amount),
      price: plain(price),
      timeInForce: params.timeInForce || 'GTC'
    };
    if (params.clientOrderId) body.orderLinkId = String(params.clientOrderId);
    const d = await this.request('POST', '/api/v3/order/create', { params: body, auth: true });
    return {
      id: d && d.orderId != null ? String(d.orderId) : undefined,
      clientOrderId: (d && d.orderLinkId) || body.orderLinkId,
      symbol: toSymbol(body.symbol), type: 'limit', side: String(side).toLowerCase(),
      price: Number(body.price), amount: Number(body.qty), status: 'open', info: d
    };
  }

  async cancelOrder(id, symbol) {
    const d = await this.request('POST', '/api/v3/order/cancel', { params: { category: CATEGORY, symbol: toId(symbol), orderId: String(id) }, auth: true });
    return { id: d && d.orderId != null ? String(d.orderId) : String(id), clientOrderId: d && d.orderLinkId, status: 'canceled', info: d };
  }

  // Cancels EVERY open order of this account on the pair (manual ones too).
  async cancelAllOrders(symbol) {
    const d = await this.request('POST', '/api/v3/order/cancel-all', { params: { category: CATEGORY, symbol: toId(symbol) }, auth: true });
    return ((d && d.list) || []).map((o) => ({ id: String(o.orderId), clientOrderId: o.orderLinkId || undefined, status: 'canceled', info: o }));
  }

  // All open orders on the pair, every page (100 per page).
  async fetchOpenOrders(symbol) {
    const all = [];
    const seen = new Set();
    let cursor = '';
    for (let page = 0; page < 50; page++) {
      const d = await this.request('GET', '/api/v3/order/realtime', {
        params: { category: CATEGORY, symbol: toId(symbol), limit: 100, cursor: cursor || undefined }, auth: true
      });
      const list = (d && (d.orders || d.list)) || [];
      for (const o of list) all.push(parseOrder(o, symbol));
      const next = d && (d.cursor || d.nextPageCursor || d.nextCursor);
      if (!next || list.length < 100 || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
    return all;
  }

  async fetchOrder(id, symbol) {
    const params = { category: CATEGORY, orderId: String(id) };
    if (symbol) params.symbol = toId(symbol);
    const d = await this.request('POST', '/api/v3/order/user/his/detail', { params, auth: true });
    const item = d && (d.item || (d.itemList && d.itemList[0]));
    if (!item) throw new Error(`lbank v3: order ${id} not found`);
    return parseOrder(item, symbol);
  }

  // Several orders in one call (up to 50 ids per request). Orders LBank does
  // not return are simply absent from the result.
  async fetchOrdersByIds(ids, symbol) {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50).map(String);
      const params = { category: CATEGORY, orderId: chunk.join(',') };
      if (symbol) params.symbol = toId(symbol);
      const d = await this.request('POST', '/api/v3/order/user/his/detail', { params, auth: true });
      const items = (d && (d.itemList || (d.item ? [d.item] : []))) || [];
      for (const it of items) out.push(parseOrder(it, symbol));
    }
    return out;
  }
}

module.exports = {
  LbankV3,
  // for tests
  toId, toSymbol, canonicalQuery, buildQuery, signaturePayload, sign, stepDecimals, toStep, plain, mapStatus, parseOrder
};
