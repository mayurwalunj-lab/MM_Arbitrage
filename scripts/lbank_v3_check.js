'use strict';

// LBank V3 key check, before switching any bot to V3.
//
// READ-ONLY (default): never places or cancels an order.
//   node scripts/lbank_v3_check.js            # every account with a key: grid, botA, botB, test
//   node scripts/lbank_v3_check.js test       # one account (grid | botA | botB | test)
//   Per account: clock offset, wallet balance (USDT / L1X), open L1X orders
//   (how many are grid_ orders), and one order lookup if there is an open order.
//
// ORDER TESTS (place REAL orders — you run these, each asks you to type YES):
//   node scripts/lbank_v3_check.js test --order-test [--side buy|sell]
//     Places one ~$1.20 limit order 10% away from the market (does not fill),
//     finds it in the open orders with its custom id, looks it up (single and
//     batch), cancels it and checks it shows as cancelled with nothing filled.
//     On the test account it also checks cancel-all with a second order.
//   node scripts/lbank_v3_check.js test --fill-test [--side buy|sell]
//     Places one ~$1.20 order AT the best ask (buy) / bid (sell) so it fills,
//     then checks LBank reports it filled and the balance moved. Costs a fee
//     of about $0.001; the $1.20 is swapped, not lost.
//   node scripts/lbank_v3_check.js test --multi-test [--side buy|sell]
//     Test account only. Nothing fills — every order is 10%+ from the market:
//     1. an order 60% away (past LBank's ±50% price limit, on the side where it
//        could never fill) should be rejected with a "price limit" reason
//     2. three minimum-size orders 10% / 12% / 14% away, found in the open
//        orders and in ONE batch lookup (the grid checks up to 50 at a time)
//     3. the balance while they are open: which field LBank reports as locked
//     4. an order bigger than the free balance should be rejected as "funds"
//     5. cancel-all, then all three show cancelled (fill check: CANCELLED)
//   node scripts/lbank_v3_check.js test --load-test
//     Test account only, a grid refresh's worth of calls, faster than the grid
//     makes them. Nothing fills: 15 minimum-size sells 10-14% above and up to
//     3 buys 10-14% below the market, placed back to back, found in the open
//     orders and in one batch lookup, 5 rounds of ticker / balance / open
//     orders, then each cancelled one by one. Reports every call's time and
//     any "too many visits" (rate limit) errors. Needs ~2.1 L1X and ~$3.30 USDT
//     (fewer buys if the USDT is short).
//   Options: --yes (no prompt), --live-account (allow order and fill tests on
//   grid / botA / botB — normally only the separate test account).
//   Every test order is at most $3 (the step-4 order is meant to be rejected;
//   it is at most $40 and 20% from the market), and anything placed is
//   cancelled if a step goes wrong.
//
// Keys: LBANK_V3_<NAME> when set, else LBANK_<NAME>, e.g. LBANK_V3_TEST_API_KEY
// / LBANK_V3_TEST_SECRET for the test account (see shared/lbank_client.js).

const { LbankV3 } = require('../shared/lbank_v3');
const { lbankEnv } = require('../shared/lbank_client');
const { classifyGoneOrder } = require('../lbank/gridFills');
const { lastReason } = require('../alerts/checks');

const PAIR = 'L1X/USDT';
const TEST_USD = 1.2;      // size of each test order
const MAX_TEST_USD = 3;    // hard cap per test order
const MAX_PROBE_USD = 40;  // cap for the --multi-test order that must be rejected for funds
const MULTI_STEPS = [0.10, 0.12, 0.14]; // --multi-test: distance of each resting order
const LIMIT_PROBE = 0.60;  // --multi-test: 60% away, past LBank's ±50% price limit
const FUNDS_PROBE = 0.20;  // --multi-test: the too-big order sits 20% away
const LOAD_SELLS = 15;     // --load-test: like the grid's 15 sells
const LOAD_BUYS = 3;       // --load-test: like the grid's 3 buys
const LOAD_NEAR = 0.10;    // --load-test: orders sit 10% ...
const LOAD_FAR = 0.14;     // ... to 14% from the market
const LOAD_READ_ROUNDS = 5;
const RATE_LIMIT_RE = /2020020|too many (visits|requests)|\b429\b/i;
const ACCOUNTS = {
  grid: ['LBANK_GRID_API_KEY', 'LBANK_GRID_SECRET'],
  botA: ['LBANK_BOT_A_API_KEY', 'LBANK_BOT_A_SECRET'],
  botB: ['LBANK_BOT_B_API_KEY', 'LBANK_BOT_B_SECRET'],
  test: ['LBANK_TEST_API_KEY', 'LBANK_TEST_SECRET']
};

