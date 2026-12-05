'use strict';

// Run: node --test shared/lbank_v3.test.js
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const v3 = require('./lbank_v3');
const { LbankV3, canonicalQuery, buildQuery, toStep, plain, mapStatus, parseOrder, toId, toSymbol } = v3;
const { lbankVersion, lbankEnv, createLbankClient, lbankSpotBalance } = require('./lbank_client');
const { classifyGoneOrder } = require('../lbank/gridFills');

const TS = '1716508800000000000';
const NONCE = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';
const SECRET = 'test_secret_key';

// A fake fetch: records each request and answers from `handler(path, req)`.
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, req) => {
    const u = new URL(url);
    calls.push({ url, path: u.pathname, query: u.search.slice(1), method: req.method, headers: req.headers, body: req.body });
    const out = await handler(u.pathname, req, u);
    return { status: 200, text: async () => JSON.stringify(out) };
  };
  fn.calls = calls;
  return fn;
}
const ok = (data) => ({ code: 200, message: 'Success', data, extras: null });
const client = (handler, extra = {}) => {
  const f = fakeFetch(handler);
  const c = new LbankV3({ apiKey: 'test_key', secret: SECRET, fetchImpl: f, minGapMs: 0, nonceFn: () => NONCE, timestampFn: () => TS, ...extra });
  return { c, f };
};

test('canonical query: the two examples from LBank\'s docs', () => {
  assert.strictEqual(canonicalQuery('symbol=BTCUSDT&side=BUY&recvWindow=&side=ASK'), 'recvWindow=&side=ASK&side=BUY&symbol=BTCUSDT');
  assert.strictEqual(canonicalQuery('b=+&a=2&b=%2B&a=1'), 'a=1&a=2&b=%2B&b=+');
  assert.strictEqual(canonicalQuery('b=1#frag'), 'b=1');
  assert.strictEqual(buildQuery({ symbol: 'l1x_usdt', limit: 100, category: 'spot', cursor: undefined }), 'category=spot&limit=100&symbol=l1x_usdt');
});

test('POST signature matches LBank\'s reference Python code (create order)', async () => {
  const { c, f } = client(() => ok({ orderId: 'o-1', orderLinkId: 'grid_1796273576375_abcdefgh12345678' }));
  c.markets = {}; // createOrder needs no markets
  const r = await c.createOrder('L1X/USDT', 'limit', 'buy', 3.12, '6.972', { clientOrderId: 'grid_1796273576375_abcdefgh12345678' });
  const req = f.calls[0];
  assert.strictEqual(req.method, 'POST');
  assert.strictEqual(req.path, '/api/v3/order/create');
  // exact body bytes (same as the Python example's json.dumps with compact separators)
  assert.strictEqual(req.body, '{"category":"spot","symbol":"l1x_usdt","side":"BUY","orderType":"Limit","qty":"3.12","price":"6.972","timeInForce":"GTC","orderLinkId":"grid_1796273576375_abcdefgh12345678"}');
  assert.strictEqual(req.headers['ex-signature'], '6021499649a7e8e587232bff327b8c3bc6e0d846f846e96f605fc2972d5f4a0d');
  assert.strictEqual(req.headers['ex-api-key'], 'test_key');
  assert.strictEqual(req.headers['ex-timestamp'], TS);
  assert.strictEqual(req.headers['ex-nonce'], NONCE);
  assert.strictEqual(r.id, 'o-1');
  assert.strictEqual(r.clientOrderId, 'grid_1796273576375_abcdefgh12345678');
});

test('GET signature matches LBank\'s reference Python code (open orders)', async () => {
  const { c, f } = client(() => ok({ orders: [] }));
  await c.fetchOpenOrders('l1x_usdt');
  const req = f.calls[0];
  assert.strictEqual(req.method, 'GET');
  assert.strictEqual(req.query, 'category=spot&limit=100&symbol=l1x_usdt');
  assert.strictEqual(req.body, undefined);
  assert.strictEqual(req.headers['ex-signature'], '8f97a02bc241f5ed578ce28598475f401cd5d49f4e5f83386aae6fd07eb4de4c');
});

