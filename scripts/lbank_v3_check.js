'use strict';

// Read-only check of the LBank V3 API keys, before switching any bot to V3.
// It never places or cancels an order.
//
//   node scripts/lbank_v3_check.js            # all accounts: grid, botA, botB
//   node scripts/lbank_v3_check.js grid       # one account
//
// Per account: server time + clock offset, wallet balance (USDT / L1X),
// open L1X orders (how many, how many are grid_ orders), and one order lookup
// if there is an open order. Plus the public L1X ticker and pair rules.
// Keys: LBANK_V3_<NAME> when set, else LBANK_<NAME> (see shared/lbank_client.js).

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
const { LbankV3 } = require('../shared/lbank_v3');
const { lbankEnv } = require('../shared/lbank_client');

const PAIR = 'L1X/USDT';
const ACCOUNTS = {
  grid: ['LBANK_GRID_API_KEY', 'LBANK_GRID_SECRET'],
  botA: ['LBANK_BOT_A_API_KEY', 'LBANK_BOT_A_SECRET'],
  botB: ['LBANK_BOT_B_API_KEY', 'LBANK_BOT_B_SECRET']
};

const mask = (k) => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '(not set)');

async function checkAccount(name, [keyEnv, secretEnv]) {
  const apiKey = lbankEnv(keyEnv, 'v3');
  const secret = lbankEnv(secretEnv, 'v3');
  const from = process.env[keyEnv.replace(/^LBANK_/, 'LBANK_V3_')] ? keyEnv.replace(/^LBANK_/, 'LBANK_V3_') : keyEnv;
  console.log(`\n── ${name}  key ${mask(apiKey)} (from ${from})`);
  if (!apiKey || !secret) { console.log('   ⏭️  no key/secret set — skipped'); return null; }
  const c = new LbankV3({ apiKey, secret });
  let ok = true;
  const step = async (label, fn) => {
    try { console.log(`   ✅ ${label}: ${await fn()}`); }
    catch (e) { ok = false; console.log(`   ❌ ${label}: ${e.message}`); }
  };
  await step('clock', async () => `offset ${await c.syncTime()} ms vs LBank`);
  await step('balance', async () => {
    const b = await c.fetchBalance();
    const f = (x) => (x ? `${x.free} free + ${x.used} locked` : '0');
    return `USDT ${f(b.USDT)} | L1X ${f(b.L1X)}`;
  });
  let first = null;
  await step('open orders', async () => {
    const o = await c.fetchOpenOrders(PAIR);
    first = o[0] || null;
    const grid = o.filter((x) => String(x.clientOrderId || '').startsWith('grid_')).length;
    return `${o.length} open (${grid} grid_), buys ${o.filter((x) => x.side === 'buy').length}, sells ${o.filter((x) => x.side === 'sell').length}`;
  });
  if (first) {
    await step('order lookup', async () => {
      const d = await c.fetchOrder(first.id, PAIR);
      return `${d.id} ${d.side} ${d.amount} @ ${d.price} status ${d.status} filled ${d.filled}`;
    });
  }
  return ok;
}

(async () => {
  const pub = new LbankV3();
  console.log('LBank V3 read-only check (no orders are placed or cancelled)');
  try {
    await pub.loadMarkets();
    const m = pub.market(PAIR);
    const t = await pub.fetchTicker(PAIR);
    console.log(`public: ${PAIR} last $${t.last} | price step ${m.priceStep}, qty step ${m.amountStep}, min order $${m.limits.cost.min}, price limit ±${m.limits.priceLimitPct.buy}%`);
  } catch (e) {
    console.log(`public: ❌ ${e.message}`);
  }
  const want = process.argv[2];
  const names = want ? [want] : Object.keys(ACCOUNTS);
  const results = [];
  for (const n of names) {
    if (!ACCOUNTS[n]) { console.log(`unknown account ${n} (use grid, botA or botB)`); process.exit(2); }
    results.push(await checkAccount(n, ACCOUNTS[n]));
  }
  const checked = results.filter((r) => r !== null);
  if (!checked.length) { console.log('\nNo V3 keys set yet — nothing to check.'); process.exit(1); }
  const allOk = checked.every(Boolean);
  console.log(allOk ? `\n${checked.length} account(s) OK on V3.` : '\nSome checks failed — see ❌ above.');
  process.exit(allOk ? 0 : 1);
})();