const num = (x) => +Number(x).toFixed(6); // print balances without float noise
const mask = (k) => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '(not set)');
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const a = { account: null, orderTest: false, fillTest: false, multiTest: false, loadTest: false, side: 'buy', yes: false, liveAccount: false, bad: null };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--order-test') a.orderTest = true;
    else if (x === '--fill-test') a.fillTest = true;
    else if (x === '--multi-test') a.multiTest = true;
    else if (x === '--load-test') a.loadTest = true;
    else if (x === '--yes') a.yes = true;
    else if (x === '--live-account') a.liveAccount = true;
    else if (x === '--side') a.side = String(argv[++i] || '').toLowerCase();
    else if (x.startsWith('--side=')) a.side = x.slice(7).toLowerCase();
    else if (!x.startsWith('--') && !a.account) a.account = x;
    else a.bad = `unknown option ${x}`;
  }
  if (!['buy', 'sell'].includes(a.side)) a.bad = 'use --side buy or --side sell';
  if (a.account && !ACCOUNTS[a.account]) a.bad = `unknown account ${a.account} (use grid, botA, botB or test)`;
  if ((a.orderTest || a.fillTest || a.multiTest || a.loadTest) && !a.account) a.bad = 'name the account for an order test, e.g. "test --order-test"';
  else if (a.multiTest && a.account !== 'test') a.bad = '--multi-test runs only on the test account (it uses cancel-all)';
  else if (a.loadTest && a.account !== 'test') a.bad = '--load-test runs only on the test account (it places 18 orders and may use cancel-all)';
  else if ((a.orderTest || a.fillTest) && a.account !== 'test' && !a.liveAccount) {
    a.bad = `order tests run on the separate test account; add --live-account to run them on ${a.account}`;
  }
  return a;
}

// A 36-character custom order id (V3 orderLinkId), like the grid's ids.
function testOrderId(prefix = 'v3test_') {
  let id = prefix + Date.now() + '_';
  while (id.length < 36) id += Math.random().toString(36).slice(2);
  return id.slice(0, 36);
}

// Amount for about `usd` at `price`, rounded UP to the quantity step so it
// clears LBank's $1 minimum; refuses anything over MAX_TEST_USD.
function sizeFor(c, price, usd) {
  const m = c.market(PAIR);
  const step = Number(m.amountStep) || 0.01;
  const decimals = (String(m.amountStep).split('.')[1] || '').length;
  const minCost = (m.limits.cost.min || 1) * 1.05;
  const minQty = m.limits.amount.min || step;
  const units = Math.ceil(Math.max(usd / price, minCost / price, minQty) / step - 1e-9);
  const amount = (units * step).toFixed(decimals);
  const cost = Number(amount) * Number(price);
  if (!(cost > 0) || cost > MAX_TEST_USD) throw new Error(`test order would be $${cost.toFixed(2)} (max $${MAX_TEST_USD})`);
  return { amount, cost };
}

async function bestPrices(c) {
  const [book, t] = await Promise.all([c.fetchOrderBook(PAIR, 5), c.fetchTicker(PAIR)]);
  const bid = book.bids[0] ? book.bids[0][0] : null;
  const ask = book.asks[0] ? book.asks[0][0] : null;
  return { bid, ask, last: t.last };
}

async function checkFunds(c, side, amount, cost) {
  const b = await c.fetchBalance();
  const usdt = (b.USDT && b.USDT.free) || 0;
  const l1x = (b.L1X && b.L1X.free) || 0;
  if (side === 'buy' && usdt < cost) throw new Error(`need $${cost.toFixed(2)} free USDT, have $${usdt}`);
  if (side === 'sell' && l1x < Number(amount)) throw new Error(`need ${amount} free L1X, have ${l1x}`);
  const l1xTotal = l1x + ((b.L1X && b.L1X.used) || 0);
  return { usdt, l1x, l1xTotal };
}

// Ask the operator to type YES (skipped with --yes).
async function confirm(text, yes, out) {
  out(`\n⚠️  ${text}`);
  if (yes) { out('   --yes given: going ahead'); return true; }
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((r) => rl.question('   Type YES to place it: ', r));
  rl.close();
  return answer.trim() === 'YES';
}

// Poll until `fn` returns a truthy value or the attempts run out.
async function until(fn, { tries = 6, gapMs = 1000, sleep = realSleep } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (last) return last;
    if (i < tries - 1) await sleep(gapMs);
  }
  return last;
}

function stepper(out) {
  const s = { ok: true };
  s.run = async (label, fn) => {
    try { const r = await fn(); out(`   ✅ ${label}${r ? `: ${r}` : ''}`); return true; }
    catch (e) { s.ok = false; out(`   ❌ ${label}: ${e.message}`); return false; }
  };
  return s;
}

async function readOnlyCheck(c, out) {
  const s = stepper(out);
  await s.run('clock', async () => `offset ${await c.syncTime()} ms vs LBank`);
  await s.run('balance', async () => {
    const b = await c.fetchBalance();
    const f = (x) => (x ? `${x.free} free + ${x.used} locked` : '0');
    return `USDT ${f(b.USDT)} | L1X ${f(b.L1X)}`;
  });
  let first = null;
  await s.run('open orders', async () => {
    const o = await c.fetchOpenOrders(PAIR);
    first = o[0] || null;
    const grid = o.filter((x) => String(x.clientOrderId || '').startsWith('grid_')).length;
    return `${o.length} open (${grid} grid_), buys ${o.filter((x) => x.side === 'buy').length}, sells ${o.filter((x) => x.side === 'sell').length}`;
  });
  if (first) {
    await s.run('order lookup', async () => {
      const d = await c.fetchOrder(first.id, PAIR);
      return `${d.id} ${d.side} ${d.amount} @ ${d.price} status ${d.status} filled ${d.filled}`;
    });
  }
  return s.ok;
}