test('public market calls send no key or signature', async () => {
  const { c, f } = client(() => ok({ list: [{ symbol: 'l1x_usdt', lastPrice: '7.0113', bid1Price: '', ask1Price: '', ts: '1796273581118', highestPrice24: '7.0266', lowestPrice24: '6.9715', volume24: '8234.53', turnover24: '57715.15', price24hPcnt: '-0.0019' }] }));
  const t = await c.fetchTicker('L1X/USDT');
  assert.strictEqual(f.calls[0].headers['ex-signature'], undefined);
  assert.strictEqual(f.calls[0].headers['ex-api-key'], undefined);
  assert.strictEqual(f.calls[0].body, '{"category":"spot","symbols":["l1x_usdt"]}');
  assert.strictEqual(t.last, 7.0113);
  assert.strictEqual(t.bid, undefined); // spot tickers carry no bid/ask
  assert.ok(Math.abs(t.percentage - -0.19) < 1e-9);
});

test('loadMarkets + precision: live L1X rules ($1 minimum, 0.0001 price, 0.01 qty)', async () => {
  const live = { symbol: 'l1x_usdt', baseCoin: 'l1x', quoteCoin: 'usdt', buyLimitPriceRatio: '50', sellLimitPriceRatio: '50', minOrderQty: '0.01', minOrderAmount: '1', pricePrecision: '0.0001', quantityPrecision: '0.01', status: 'online' };
  const { c } = client((path) => (path.endsWith('/time') ? ok({ serverTime: String(Date.now()) }) : ok({ list: [live] })));
  await c.loadMarkets();
  const m = c.market('L1X/USDT');
  assert.strictEqual(m.id, 'l1x_usdt');
  assert.strictEqual(c.market('l1x_usdt'), m);
  assert.strictEqual(m.limits.cost.min, 1);
  assert.strictEqual(m.limits.priceLimitPct.buy, 50);
  assert.strictEqual(c.priceToPrecision('L1X/USDT', 6.97204), '6.9720');
  assert.strictEqual(c.priceToPrecision('l1x_usdt', 6.97206), '6.9721');
  assert.strictEqual(c.amountToPrecision('L1X/USDT', 3.129), '3.12'); // amounts truncate
  assert.strictEqual(c.amountToPrecision('L1X/USDT', 0.29), '0.29');   // no float drift
});

test('order book levels become [price, qty] pairs', async () => {
  const { c, f } = client(() => ok({ symbol: 'l1x_usdt', snapshotTime: '1796273581995', bids: [{ price: '6.9697', quantity: '0.84' }], asks: [{ price: '7.0301', quantity: '9.69' }], lastPrice: '7.0113' }));
  const b = await c.fetchOrderBook('L1X/USDT');
  assert.deepStrictEqual(b.bids, [[6.9697, 0.84]]);
  assert.deepStrictEqual(b.asks, [[7.0301, 9.69]]);
  assert.strictEqual(JSON.parse(f.calls[0].body).depth, 100);
});

test('open orders: every page is read, grid ids come through as clientOrderId', async () => {
  const page = (n, from) => Array.from({ length: n }, (_, i) => ({ orderId: `o${from + i}`, orderLinkId: `grid_${from + i}`, side: 'SELL', symbol: 'l1x_usdt', orderStatus: 'NEW', price: '7.03', orderQty: '10', leavesQty: '10', cumExecQty: '0', createdTime: 1796273581995 }));
  const { c, f } = client((path, req, u) => {
    const cur = u.searchParams.get('cursor');
    if (!cur) return ok({ orders: page(100, 0), cursor: 'p2' });
    return ok({ orders: page(3, 100), cursor: '' });
  });
  const orders = await c.fetchOpenOrders('L1X/USDT');
  assert.strictEqual(orders.length, 103);
  assert.strictEqual(f.calls.length, 2);
  assert.strictEqual(f.calls[1].query, 'category=spot&cursor=p2&limit=100&symbol=l1x_usdt');
  const o = orders[0];
  assert.strictEqual(o.clientOrderId, 'grid_0');
  assert.strictEqual(o.info.custom_id, 'grid_0');
  assert.strictEqual(o.side, 'sell');
  assert.strictEqual(o.status, 'open');
  assert.strictEqual(o.remaining, 10);
  assert.strictEqual(o.symbol, 'L1X/USDT');
});

