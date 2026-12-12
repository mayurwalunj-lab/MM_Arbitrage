'use strict';

// Order amount / price as the exchange accepts them.
//
// The volume bot used to send toFixed(4) for both. LBank V2 took 4-decimal
// L1X amounts, but V3 allows only its quantity step (0.01 for L1X) and refuses
// anything finer with 2022013 "order quantity precision too long". The client
// knows each market's steps (ccxt on V2, shared/lbank_v3.js on V3), so ask it.
// The same string is used for the maker and the taker, so both sides match.

function viaClient(fn, fallback) {
  try {
    const v = fn();
    const s = v == null ? '' : String(v);
    return s !== '' && Number.isFinite(Number(s)) ? s : fallback;
  } catch (_) {
    return fallback;
  }
}

// -> { amountStr, priceStr, usd } or null when the amount rounds down to 0.
// In dry run (markets never loaded) it keeps the old 4-decimal strings.
function formatOrder(bot, pair, amount, price, { dryRun = false } = {}) {
  const fallbackAmount = Number(amount).toFixed(4);
  const fallbackPrice = Number(price).toFixed(4);
  const canAsk = !dryRun && bot && typeof bot.amountToPrecision === 'function' && typeof bot.priceToPrecision === 'function';
  const amountStr = canAsk ? viaClient(() => bot.amountToPrecision(pair, amount), fallbackAmount) : fallbackAmount;
  const priceStr = canAsk ? viaClient(() => bot.priceToPrecision(pair, price), fallbackPrice) : fallbackPrice;
  if (!(Number(amountStr) > 0) || !(Number(priceStr) > 0)) return null;
  return { amountStr, priceStr, usd: Number(amountStr) * Number(priceStr) };
}

module.exports = { formatOrder };