// Place one resting order (10% away, does not fill), then read, look up,
// cancel and verify. Always cancels what it placed if a step fails.
async function placeAndCancel(c, side, out, { sleep = realSleep, label = 'order' } = {}) {
  const s = stepper(out);
  const { bid, ask, last } = await bestPrices(c);
  const ref = side === 'buy' ? Math.min(bid || last, last) : Math.max(ask || last, last);
  const price = c.priceToPrecision(PAIR, ref * (side === 'buy' ? 0.9 : 1.1));
  const { amount, cost } = sizeFor(c, Number(price), TEST_USD);
  await checkFunds(c, side, amount, cost);
  const cid = testOrderId();
  let id = null;
  let cancelled = false;
  try {
    const ok = await s.run(`place ${label}: ${side} ${amount} L1X @ $${price} (~$${cost.toFixed(2)}, 10% from market)`, async () => {
      const r = await c.createOrder(PAIR, 'limit', side, amount, price, { clientOrderId: cid });
      id = r.id;
      if (!id) throw new Error('no order id returned');
      return `order ${id}`;
    });
    if (!ok) return s.ok;
    await s.run('shows in open orders, custom id kept', async () => {
      const mine = await until(async () => (await c.fetchOpenOrders(PAIR)).find((o) => String(o.id) === String(id)), { sleep });
      if (!mine) throw new Error('not in the open orders after 6s');
      if (mine.clientOrderId !== cid) throw new Error(`custom id came back as "${mine.clientOrderId}" (sent "${cid}") — the grid finds its orders by this id`);
      return `${mine.side} ${mine.amount} @ ${mine.price}, id ${cid.length} chars`;
    });
    await s.run('order lookup', async () => {
      const d = await c.fetchOrder(id, PAIR);
      if (d.status !== 'open') throw new Error(`status ${d.status} (expected open)`);
      return `status open, filled ${d.filled}`;
    });
    if (typeof c.fetchOrdersByIds === 'function') {
      await s.run('batch lookup (grid fill check)', async () => {
        const list = await c.fetchOrdersByIds([id], PAIR);
        if (!list.find((o) => String(o.id) === String(id))) throw new Error('order not returned');
        return `${list.length} returned`;
      });
    }
    cancelled = await s.run('cancel', async () => { await c.cancelOrder(id, PAIR); });
    await s.run('shows cancelled, nothing filled (grid fill check says CANCELLED)', async () => {
      const d = await until(async () => { const o = await c.fetchOrder(id, PAIR); return o.status === 'canceled' ? o : null; }, { sleep });
      if (!d) throw new Error('not cancelled after 6s');
      const verdict = classifyGoneOrder(d, Number(price)).action;
      if (verdict !== 'CANCELLED') throw new Error(`fill check says ${verdict}`);
      return `status ${d.status}, filled ${d.filled}`;
    });
    await s.run('gone from open orders', async () => {
      const left = await until(async () => !(await c.fetchOpenOrders(PAIR)).some((o) => String(o.id) === String(id)), { sleep });
      if (!left) throw new Error('still listed as open');
    });
  } finally {
    if (id && !cancelled) {
      try { await c.cancelOrder(id, PAIR); out(`   🧹 cancelled test order ${id} after the failure`); }
      catch (e) { out(`   ⚠️ could not cancel test order ${id}: ${e.message} — cancel it on the LBank website`); }
    }
  }
  return s.ok;
}

// cancel-all (the volume bot's shutdown): only on the test account, since it
// cancels every open order of the account, manual ones included.
async function cancelAllCheck(c, side, out, { sleep = realSleep } = {}) {
  const s = stepper(out);
  const { bid, ask, last } = await bestPrices(c);
  const ref = side === 'buy' ? Math.min(bid || last, last) : Math.max(ask || last, last);
  const price = c.priceToPrecision(PAIR, ref * (side === 'buy' ? 0.9 : 1.1));
  const { amount, cost } = sizeFor(c, Number(price), TEST_USD);
  await checkFunds(c, side, amount, cost);
  let id = null;
  let cleared = false;
  try {
    if (!(await s.run(`place 2nd order: ${side} ${amount} @ $${price}`, async () => { id = (await c.createOrder(PAIR, 'limit', side, amount, price, { clientOrderId: testOrderId() })).id; return `order ${id}`; }))) return s.ok;
    await until(async () => (await c.fetchOpenOrders(PAIR)).some((o) => String(o.id) === String(id)), { sleep });
    cleared = await s.run('cancel-all', async () => `${(await c.cancelAllOrders(PAIR)).length} cancelled`);
    await s.run('nothing left open', async () => {
      const empty = await until(async () => (await c.fetchOpenOrders(PAIR)).length === 0, { sleep });
      if (!empty) throw new Error('orders still open');
    });
  } finally {
    if (id && !cleared) {
      try { await c.cancelOrder(id, PAIR); out(`   🧹 cancelled test order ${id} after the failure`); }
      catch (e) { out(`   ⚠️ could not cancel test order ${id}: ${e.message} — cancel it on the LBank website`); }
    }
  }
  return s.ok;
}