test('order detail: statuses map to ccxt and feed the grid fill check', async () => {
  const detail = (st, filled) => ok({ item: { orderId: 'x', side: 'SELL', orderQty: '10', cumExecQty: filled, orderStatus: st, orderPrice: '7.0421', avgPrice: filled === '0' ? '0' : '7.0421', symbol: 'l1x_usdt' } });
  let answer;
  const { c } = client(() => answer);

  answer = detail('CANCELED', '0'); // a cancel that timed out but went through
  assert.strictEqual(classifyGoneOrder(await c.fetchOrder('x', 'L1X/USDT'), 7.0421).action, 'CANCELLED');

  answer = detail('FILLED', '10');
  const filled = classifyGoneOrder(await c.fetchOrder('x', 'L1X/USDT'), 7.0421);
  assert.strictEqual(filled.action, 'FILLED');
  assert.strictEqual(filled.amount, 10);

  answer = detail('PARTIALLYFILLEDCANCELED', '2.5');
  const part = classifyGoneOrder(await c.fetchOrder('x', 'L1X/USDT'), 7.0421);
  assert.strictEqual(part.action, 'FILLED');
  assert.strictEqual(part.amount, 2.5);

  answer = detail('PARTIALLY_FILLED', '2.5'); // still on the book
  assert.strictEqual(classifyGoneOrder(await c.fetchOrder('x', 'L1X/USDT'), 7.0421).action, 'OPEN');
});

test('fetchOrdersByIds: 50 ids per call, comma-separated', async () => {
  const { c, f } = client((path, req) => {
    const ids = JSON.parse(req.body).orderId.split(',');
    return ok({ itemList: ids.map((id) => ({ orderId: id, orderStatus: 'CANCELED', cumExecQty: '0', orderQty: '1', side: 'BUY' })) });
  });
  const ids = Array.from({ length: 60 }, (_, i) => `id${i}`);
  const got = await c.fetchOrdersByIds(ids, 'L1X/USDT');
  assert.strictEqual(f.calls.length, 2);
  assert.strictEqual(JSON.parse(f.calls[0].body).orderId.split(',').length, 50);
  assert.strictEqual(got.length, 60);
  assert.strictEqual(got[59].status, 'canceled');
});

test('balances: available = free, frozen = used', async () => {
  const { c, f } = client(() => ok({ isMarginMode: true, accountId: 1, currencyWalletList: [
    { currency: 'USDT', walletBalance: '1000', availableBalance: '900', assetFrozenAmount: '100' },
    { currency: 'l1x', walletBalance: '50', availableBalance: '40', assetFrozenAmount: '10' }
  ] }));
  const b = await c.fetchBalance();
  assert.strictEqual(f.calls[0].query, 'category=spot');
  assert.deepStrictEqual(b.USDT, { free: 900, used: 100, total: 1000 });
  assert.deepStrictEqual(b.L1X, { free: 40, used: 10, total: 50 });
  assert.deepStrictEqual(await lbankSpotBalance(c), { USDT: { free: 900, used: 100 }, L1X: { free: 40, used: 10 } });
});

test('errors: non-200 code throws with LBank\'s code and message', async () => {
  const { c } = client(() => ({ code: 2022024, message: 'Order price cannot be higher than 4.68, the price limitation.', data: null }));
  await assert.rejects(c.createOrder('L1X/USDT', 'limit', 'buy', 1, 6.97), (e) => e.code === 2022024 && /price limitation/.test(e.message));
});

test('errors: an expired timestamp resyncs the clock and resends once', async () => {
  let creates = 0;
  const { c } = client((path) => {
    if (path.endsWith('/market/time')) return ok({ serverTime: String(Date.now()) });
    creates++;
    return creates === 1 ? { code: 1710007, message: 'Timestamp expired' } : ok({ orderId: 'o-2' });
  });
  const r = await c.createOrder('L1X/USDT', 'limit', 'sell', 1, 7.03);
  assert.strictEqual(r.id, 'o-2');
  assert.strictEqual(creates, 2);
});

test('market orders are refused before any request (market makers cannot use them)', async () => {
  const { c, f } = client(() => ok({}));
  await assert.rejects(c.createOrder('L1X/USDT', 'market', 'buy', 1), /only limit orders/);
  assert.strictEqual(f.calls.length, 0);
});

