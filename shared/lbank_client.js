'use strict';

// One place that decides which LBank API a bot talks to.
//
//   LBANK_API_VERSION=v2|v3          default for every LBank account (default v2)
//   LBANK_GRID_API_VERSION=v2|v3     override for the grid account
//   LBANK_VOLUME_API_VERSION=v2|v3   override for the volume bot (botA + botB
//                                    trade against each other: switch together)
//
// V2 = ccxt (today's behaviour). V3 = shared/lbank_v3.js, same method names.
//
// Keys: in V3 mode each key is read from LBANK_V3_<NAME> when set (new V3
// accounts), else from the usual LBANK_<NAME> (an existing account upgraded in
// place keeps its key). e.g. LBANK_V3_GRID_API_KEY, else LBANK_GRID_API_KEY.

const { LbankV3 } = require('./lbank_v3');

const ACCOUNT_VERSION_ENV = { grid: 'LBANK_GRID_API_VERSION', volume: 'LBANK_VOLUME_API_VERSION' };

function normVersion(v) {
  const s = String(v || '').trim().toLowerCase();
  return s === 'v3' || s === '3' ? 'v3' : s === 'v2' || s === '2' ? 'v2' : null;
}

// 'v2' or 'v3' for an account group ('grid' | 'volume' | undefined for public use).
function lbankVersion(account, env = process.env) {
  const own = account && ACCOUNT_VERSION_ENV[account] ? normVersion(env[ACCOUNT_VERSION_ENV[account]]) : null;
  return own || normVersion(env.LBANK_API_VERSION) || 'v2';
}

// The env value for a key name, preferring LBANK_V3_<NAME> in V3 mode.
function lbankEnv(name, version, env = process.env) {
  if (version === 'v3') {
    const v3Name = name.replace(/^LBANK_/, 'LBANK_V3_');
    if (env[v3Name]) return env[v3Name];
  }
  return env[name] || '';
}

// A client for one account. keyEnv/secretEnv are the usual V2 env names.
//   createLbankClient({ account: 'grid', keyEnv: 'LBANK_GRID_API_KEY', secretEnv: 'LBANK_GRID_SECRET' })
// With no keyEnv it is a public (market data only) client.
function createLbankClient({ account, keyEnv, secretEnv, timeout, env = process.env } = {}) {
  const version = lbankVersion(account, env);
  const apiKey = keyEnv ? lbankEnv(keyEnv, version, env) : '';
  const secret = secretEnv ? lbankEnv(secretEnv, version, env) : '';
  if (version === 'v3') {
    return new LbankV3({ apiKey, secret, timeout: timeout || 20000 });
  }
  const ccxt = require('ccxt');
  const opts = { enableRateLimit: true, options: { defaultType: 'spot', adjustForTimeDifference: true } };
  if (apiKey) { opts.apiKey = apiKey; opts.secret = secret; }
  if (timeout) opts.timeout = timeout;
  const ex = new ccxt.lbank(opts);
  // LBank V2's fetchCurrencies hits /v2/withdrawConfigs.do (heavily rate-limited,
  // 429) and blocks startup. We only trade, so skip currency loading.
  ex.has.fetchCurrencies = false;
  ex.apiVersion = 'v2';
  return ex;
}

// Spot balances as { USDT: { free, used }, L1X: { free, used }, ... }.
// V2: ccxt's fetchBalance() calls /supplement/user_info.do, which returns
// "Internal error" for our accounts, so read /supplement/user_info_account.do
// directly. V3: /api/v3/account/wallet-balance.
async function lbankSpotBalance(client) {
  const out = {};
  if (client.apiVersion === 'v3') {
    const b = await client.fetchBalance();
    for (const [c, v] of Object.entries(b)) {
      if (v && typeof v === 'object' && 'free' in v && c === c.toUpperCase()) out[c] = { free: v.free, used: v.used };
    }
    return out;
  }
  const r = await client.spotPrivatePostSupplementUserInfoAccount({});
  for (const row of (r && r.data && r.data.balances) || []) {
    out[String(row.asset || '').toUpperCase()] = { free: parseFloat(row.free) || 0, used: parseFloat(row.locked) || 0 };
  }
  return out;
}

module.exports = { lbankVersion, lbankEnv, createLbankClient, lbankSpotBalance };