// One small order AT the best ask (buy) / bid (sell), so it fills.
async function fillTest(c, side, out, { sleep = realSleep } = {}) {
  const s = stepper(out);
  const { bid, ask } = await bestPrices(c);
  const px = side === 'buy' ? ask : bid;
  if (!px) throw new Error(`no ${side === 'buy' ? 'ask' : 'bid'} in the book`);
  const price = c.priceToPrecision(PAIR, px);
  const { amount, cost } = sizeFor(c, Number(price), TEST_USD);
  const before = await checkFunds(c, side, amount, cost);
  let id = null;
  let done = false;
  try {
    if (!(await s.run(`place ${side} ${amount} L1X @ $${price} (~$${cost.toFixed(2)}, at the ${side === 'buy' ? 'best ask' : 'best bid'})`, async () => {
      id = (await c.createOrder(PAIR, 'limit', side, amount, price, { clientOrderId: testOrderId() })).id;
      return `order ${id}`;
    }))) return s.ok;
    let final = null;
    await s.run('LBank reports it filled (grid fill check says FILLED)', async () => {
      final = await until(async () => { const o = await c.fetchOrder(id, PAIR); return o.status === 'closed' ? o : null; }, { tries: 15, sleep });
      if (!final) {
        const o = await c.fetchOrder(id, PAIR);
        throw new Error(`not filled within 15s (status ${o.status}, filled ${o.filled}) — someone took the price first; run again`);
      }
      done = true;
      const v = classifyGoneOrder(final, Number(price));
      if (v.action !== 'FILLED') throw new Error(`fill check says ${v.action}`);
      return `filled ${v.amount} @ $${v.price.toFixed(4)} = $${v.valueUsdt.toFixed(2)}`;
    });
    if (final) {
      await s.run('balance moved', async () => {
        const after = await until(async () => {
          const b = await c.fetchBalance();
          const l1x = (b.L1X && (b.L1X.free + b.L1X.used)) || 0;
          const moved = side === 'buy' ? l1x > before.l1xTotal + 1e-9 : l1x < before.l1xTotal - 1e-9;
          return moved ? b : null;
        }, { sleep });
        if (!after) throw new Error('L1X balance did not change');
        return `USDT ${before.usdt} → ${after.USDT ? after.USDT.free : 0} | L1X ${before.l1x} → ${after.L1X ? after.L1X.free : 0}`;
      });
    }
  } finally {
    if (id && !done) {
      try { await c.cancelOrder(id, PAIR); out(`   🧹 cancelled the unfilled rest of test order ${id}`); }
      catch (e) { out(`   ⚠️ could not cancel test order ${id}: ${e.message} — check it on the LBank website`); }
    }
  }
  return s.ok;
}

// The raw wallet row LBank sent for a currency (fetchBalance keeps it in info).
function walletRow(b, cur) {
  const list = (b && b.info && b.info.currencyWalletList) || [];
  return list.find((w) => String(w.currency || '').toUpperCase() === cur) || null;
}

// Place an order that LBank should refuse. Returns the reason kind the alerts
// would give the error ('limit', 'funds', ...), or null if LBank accepted it —
// then it is cancelled straight away.
async function expectRejected(c, side, amount, price, out) {
  let placed = null;
  try {
    placed = await c.createOrder(PAIR, 'limit', side, amount, price, { clientOrderId: testOrderId() });
  } catch (e) {
    const r = lastReason([e.message]);
    return { rejected: true, kind: r ? r.kind : null, message: e.message };
  }
  try { await c.cancelOrder(placed.id, PAIR); out(`   🧹 LBank accepted it — cancelled order ${placed.id}`); }
  catch (e) { out(`   ⚠️ LBank accepted it and the cancel failed: ${e.message} — cancel order ${placed.id} on the LBank website`); }
  return { rejected: false, id: placed.id };
}