test('cancel and cancel-all send the order id / symbol', async () => {
  const { c, f } = client((path) => (path.endsWith('cancel-all') ? ok({ list: [{ orderId: 'a' }, { orderId: 'b' }], success: '1' }) : ok({ orderId: 'z' })));
  await c.cancelOrder('z', 'L1X/USDT');
  assert.strictEqual(f.calls[0].body, '{"category":"spot","symbol":"l1x_usdt","orderId":"z"}');
  const all = await c.cancelAllOrders('L1X/USDT');
  assert.strictEqual(f.calls[1].body, '{"category":"spot","symbol":"l1x_usdt"}');
  assert.deepStrictEqual(all.map((o) => o.id), ['a', 'b']);
});

test('helpers: plain numbers, steps, statuses, symbols', () => {
  assert.strictEqual(plain(0.1), '0.1');
  assert.strictEqual(plain(1e-7), '0.0000001');
  assert.strictEqual(plain(1.5e21), '1500000000000000000000');
  assert.strictEqual(plain('3.12'), '3.12');
  assert.strictEqual(toStep(6.97206, '0.0001', 'round'), '6.9721');
  assert.strictEqual(toStep(10, '1', 'truncate'), '10');
  assert.strictEqual(mapStatus('NEW'), 'open');
  assert.strictEqual(mapStatus('PARTIALLYFILLEDCANCELED'), 'canceled');
  assert.strictEqual(mapStatus(9), 'closed');
  assert.strictEqual(mapStatus('9'), 'closed');
  assert.strictEqual(mapStatus('WHATEVER'), undefined);
  assert.strictEqual(toId('L1X/USDT'), 'l1x_usdt');
  assert.strictEqual(toSymbol('l1x_usdt'), 'L1X/USDT');
  assert.strictEqual(parseOrder({ orderId: 1, orderQty: '5', cumExecQty: '2' }).remaining, 3);
});

test('switch: v2 by default, per-account overrides, V3 keys preferred in V3 mode', () => {
  assert.strictEqual(lbankVersion('grid', {}), 'v2');
  assert.strictEqual(lbankVersion('grid', { LBANK_API_VERSION: 'v3' }), 'v3');
  assert.strictEqual(lbankVersion('grid', { LBANK_API_VERSION: 'v3', LBANK_GRID_API_VERSION: 'v2' }), 'v2');
  assert.strictEqual(lbankVersion('volume', { LBANK_VOLUME_API_VERSION: 'V3' }), 'v3');
  assert.strictEqual(lbankVersion(undefined, { LBANK_GRID_API_VERSION: 'v3' }), 'v2');
  const env = { LBANK_GRID_API_KEY: 'old', LBANK_V3_GRID_API_KEY: 'new' };
  assert.strictEqual(lbankEnv('LBANK_GRID_API_KEY', 'v3', env), 'new');
  assert.strictEqual(lbankEnv('LBANK_GRID_API_KEY', 'v2', env), 'old');
  assert.strictEqual(lbankEnv('LBANK_BOT_A_API_KEY', 'v3', { LBANK_BOT_A_API_KEY: 'same' }), 'same'); // upgraded in place
  const c3 = createLbankClient({ account: 'grid', keyEnv: 'LBANK_GRID_API_KEY', secretEnv: 'LBANK_GRID_SECRET', env: { LBANK_API_VERSION: 'v3', ...env, LBANK_GRID_SECRET: 's' } });
  assert.strictEqual(c3.apiVersion, 'v3');
  assert.strictEqual(c3.apiKey, 'new');
  const c2 = createLbankClient({ account: 'grid', keyEnv: 'LBANK_GRID_API_KEY', secretEnv: 'LBANK_GRID_SECRET', env: { ...env, LBANK_GRID_SECRET: 's' } });
  assert.strictEqual(c2.apiVersion, 'v2');
  assert.strictEqual(c2.id, 'lbank');
  assert.strictEqual(c2.has.fetchCurrencies, false);
});

test('requests are spaced out (10/s limit)', async () => {
  const { c, f } = client(() => ok({ serverTime: '1' }), { minGapMs: 40 });
  const t0 = Date.now();
  await Promise.all([c.fetchTime(), c.fetchTime(), c.fetchTime()]);
  assert.ok(Date.now() - t0 >= 75, 'three calls take at least two gaps');
  assert.strictEqual(f.calls.length, 3);
});

test('HMAC uses the secret as given (sanity check against node crypto)', () => {
  const payload = 'GET\n/api/v3/order/realtime\ncategory=spot\n\n1\n2';
  assert.strictEqual(v3.sign('k', payload), crypto.createHmac('sha256', 'k').update(payload).digest('hex'));
});
