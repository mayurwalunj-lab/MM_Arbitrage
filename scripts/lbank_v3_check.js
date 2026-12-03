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
//   Options: --yes (no prompt), --live-account (allow order tests on grid /
//   botA / botB — normally only the separate test account).
//   Every test order is at most $3, and is cancelled if anything goes wrong.
//
// Keys: LBANK_V3_<NAME> when set, else LBANK_<NAME>, e.g. LBANK_V3_TEST_API_KEY
// / LBANK_V3_TEST_SECRET for the test account (see shared/lbank_client.js).

const { LbankV3 } = require('../shared/lbank_v3');
const { lbankEnv } = require('../shared/lbank_client');
const { classifyGoneOrder } = require('../lbank/gridFills');

const PAIR = 'L1X/USDT';
const TEST_USD = 1.2;      // size of each test order
const MAX_TEST_USD = 3;    // hard cap per test order
const ACCOUNTS = {
  grid: ['LBANK_GRID_API_KEY', 'LBANK_GRID_SECRET'],
  botA: ['LBANK_BOT_A_API_KEY', 'LBANK_BOT_A_SECRET'],
  botB: ['LBANK_BOT_B_API_KEY', 'LBANK_BOT_B_SECRET'],
  test: ['LBANK_TEST_API_KEY', 'LBANK_TEST_SECRET']
};

const mask = (k) => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '(not set)');
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const a = { account: null, orderTest: false, fillTest: false, side: 'buy', yes: false, liveAccount: false, bad: null };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--order-test') a.orderTest = true;
    else if (x === '--fill-test') a.fillTest = true;
    else if (x === '--yes') a.yes = true;
    else if (x === '--live-account') a.liveAccount = true;
    else if (x === '--side') a.side = String(argv[++i] || '').toLowerCase();
    else if (x.startsWith('--side=')) a.side = x.slice(7).toLowerCase();
    else if (!x.startsWith('--') && !a.account) a.account = x;
    else a.bad = `unknown option ${x}`;
  }
  if (!['buy', 'sell'].includes(a.side)) a.bad = 'use --side buy or --side sell';
  if (a.account && !ACCOUNTS[a.account]) a.bad = `unknown account ${a.account} (use grid, botA, botB or test)`;
  if ((a.orderTest || a.fillTest) && !a.account) a.bad = 'name the account for an order test, e.g. "test --order-test"';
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
  out(args.orderTest || args.fillTest ? 'LBank V3 order test (places REAL orders)' : 'LBank V3 read-only check (no orders are placed or cancelled)');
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

    if (ok && (args.orderTest || args.fillTest)) {
      await c.loadMarkets();
      try {
        if (args.orderTest) {
          if (await confirm(`ORDER TEST on ${name}: one ~$${TEST_USD} ${args.side} 10% away from the market (should not fill), then cancel${name === 'test' ? ', then a 2nd one cancelled with cancel-all' : ''}.`, args.yes, out)) {
            ok = (await placeAndCancel(c, args.side, out)) && ok;
            if (ok && name === 'test') ok = (await cancelAllCheck(c, args.side, out)) && ok;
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
    } else if (!ok && (args.orderTest || args.fillTest)) {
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

module.exports = { parseArgs, testOrderId, sizeFor, placeAndCancel, cancelAllCheck, fillTest, readOnlyCheck, MAX_TEST_USD };