// Several orders at once, the locked balance, and two orders LBank must refuse.
// Nothing fills: resting orders are 10%+ from the market, the refused ones are
// 20% / 60% away on the side where they could not fill even if accepted.
async function multiTest(c, side, out, { sleep = realSleep } = {}) {
  const s = stepper(out);
  const { bid, ask, last } = await bestPrices(c);
  const ref = side === 'buy' ? Math.min(bid || last, last) : Math.max(ask || last, last);
  const away = (pct) => c.priceToPrecision(PAIR, ref * (side === 'buy' ? 1 - pct : 1 + pct));
  const cur = side === 'buy' ? 'USDT' : 'L1X';

  const plan = MULTI_STEPS.map((pct) => { const price = away(pct); return { pct, price, ...sizeFor(c, Number(price), 0) }; });
  const need = side === 'buy' ? plan.reduce((t, o) => t + o.cost, 0) : plan.reduce((t, o) => t + Number(o.amount), 0);
  const startBal = await c.fetchBalance();
  const startFree = (startBal[cur] && startBal[cur].free) || 0;
  if (startFree < need) throw new Error(`need ${side === 'buy' ? '$' + need.toFixed(2) : need.toFixed(2)} free ${cur} for three orders, have ${startFree}`);

  // 1. Past the price limit. A buy 60% under / sell 60% over the market could
  //    never fill even if LBank took it.
  await s.run(`price limit: ${side} 60% from the market is refused`, async () => {
    const price = away(LIMIT_PROBE);
    const { amount } = sizeFor(c, Number(price), 0);
    const r = await expectRejected(c, side, amount, price, out);
    if (!r.rejected) throw new Error(`LBank accepted ${side} ${amount} @ $${price} (the ±50% limit may only apply on the other side) — cancelled`);
    if (r.kind !== 'limit') throw new Error(`refused, but the alerts would call it "${r.kind}", not "limit": ${r.message}`);
    return `alerts reason "limit" — ${r.message}`;
  });

  const placed = [];
  let cleared = false;
  try {
    // 2. Three resting orders, found in the open orders and in one batch lookup.
    for (const o of plan) {
      const cid = testOrderId();
      const ok = await s.run(`place ${side} ${o.amount} L1X @ $${o.price} (~$${o.cost.toFixed(2)}, ${Math.round(o.pct * 100)}% from market)`, async () => {
        const r = await c.createOrder(PAIR, 'limit', side, o.amount, o.price, { clientOrderId: cid });
        if (!r.id) throw new Error('no order id returned');
        placed.push({ ...o, id: String(r.id), cid });
        return `order ${r.id}`;
      });
      if (!ok) return s.ok;
    }
    await s.run('all 3 in open orders, custom ids kept', async () => {
      const ids = new Set(placed.map((p) => p.id));
      const mine = await until(async () => {
        const open = (await c.fetchOpenOrders(PAIR)).filter((x) => ids.has(String(x.id)));
        return open.length === placed.length ? open : null;
      }, { sleep });
      if (!mine) throw new Error('not all 3 listed as open after 6s');
      const bad = mine.filter((x) => x.clientOrderId !== placed.find((p) => p.id === String(x.id)).cid);
      if (bad.length) throw new Error(`${bad.length} custom id(s) came back changed — the grid finds its orders by this id`);
      return `${mine.length} open`;
    });
    await s.run('batch lookup of all 3 in one call (grid fill check)', async () => {
      const list = await c.fetchOrdersByIds(placed.map((p) => p.id), PAIR);
      const found = placed.filter((p) => list.some((o) => String(o.id) === p.id && o.status === 'open'));
      if (found.length !== placed.length) throw new Error(`${found.length} of ${placed.length} returned as open`);
      return `${found.length} returned, all open`;
    });

    // 3. Locked balance: which field LBank fills while orders are open.
    const lockedWant = side === 'buy' ? placed.reduce((t, p) => t + Number(p.amount) * Number(p.price), 0) : placed.reduce((t, p) => t + Number(p.amount), 0);
    const close = (x) => Math.abs(x - lockedWant) <= lockedWant * 0.02 + 1e-6;
    let freeNow = null;
    await s.run(`locked ${cur} while the orders are open`, async () => {
      const b = await until(async () => { const x = await c.fetchBalance(); return close((x[cur] && x[cur].used) || 0) ? x : null; }, { sleep });
      const x = b || await c.fetchBalance();
      const row = walletRow(x, cur) || {};
      freeNow = (x[cur] && x[cur].free) || 0;
      const detail = `expected ~${lockedWant.toFixed(4)} | assetFrozenAmount ${row.assetFrozenAmount} | lockedAmount ${row.lockedAmount} | available ${num(startFree)} → ${num(freeNow)}`;
      if (b) return `our balance reads ${num(x[cur].used)} locked (${detail})`;
      if (close(Number(row.lockedAmount) || 0)) throw new Error(`we read ${(x[cur] && x[cur].used) || 0} locked, but LBank puts it in lockedAmount — shared/lbank_v3.js fetchBalance should read lockedAmount (${detail})`);
      throw new Error(`locked amount not where expected (${detail})`);
    });

    // 4. Bigger than the free balance: LBank should refuse it as "funds".
    await s.run(`order bigger than the free ${cur} is refused`, async () => {
      const free = freeNow != null ? freeNow : (((await c.fetchBalance())[cur] || {}).free || 0);
      const price = away(FUNDS_PROBE);
      const m = c.market(PAIR);
      const step = Number(m.amountStep) || 0.01;
      const decimals = (String(m.amountStep).split('.')[1] || '').length;
      const minQty = Math.max(((m.limits.cost.min || 1) * 1.05) / Number(price), m.limits.amount.min || step);
      const wantQty = side === 'buy' ? Math.max((free * 1.5 + 0.5) / Number(price), minQty) : Math.max(free * 1.5 + step, minQty);
      const amount = (Math.ceil(wantQty / step - 1e-9) * step).toFixed(decimals);
      const cost = Number(amount) * Number(price);
      if (cost > MAX_PROBE_USD) return `skipped — ${amount} L1X (~$${cost.toFixed(2)}) is over the $${MAX_PROBE_USD} cap for this check`;
      const r = await expectRejected(c, side, amount, price, out);
      if (!r.rejected) throw new Error(`LBank accepted ${side} ${amount} @ $${price} with only ${num(free)} ${cur} free — cancelled`);
      if (r.kind !== 'funds') throw new Error(`refused, but the alerts would call it "${r.kind}", not "funds": ${r.message}`);
      return `${side} ${amount} @ $${price} (~$${cost.toFixed(2)}, ${num(free)} ${cur} free) — alerts reason "funds" — ${r.message}`;
    });

    // 5. cancel-all, then every order shows cancelled with nothing filled.
    cleared = await s.run('cancel-all', async () => `${(await c.cancelAllOrders(PAIR)).length} cancelled`);
    await s.run('all 3 show cancelled, nothing filled (grid fill check says CANCELLED)', async () => {
      const list = await until(async () => {
        const l = await c.fetchOrdersByIds(placed.map((p) => p.id), PAIR);
        return l.length === placed.length && l.every((o) => o.status === 'canceled') ? l : null;
      }, { sleep });
      if (!list) throw new Error('not all cancelled after 6s');
      const wrong = list.filter((o) => classifyGoneOrder(o, Number(o.price)).action !== 'CANCELLED');
      if (wrong.length) throw new Error(`${wrong.length} not seen as CANCELLED by the fill check`);
      return `${list.length} cancelled, filled 0`;
    });
    await s.run('nothing left open', async () => {
      const empty = await until(async () => (await c.fetchOpenOrders(PAIR)).length === 0, { sleep });
      if (!empty) throw new Error('orders still open');
    });
  } finally {
    if (!cleared) {
      for (const p of placed) {
        try { await c.cancelOrder(p.id, PAIR); out(`   🧹 cancelled test order ${p.id} after the failure`); }
        catch (e) { out(`   ⚠️ could not cancel test order ${p.id}: ${e.message} — cancel it on the LBank website`); }
      }
    }
  }
  return s.ok;
}

// A grid refresh's worth of calls on the test account, back to back (the grid
// spreads them over 5 minutes, so this is harder on the rate limit than the
// grid is). Nothing fills: every order is 10-14% from the market. Anything
// still open at the end is cancelled.
async function loadTest(c, out, { sleep = realSleep, sells = LOAD_SELLS, buys = LOAD_BUYS, now = () => Date.now() } = {}) {
  const s = stepper(out);
  const calls = [];
  const timed = async (kind, fn) => {
    const t0 = now();
    try { const r = await fn(); calls.push({ kind, ms: now() - t0, ok: true }); return r; }
    catch (e) { calls.push({ kind, ms: now() - t0, ok: false, msg: String(e.message || e) }); throw e; }
  };

  const { bid, ask, last } = await bestPrices(c);
  const hi = Math.max(ask || last, last);
  const lo = Math.min(bid || last, last);
  const pctAt = (i, n) => LOAD_NEAR + ((LOAD_FAR - LOAD_NEAR) * i) / Math.max(1, n - 1);
  const sellPlan = Array.from({ length: sells }, (_, i) => { const price = c.priceToPrecision(PAIR, hi * (1 + pctAt(i, sells))); return { side: 'sell', price, ...sizeFor(c, Number(price), 0) }; });
  let buyPlan = Array.from({ length: buys }, (_, i) => { const price = c.priceToPrecision(PAIR, lo * (1 - pctAt(i, buys))); return { side: 'buy', price, ...sizeFor(c, Number(price), 0) }; });

  const bal = await c.fetchBalance();
  const freeL1x = (bal.L1X && bal.L1X.free) || 0;
  const freeUsdt = (bal.USDT && bal.USDT.free) || 0;
  const needL1x = sellPlan.reduce((t, o) => t + Number(o.amount), 0);
  if (freeL1x < needL1x) throw new Error(`need ${num(needL1x)} free L1X for ${sells} sells, have ${num(freeL1x)}`);
  let usdtLeft = freeUsdt;
  buyPlan = buyPlan.filter((o) => { if (o.cost <= usdtLeft) { usdtLeft -= o.cost; return true; } return false; });
  if (buyPlan.length < buys) out(`   ℹ️  only ${buyPlan.length} of ${buys} buys fit in ${num(freeUsdt)} free USDT`);
  const plan = [...sellPlan, ...buyPlan];

  const placed = [];
  const cancelled = new Set();
  try {
    await s.run(`place ${plan.length} orders back to back (${sellPlan.length} sells ${LOAD_NEAR * 100}-${LOAD_FAR * 100}% above, ${buyPlan.length} buys ${LOAD_NEAR * 100}-${LOAD_FAR * 100}% below)`, async () => {
      const t0 = now();
      const refused = [];
      for (const o of plan) {
        try {
          const r = await timed('place', () => c.createOrder(PAIR, 'limit', o.side, o.amount, o.price, { clientOrderId: testOrderId('v3load_') }));
          if (!r.id) throw new Error('no order id returned');
          placed.push({ ...o, id: String(r.id) });
        } catch (e) { refused.push(e.message); }
      }
      const secs = ((now() - t0) / 1000).toFixed(1);
      if (refused.length) throw new Error(`${placed.length} of ${plan.length} placed in ${secs}s; refused: ${[...new Set(refused)].join(' | ')}`);
      return `${placed.length} placed in ${secs}s`;
    });
    if (!placed.length) return s.ok;
    const ids = placed.map((p) => p.id);

    await s.run(`all ${placed.length} in the open orders`, async () => {
      const seen = await until(async () => {
        const open = new Set((await timed('open orders', () => c.fetchOpenOrders(PAIR))).map((o) => String(o.id)));
        return ids.every((id) => open.has(id));
      }, { sleep });
      if (!seen) throw new Error('not all listed as open after 6s');
      return `${placed.length} open`;
    });
    await s.run(`batch lookup of all ${placed.length} in one call (grid fill check)`, async () => {
      const list = await timed('batch lookup', () => c.fetchOrdersByIds(ids, PAIR));
      const open = list.filter((o) => ids.includes(String(o.id)) && o.status === 'open').length;
      if (open !== placed.length) throw new Error(`${open} of ${placed.length} returned as open`);
      return `${open} returned, all open`;
    });
    await s.run(`${LOAD_READ_ROUNDS} rounds of ticker + balance + open orders`, async () => {
      for (let i = 0; i < LOAD_READ_ROUNDS; i++) {
        await timed('ticker', () => c.fetchTicker(PAIR));
        await timed('balance', () => c.fetchBalance());
        await timed('open orders', () => c.fetchOpenOrders(PAIR));
      }
      return `${LOAD_READ_ROUNDS * 3} reads`;
    });
    await s.run(`cancel all ${placed.length} one by one (as the grid does)`, async () => {
      const t0 = now();
      const failed = [];
      for (const p of placed) {
        try { await timed('cancel', () => c.cancelOrder(p.id, PAIR)); cancelled.add(p.id); }
        catch (e) { failed.push(e.message); }
      }
      const secs = ((now() - t0) / 1000).toFixed(1);
      if (failed.length) throw new Error(`${cancelled.size} of ${placed.length} cancelled in ${secs}s; failed: ${[...new Set(failed)].join(' | ')}`);
      return `${cancelled.size} cancelled in ${secs}s`;
    });
    await s.run('all show cancelled, nothing filled (grid fill check says CANCELLED)', async () => {
      const list = await until(async () => {
        const l = await timed('batch lookup', () => c.fetchOrdersByIds(ids, PAIR));
        return l.length === ids.length && l.every((o) => o.status === 'canceled') ? l : null;
      }, { sleep });
      if (!list) throw new Error('not all cancelled after 6s');
      const filled = list.filter((o) => Number(o.filled) > 0).length;
      const wrong = list.filter((o) => classifyGoneOrder(o, Number(o.price)).action !== 'CANCELLED').length;
      if (filled || wrong) throw new Error(`${filled} with fills, ${wrong} not seen as CANCELLED by the fill check`);
      return `${list.length} cancelled, filled 0`;
    });
    await s.run('nothing left open', async () => {
      const empty = await until(async () => (await timed('open orders', () => c.fetchOpenOrders(PAIR))).length === 0, { sleep });
      if (!empty) throw new Error('orders still open');
    });
  } finally {
    const left = placed.filter((p) => !cancelled.has(p.id));
    if (left.length) {
      try { await c.cancelAllOrders(PAIR); out(`   🧹 cancelled ${left.length} leftover test order(s) with cancel-all`); }
      catch (e) {
        for (const p of left) {
          try { await c.cancelOrder(p.id, PAIR); out(`   🧹 cancelled test order ${p.id}`); }
          catch (e2) { out(`   ⚠️ could not cancel test order ${p.id}: ${e2.message} — cancel it on the LBank website`); }
        }
      }
    }
  }

  // Timing and rate limits over every call this test made.
  const byKind = new Map();
  for (const x of calls) { const k = byKind.get(x.kind) || []; k.push(x); byKind.set(x.kind, k); }
  for (const [kind, xs] of byKind) {
    const ms = xs.map((x) => x.ms);
    const avg = Math.round(ms.reduce((t, v) => t + v, 0) / ms.length);
    const bad = xs.filter((x) => !x.ok).length;
    out(`   ⏱️  ${kind}: ${xs.length} call(s), avg ${avg} ms, max ${Math.max(...ms)} ms${bad ? `, ${bad} failed` : ''}`);
  }
  await s.run(`no rate-limit errors in ${calls.length} calls`, async () => {
    const limited = calls.filter((x) => !x.ok && RATE_LIMIT_RE.test(x.msg));
    if (limited.length) throw new Error(`${limited.length} call(s) hit LBank's rate limit: ${limited[0].msg}`);
    const other = calls.filter((x) => !x.ok).length;
    return other ? `${other} other failure(s), see above` : 'none';
  });
  return s.ok;
}

function clientFor(name) {
  const [keyEnv, secretEnv] = ACCOUNTS[name];
  const apiKey = lbankEnv(keyEnv, 'v3');
  const secret = lbankEnv(secretEnv, 'v3');
  const v3Name = keyEnv.replace(/^LBANK_/, 'LBANK_V3_');
  return { apiKey, secret, from: process.env[v3Name] ? v3Name : keyEnv };
}

async function main() {
  require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
  const args = parseArgs(process.argv.slice(2));
  const out = (m) => console.log(m);
  if (args.bad) { out(args.bad); process.exit(2); }

  const pub = new LbankV3();
  const anyOrders = args.orderTest || args.fillTest || args.multiTest || args.loadTest;
  out(anyOrders ? 'LBank V3 order test (places REAL orders)' : 'LBank V3 read-only check (no orders are placed or cancelled)');
  try {
    await pub.loadMarkets();
    const m = pub.market(PAIR);
    const t = await pub.fetchTicker(PAIR);
    out(`public: ${PAIR} last $${t.last} | price step ${m.priceStep}, qty step ${m.amountStep}, min order $${m.limits.cost.min}, price limit ±${m.limits.priceLimitPct.buy}%`);
  } catch (e) {
    out(`public: ❌ ${e.message}`);
  }

  const names = args.account ? [args.account] : Object.keys(ACCOUNTS);
  const results = [];
  for (const name of names) {
    const { apiKey, secret, from } = clientFor(name);
    out(`\n── ${name}  key ${mask(apiKey)} (from ${from})`);
    if (!apiKey || !secret) { out('   ⏭️  no key/secret set — skipped'); results.push(null); continue; }
    const c = new LbankV3({ apiKey, secret });
    let ok = await readOnlyCheck(c, out);

    if (ok && anyOrders) {
      await c.loadMarkets();
      try {
        if (args.orderTest) {
          if (await confirm(`ORDER TEST on ${name}: one ~$${TEST_USD} ${args.side} 10% away from the market (should not fill), then cancel${name === 'test' ? ', then a 2nd one cancelled with cancel-all' : ''}.`, args.yes, out)) {
            ok = (await placeAndCancel(c, args.side, out)) && ok;
            if (ok && name === 'test') ok = (await cancelAllCheck(c, args.side, out)) && ok;
          } else { out('   ⏭️  not confirmed — nothing placed'); }
        }
        if (args.multiTest) {
          if (await confirm(`MULTI TEST on ${name}: three minimum-size ${args.side}s 10% / 12% / 14% from the market (should not fill), two ${args.side}s LBank should refuse (60% away, and bigger than the balance), then cancel-all.`, args.yes, out)) {
            ok = (await multiTest(c, args.side, out)) && ok;
          } else { out('   ⏭️  not confirmed — nothing placed'); }
        }
        if (args.loadTest) {
          if (await confirm(`LOAD TEST on ${name}: up to ${LOAD_SELLS} minimum-size sells ${LOAD_NEAR * 100}-${LOAD_FAR * 100}% above and ${LOAD_BUYS} buys ${LOAD_NEAR * 100}-${LOAD_FAR * 100}% below the market (should not fill), placed back to back, read and looked up, then cancelled one by one — a grid refresh, faster.`, args.yes, out)) {
            ok = (await loadTest(c, out)) && ok;
          } else { out('   ⏭️  not confirmed — nothing placed'); }
        }
        if (args.fillTest) {
          if (await confirm(`FILL TEST on ${name}: ${args.side} ~$${TEST_USD} of L1X at the ${args.side === 'buy' ? 'best ask' : 'best bid'} — this trades (fee ~$0.001).`, args.yes, out)) {
            ok = (await fillTest(c, args.side, out)) && ok;
          } else { out('   ⏭️  not confirmed — nothing placed'); }
        }
      } catch (e) {
        ok = false;
        out(`   ❌ ${e.message}`);
      }
    } else if (!ok && anyOrders) {
      out('   ⏭️  read-only check failed — order test not started');
    }
    results.push(ok);
  }

  const checked = results.filter((r) => r !== null);
  if (!checked.length) { out('\nNo V3 keys set yet — nothing to check.'); process.exit(1); }
  const allOk = checked.every(Boolean);
  out(allOk ? `\n${checked.length} account(s) OK on V3.` : '\nSome checks failed — see ❌ above.');
  process.exit(allOk ? 0 : 1);
}

if (require.main === module) main();

module.exports = { parseArgs, testOrderId, sizeFor, placeAndCancel, cancelAllCheck, fillTest, multiTest, loadTest, readOnlyCheck, MAX_TEST_USD };
