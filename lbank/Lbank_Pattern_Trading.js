const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const { createLbankClient, lbankSpotBalance } = require('../shared/lbank_client'); // V2 (ccxt) or V3 by LBANK_VOLUME_API_VERSION / LBANK_API_VERSION
const path = require('path');
const mysql = require('mysql2/promise');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const priceBand = require('../shared/price_band'); // dynamic DEX-following band (off unless DYNAMIC_BAND=true)
const engineState = require('./engineState'); // auto-start after a restart (LBANK_VOLUME_AUTOSTART=true)
const { formatOrder } = require('./orderSize'); // order amount / price at the exchange's precision

// --- SERVER SETUP ---
const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ============================================================
// 1. CONFIGURATION
// ============================================================
// Non-negative integer ms from the environment, or the fallback. A typo must
// not become NaN — delay(NaN) resolves immediately, silently changing timing.
function envNonNeg(name, fallback) {
    const raw = process.env[name];
    if (raw == null || String(raw).trim() === '') return fallback;   // Number('') is 0, not "unset"
    const v = Number(raw);
    return Number.isFinite(v) && v >= 0 ? v : fallback;
}
function envMs(name, fallback) { return Math.floor(envNonNeg(name, fallback)); }
function envChoice(name, allowed, fallback) {
    const v = String(process.env[name] || '').trim().toLowerCase();
    return allowed.includes(v) ? v : fallback;
}

let CONFIG = {
    pair: 'L1X/USDT',
    dailyVolumeTarget: 100000, 

    // Time-based volume target
    timeTargetEnabled: true,
    timeTargetVolume: 100000,
    timeTargetHours: 24,
    
    // SAFETY BUFFER (USD)
    safeZoneBuffer: 0.0005, 

    // WAIT BETWEEN THE TWO ORDERS (ms)
    // After bot A places order 1, it sits on the PUBLIC book until bot B's order 2
    // arrives. Any outside trader can take it in that gap, leaving only one leg
    // ours. This was a hardcoded 500-2000ms "Organic Linger" — pure waiting with no
    // safety benefit (the anti-sniper check below still runs before order 2). Since
    // Oct 6 ~60% of pairs went one-legged, worst at the BAND_ABS_MIN defend line
    // where order 1 is the best price on the book (85% failure there).
    // Override with PATTERN_LINGER_MIN_MS / PATTERN_LINGER_MAX_MS; 500/2000 restores
    // the old behaviour.
    lingerMinMs: envMs('PATTERN_LINGER_MIN_MS', 0),
    lingerMaxMs: envMs('PATTERN_LINGER_MAX_MS', 150),

    // WHICH ORDER GOES FIRST  (PATTERN_FIRST_SIDE)
    //   sell  (default) — bot A places the SELL, bot B buys it. At every price.
    //   buy   — the original behaviour: bot A buys, bot B sells into it.
    //   floor — sell first only within PATTERN_SELL_FIRST_WITHIN_PCT above the
    //           BAND_ABS_MIN fence, buy first above that.
    // Whichever order waits on the book is the one an outsider can take. A waiting
    // buy gets sold into when sellers are active (85% of pairs failed at the 8.5 floor
    // under buy-first); a waiting sell gets bought when buyers are active.
    // An unrecognised value falls back to 'sell'.
    firstSide: envChoice('PATTERN_FIRST_SIDE', ['sell', 'buy', 'floor'], 'sell'),
    // Used by 'floor' mode only. 3.5% covers 8.50-8.80 at BAND_ABS_MIN=8.5.
    sellFirstWithinPct: envNonNeg('PATTERN_SELL_FIRST_WITHIN_PCT', 3.5),

    // HARD FLOOR / RESISTANCE / BEST-ASK TRIGGER (USD)
    // Only used when DYNAMIC_BAND is off (and for the dry-run price sim); with the
    // band on, BAND_ABS_MIN / BAND_ABS_MAX are the fence. Defaulting to the same
    // .env values keeps the bot trading if the band is switched off.
    hardFloorPrice: envNonNeg('BAND_ABS_MIN', 7),
    hardResistancePrice: envNonNeg('BAND_ABS_MAX', 30),
    minBestAskToTrade: envNonNeg('BAND_ABS_MIN', 7) + 0.01,

    checkPressureEveryMinutes: 5, 

    // Volume Trade Settings
    minTradeSize: 15,       
    maxTradeSize: 30,

    // Trend phase durations (minutes) - dry run simulation only
    trendUpMinMinutes: 15,
    trendUpMaxMinutes: 25,
    trendDownMinMinutes: 15,
    trendDownMaxMinutes: 25,
    volatileHoldMinMinutes: 30,
    volatileHoldMaxMinutes: 50,

    // Trend mode probabilities
    trendUpProbability: 0.20,
    trendDownProbability: 0.20,
    trendVolatileProbability: 0.60,
    trendNearFloorUpProbability: 0.99,
    trendNearResistanceDownProbability: 0.99,
    
    // API KEYS (LBank)
    botA: { 
        apiKey: process.env.LBANK_BOT_A_API_KEY || '',
        secret: process.env.LBANK_BOT_A_SECRET || '',
    },
    botB: { 
        apiKey: process.env.LBANK_BOT_B_API_KEY || '',
        secret: process.env.LBANK_BOT_B_SECRET || '',
    },

    dryRun: process.env.BOT_DRY_RUN !== 'false', // env-driven: dry-run unless BOT_DRY_RUN=false
    
    // MySQL DATABASE
    database: {
        host: process.env.DB_HOST || process.env.LBANK_DB_HOST || '159.195.76.213',
        port: parseInt(process.env.DB_PORT || process.env.LBANK_DB_PORT) || 25060,
        user: process.env.DB_USER || process.env.LBANK_DB_USER || 'root',
        password: process.env.DB_PASSWORD || process.env.LBANK_DB_PASSWORD || '',
        database: process.env.DB_NAME || process.env.LBANK_DB_NAME || 'marketcap',
        waitForConnections: true,
        connectionLimit: 10,
        queueLimit: 0
    }
};

// ============================================================
// 1.5. API CACHE SYSTEM
// ============================================================
const balanceCache = { botA: { data: null, timestamp: 0 }, botB: { data: null, timestamp: 0 } };
const BALANCE_CACHE_TTL = 3000;
const openOrdersCache = { botA: { data: null, timestamp: 0 }, botB: { data: null, timestamp: 0 } };
const OPEN_ORDERS_CACHE_TTL = 3000;

function invalidateBalanceCache(botName) { if (balanceCache[botName]) balanceCache[botName].timestamp = 0; }
function invalidateOpenOrdersCache(botName) { if (openOrdersCache[botName]) openOrdersCache[botName].timestamp = 0; }

// ============================================================
// 2. DATABASE SETUP
// ============================================================
let dbPool = null;
// Module-level so cancelAllOrders can reuse the throttled, markets-loaded
// instances instead of creating fresh un-throttled ones each call.
let botA = null, botB = null;

const pendingDbWrites = {
    tradeHistory: [],
    systemLogs: [],
    inventory: []
};
const MAX_PENDING_DB_WRITES = 2000;

function enqueueDbWrite(queueName, payload) {
    const q = pendingDbWrites[queueName];
    if (!Array.isArray(q)) return;
    if (q.length >= MAX_PENDING_DB_WRITES) q.shift(); 
    q.push(payload);
}

async function flushPendingDbWrites() {
    if (!dbPool) return;

    while (pendingDbWrites.systemLogs.length > 0) {
        const item = pendingDbWrites.systemLogs.shift();
        try {
            await dbPool.execute(
                `INSERT INTO lbank_system_logs (log_level, message, is_dry_run) VALUES (?, ?, ?)`,
                [item.level?.toUpperCase?.() || String(item.level || 'INFO'), String(item.message || ''), CONFIG.dryRun ? 1 : 0]
            );
        } catch (e) {
            console.error('DB Flush Error (lbank_system_logs):', e.message);
            break;
        }
    }

    while (pendingDbWrites.tradeHistory.length > 0) {
        const item = pendingDbWrites.tradeHistory.shift();
        try {
            await logTradeHistory(item.data, item.update);
        } catch (e) {
            console.error('DB Flush Error (lbank_trade_history):', e.message);
            break;
        }
    }

    while (pendingDbWrites.inventory.length > 0) {
        const item = pendingDbWrites.inventory.shift();
        try {
            await logInventorySnapshot(item.botABal, item.botBBal, item.netChange);
        } catch (e) {
            console.error('DB Flush Error (lbank_inventory_snapshot):', e.message);
            break;
        }
    }
}

async function initDatabase() {
    try {
        dbPool = mysql.createPool(CONFIG.database);
        const connection = await dbPool.getConnection();
        await connection.ping();
        connection.release();
        
        await dbPool.execute(`
            CREATE TABLE IF NOT EXISTS lbank_trade_history (
                id INT AUTO_INCREMENT PRIMARY KEY,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                pair VARCHAR(20) NOT NULL,
                side VARCHAR(10) NOT NULL,
                price DECIMAL(20, 8) NOT NULL,
                amount DECIMAL(20, 8) NOT NULL,
                total_usd DECIMAL(20, 8) NOT NULL,
                trend_progress DECIMAL(5, 2) DEFAULT 0,
                maker_bot VARCHAR(10),
                taker_bot VARCHAR(10),
                maker_order_id VARCHAR(100),
                maker_order_status VARCHAR(20) DEFAULT 'PENDING',
                taker_order_id VARCHAR(100),
                taker_order_status VARCHAR(20) DEFAULT 'PENDING',
                taker_price DECIMAL(20, 8) DEFAULT NULL,
                taker_amount DECIMAL(20, 8) DEFAULT NULL,
                taker_total_usd DECIMAL(20, 8) DEFAULT NULL,
                execution_time_ms INT,
                is_dry_run BOOLEAN DEFAULT FALSE
            )
        `);

        try { await dbPool.execute(`ALTER TABLE lbank_trade_history ADD COLUMN trend_progress DECIMAL(5, 2) DEFAULT 0 AFTER total_usd`); } catch (_) {}
        try { await dbPool.execute(`ALTER TABLE lbank_trade_history ADD COLUMN taker_price DECIMAL(20, 8) DEFAULT NULL AFTER taker_order_status`); } catch (_) {}
        try { await dbPool.execute(`ALTER TABLE lbank_trade_history ADD COLUMN taker_amount DECIMAL(20, 8) DEFAULT NULL AFTER taker_price`); } catch (_) {}
        try { await dbPool.execute(`ALTER TABLE lbank_trade_history ADD COLUMN taker_total_usd DECIMAL(20, 8) DEFAULT NULL AFTER taker_amount`); } catch (_) {}
        try { await dbPool.execute(`ALTER TABLE lbank_trade_history ADD COLUMN is_dry_run BOOLEAN DEFAULT FALSE`); } catch (_) {}
        try { await dbPool.execute(`ALTER TABLE lbank_trade_history ADD COLUMN execution_time_ms INT`); } catch (_) {}

        await dbPool.execute(`
            CREATE TABLE IF NOT EXISTS lbank_inventory_snapshot (
                id INT AUTO_INCREMENT PRIMARY KEY,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                bot_a_usdt DECIMAL(20, 8) DEFAULT 0,
                bot_a_token DECIMAL(20, 8) DEFAULT 0,
                bot_b_usdt DECIMAL(20, 8) DEFAULT 0,
                bot_b_token DECIMAL(20, 8) DEFAULT 0,
                net_token_change DECIMAL(20, 8) DEFAULT 0,
                is_dry_run TINYINT(1) NOT NULL DEFAULT 0
            )
        `);

        await dbPool.execute(`
            CREATE TABLE IF NOT EXISTS lbank_system_logs (
                id INT AUTO_INCREMENT PRIMARY KEY,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                log_level VARCHAR(20) NOT NULL,
                message TEXT,
                is_dry_run TINYINT(1) NOT NULL DEFAULT 0
            )
        `);

        broadcastLog("📊 Database connected.", 'info');
        await logSystemLog('INFO', 'Database initialized successfully');
        await flushPendingDbWrites();
    } catch (error) {
        dbPool = null;
        broadcastLog(`❌ Database connection failed: ${error.message}`, 'warn');
        try { await logSystemLog('ERROR', `Database connection failed: ${error.message}`); } catch (_) {}
    }
}

// ============================================================
// 3. LOGGING FUNCTIONS
// ============================================================
async function logTradeHistory(tradeData, updateExisting = false) {
    if (!dbPool) {
        enqueueDbWrite('tradeHistory', { data: tradeData, update: updateExisting });
        return;
    }
    try {
        if (updateExisting && tradeData.makerOrderId) {
            await dbPool.execute(`
                UPDATE lbank_trade_history SET
                    taker_order_id = ?,
                    taker_order_status = ?,
                    maker_order_status = ?,
                    taker_price = ?,
                    taker_amount = ?,
                    taker_total_usd = ?,
                    execution_time_ms = ?
                WHERE maker_order_id = ?
                ORDER BY id DESC
                LIMIT 1
            `, [
                tradeData.takerOrderId || null,
                tradeData.takerOrderStatus || 'PENDING',
                tradeData.makerOrderStatus || 'OPEN',
                tradeData.takerPrice || null,
                tradeData.takerAmount || null,
                tradeData.takerTotalUsd || null,
                tradeData.executionTimeMs || null,
                tradeData.makerOrderId
            ]);
        } else {
            await dbPool.execute(`
                INSERT INTO lbank_trade_history (
                    pair, side, price, amount, total_usd, trend_progress,
                    maker_bot, taker_bot, maker_order_id, maker_order_status,
                    taker_order_id, taker_order_status, execution_time_ms, is_dry_run
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                tradeData.pair || CONFIG.pair,
                (tradeData.side && typeof tradeData.side === 'string') ? tradeData.side.toUpperCase() : tradeData.side,
                tradeData.price,
                tradeData.amount,
                tradeData.totalUsd,
                tradeData.trendProgress || 0,
                tradeData.makerBot || null,
                tradeData.takerBot || null,
                tradeData.makerOrderId || null,
                tradeData.makerOrderStatus || 'PENDING',
                tradeData.takerOrderId || null,
                tradeData.takerOrderStatus || 'PENDING',
                tradeData.executionTimeMs || null,
                CONFIG.dryRun ? 1 : 0
            ]);
        }
    } catch (e) {
        console.error('DB Log Error (lbank_trade_history):', e.message);
        broadcastLog(`❌ DB Log Error (lbank_trade_history): ${e.message}`, 'warn');
        if (dbPool) {
             try { await dbPool.execute(`INSERT INTO lbank_system_logs (log_level, message, is_dry_run) VALUES (?, ?, ?)`, ['ERROR', `DB Log Error: ${e.message}`, CONFIG.dryRun ? 1 : 0]); } catch(_) {}
        }
    }
}

async function logSystemLog(level, message) {
    if (!dbPool) {
        enqueueDbWrite('systemLogs', { level, message });
        return;
    }
    try {
        await dbPool.execute(`INSERT INTO lbank_system_logs (log_level, message, is_dry_run) VALUES (?, ?, ?)`, [
            (level && typeof level === 'string') ? level.toUpperCase() : level,
            message,
            CONFIG.dryRun ? 1 : 0
        ]);
    } catch (e) {
        console.error('DB Log Error (lbank_system_logs):', e.message);
    }
}

async function logInventorySnapshot(botABal, botBBal, netChange) {
    if (!dbPool) {
        enqueueDbWrite('inventory', { botABal, botBBal, netChange });
        return;
    }
    try {
        await dbPool.execute(
            `INSERT INTO lbank_inventory_snapshot (bot_a_usdt, bot_a_token, bot_b_usdt, bot_b_token, net_token_change, is_dry_run) VALUES (?,?,?,?,?,?)`,
            [botABal.usdt, botABal.l1x, botBBal.usdt, botBBal.l1x, netChange, CONFIG.dryRun ? 1 : 0]
        );
    } catch (e) {
        console.error('DB Log Error (lbank_inventory_snapshot):', e.message);
    }
}

// ============================================================
// 4. HELPERS
// ============================================================
let isRunning = false;
let stats = { volume: 0, count: 0 };
let balances = { botA: { usdt: 5000, l1x: 500 }, botB: { usdt: 5000, l1x: 500 } };
let initialInventorySnapshot = { botA: { usdt: 0, l1x: 0 }, botB: { usdt: 0, l1x: 0 } };

// Global Simulation Price for Dry Run (Persists across loops)
let simPrice = 0;

const delay = (ms) => new Promise(r => setTimeout(r, ms));
const randomVal = (min, max) => Math.random() * (max - min) + min;

// --- Gaussian Random (Bell Curve) ---
function gaussianRandom(mean, stdev) {
    const u = 1 - Math.random(); 
    const v = Math.random();
    const z = Math.sqrt( -2.0 * Math.log( u ) ) * Math.cos( 2.0 * Math.PI * v );
    return z * stdev + mean;
}

// --- Linear Interpolation ---
function lerp(start, end, t) {
    return start * (1 - t) + end * t;
}

// --- MICRO-TREND MANAGER (Strictly Bounded) ---
let microTrend = {
    startPrice: 0,
    targetPrice: 0,
    startTime: 0,
    endTime: 0,
    mode: 'SIDEWAYS',
    volatility: 0.0005 // Default low volatility
};

function updateMicroTrend(currentPrice, floor, resistance) {
    const now = Date.now();
    
    if (microTrend.startPrice === 0) microTrend.startPrice = currentPrice;

    if (now > microTrend.endTime) {
        // Reset Start Price to where we are now
        microTrend.startPrice = currentPrice;
        
        const rand = Math.random();
        const rangeTotal = resistance - floor;
        const distToFloor = currentPrice - floor;
        const distToResist = resistance - currentPrice;

        let totalProb = (CONFIG.trendUpProbability || 0) + (CONFIG.trendDownProbability || 0) + (CONFIG.trendVolatileProbability || 0);
        if (totalProb <= 0) totalProb = 1;
        let probTrendUp = (CONFIG.trendUpProbability ?? 0.35) / totalProb;
        let probTrendDown = (CONFIG.trendDownProbability ?? 0.35) / totalProb;

        if (distToFloor < (rangeTotal * 0.15)) {
            probTrendUp = CONFIG.trendNearFloorUpProbability ?? 0.8;
            probTrendDown = 0;
        }
        if (distToResist < (rangeTotal * 0.15)) {
            probTrendUp = 0;
            probTrendDown = CONFIG.trendNearResistanceDownProbability ?? 0.8;
        }

        if (rand < probTrendUp) {
            microTrend.mode = 'TREND_UP';
            microTrend.targetPrice = randomVal(currentPrice + (rangeTotal * 0.4), resistance);
            const duration = randomVal(CONFIG.trendUpMinMinutes * 60 * 1000, CONFIG.trendUpMaxMinutes * 60 * 1000);
            microTrend.endTime = now + duration;
            microTrend.volatility = 0.0008; 
            
        } else if (rand < (probTrendUp + probTrendDown)) {
            microTrend.mode = 'TREND_DOWN';
            microTrend.targetPrice = randomVal(floor, currentPrice - (rangeTotal * 0.4));
            const duration = randomVal(CONFIG.trendDownMinMinutes * 60 * 1000, CONFIG.trendDownMaxMinutes * 60 * 1000);
            microTrend.endTime = now + duration;
            microTrend.volatility = 0.0008;

        } else {
            microTrend.mode = 'VOLATILE_HOLD';
            microTrend.targetPrice = currentPrice + randomVal(-0.002, 0.002);
            const duration = randomVal(CONFIG.volatileHoldMinMinutes * 60 * 1000, CONFIG.volatileHoldMaxMinutes * 60 * 1000);
            microTrend.endTime = now + duration;
            microTrend.volatility = 0.0035; 
        }
        
        // Strict Clamp
        microTrend.targetPrice = Math.max(floor, Math.min(resistance, microTrend.targetPrice));
        microTrend.startTime = now;

        broadcastLog(`🌊 PATTERN: ${microTrend.mode} -> ${microTrend.targetPrice.toFixed(4)} (Vol: ${microTrend.volatility})`, 'info');
    }
}

// ------------------------------------------------------------
// BROADCAST LOGGING (Terminal + Frontend)
// ------------------------------------------------------------
const TERM_COLORS = {
    RESET: "\x1b[0m", RED: "\x1b[31m", GREEN: "\x1b[32m", YELLOW: "\x1b[33m",
    BLUE: "\x1b[34m", CYAN: "\x1b[36m", WHITE: "\x1b[37m", GRAY: "\x1b[90m"
};

function broadcastLog(msg, type = 'info') {
    // Cap log lines so a Cloudflare/rate-limit HTML body (dumped via an error
    // message) can't bloat the logs to hundreds of MB.
    if (typeof msg === 'string' && msg.length > 400) msg = msg.slice(0, 400) + ' …[truncated]';
    const time = new Date().toLocaleTimeString('en-US',{hour12:false});
    io.emit('log', { time, msg, type });
    let color = TERM_COLORS.WHITE;
    if (type === 'warn' || type === 'error') color = TERM_COLORS.YELLOW;
    else if (type === 'res' || type === 'success') color = TERM_COLORS.GREEN;
    else if (type === 'req' || type === 'info') color = TERM_COLORS.CYAN;
    console.log(`${TERM_COLORS.GRAY}[${time}]${TERM_COLORS.RESET} ${color}${msg}${TERM_COLORS.RESET}`);
}

function isOrderFilled(order, fallbackAmount = null) {
    if (!order) return false;
    const status = (order.status || order.info?.status || '').toLowerCase();
    if (status === 'closed' || status === 'filled' || status === 'completed') return true;
    const filled = parseFloat(order.filled);
    const amount = parseFloat(order.amount);
    if (!Number.isFinite(filled) || !Number.isFinite(amount)) return false;
    return Math.abs(filled - amount) < 0.0000001 || filled >= amount;
}

async function fetchOrderSafe(bot, orderId, pair) {
    try { return await bot.fetchOrder(orderId, pair); } catch (e) { return null; }
}

// A just-placed order can take a moment to become queryable; retry briefly before
// giving up, so "not visible yet" is not mistaken for "gone".
async function fetchFreshOrder(bot, orderId, pair, attempts = 3, gapMs = 150) {
    for (let i = 0; i < attempts; i++) {
        const order = await fetchOrderSafe(bot, orderId, pair);
        if (order) return order;
        if (i < attempts - 1) await delay(gapMs);
    }
    return null;
}

async function waitForBothFills({ makerBot, takerBot, makerOrderId, takerOrderId, pair, makerAmount, takerAmount, timeoutMs = 10000 }) {
    const start = Date.now();
    while ((Date.now() - start) < timeoutMs) {
        const makerOrder = await fetchOrderSafe(makerBot, makerOrderId, pair);
        const takerOrder = await fetchOrderSafe(takerBot, takerOrderId, pair);
        if (isOrderFilled(makerOrder, makerAmount) && isOrderFilled(takerOrder, takerAmount)) {
            return { success: true, makerOrder, takerOrder };
        }
        await delay(500);
    }
    return { success: false };
}

function deriveDbOrderStatus(order, fallbackAmount = null) {
    if (!order) return 'PENDING';
    const status = (order.status || order.info?.status || '').toString().toLowerCase();
    if (isOrderFilled(order, fallbackAmount)) return 'FILLED';
    const filled = typeof order.filled === 'number' ? order.filled : Number.parseFloat(order.filled);
    const amount = typeof order.amount === 'number' ? order.amount : Number.parseFloat(order.amount);
    const target = Number.isFinite(amount) ? amount : (Number.isFinite(fallbackAmount) ? fallbackAmount : NaN);
    if (Number.isFinite(filled) && filled > 0 && Number.isFinite(target) && target > 0 && filled < target) return 'PARTIAL_FILLED';
    if (status === 'open' || status === 'pending' || status === 'new') return 'OPEN';
    if (status === 'canceled' || status === 'cancelled' || status === 'cancel') return 'CANCELLED';
    return 'PENDING';
}

async function syncOrderStatuses(botA, botB) {
    if (!dbPool || CONFIG.dryRun) return;
    try {
        const [rows] = await dbPool.execute(`
            SELECT id, maker_bot, taker_bot, maker_order_id, taker_order_id, maker_order_status, taker_order_status, amount
            FROM lbank_trade_history
            WHERE (maker_order_id IS NOT NULL OR taker_order_id IS NOT NULL)
              AND (maker_order_status IN ('OPEN','PENDING','PARTIAL_FILLED') OR taker_order_status IN ('OPEN','PENDING','PARTIAL_FILLED'))
            ORDER BY id DESC LIMIT 100
        `);
        if (!rows || rows.length === 0) return;
        let updated = 0;
        for (const r of rows) {
            try {
                let makerNew = r.maker_order_status, takerNew = r.taker_order_status;
                if (r.maker_order_id && r.maker_bot) {
                    const makerBot = r.maker_bot === 'botA' ? botA : (r.maker_bot === 'botB' ? botB : null);
                    if (makerBot) {
                        const makerOrder = await fetchOrderSafe(makerBot, r.maker_order_id, CONFIG.pair);
                        makerNew = deriveDbOrderStatus(makerOrder, Number(r.amount));
                    }
                }
                if (r.taker_order_id && r.taker_bot) {
                    const takerBot = r.taker_bot === 'botA' ? botA : (r.taker_bot === 'botB' ? botB : null);
                    if (takerBot) {
                        const takerOrder = await fetchOrderSafe(takerBot, r.taker_order_id, CONFIG.pair);
                        takerNew = deriveDbOrderStatus(takerOrder, Number(r.amount));
                    }
                }
                if (makerNew !== r.maker_order_status || takerNew !== r.taker_order_status) {
                    await dbPool.execute(
                        `UPDATE lbank_trade_history SET maker_order_status = ?, taker_order_status = ? WHERE id = ?`,
                        [makerNew, takerNew, r.id]
                    );
                    updated++;
                }
            } catch (_) {}
        }
        if (updated > 0) broadcastLog(`🔄 Synced ${updated} order status(es) from exchange`, 'info');
    } catch (e) { broadcastLog(`⚠️ Order status sync failed: ${e.message}`, 'warn'); }
}

async function cancelPendingOrders(botA, botB) {
    if (CONFIG.dryRun) return;
    try {
        const botAOrders = await botA.fetchOpenOrders(CONFIG.pair);
        const botBOrders = await botB.fetchOpenOrders(CONFIG.pair);
        let count = 0;
        for (const o of botAOrders) { await botA.cancelOrder(o.id, CONFIG.pair).catch(() => {}); count++; }
        for (const o of botBOrders) { await botB.cancelOrder(o.id, CONFIG.pair).catch(() => {}); count++; }
        if (count > 0) broadcastLog(`🧹 Cleaned ${count} stuck orders`, 'info');
        invalidateOpenOrdersCache('botA');
        invalidateOpenOrdersCache('botB');
    } catch (e) {}
}

// Balances: lbankSpotBalance (shared/lbank_client.js) reads V2's
// user_info_account.do or V3's wallet-balance, as { USDT: { free, used }, ... }.

// botA / botB client: V2 (ccxt) or V3 by LBANK_VOLUME_API_VERSION / LBANK_API_VERSION.
// Both always use the same version (they trade against each other). In V3 the
// keys come from LBANK_V3_BOT_A_API_KEY etc. when set.
function makeBot(letter) {
    return createLbankClient({ account: 'volume', keyEnv: `LBANK_BOT_${letter}_API_KEY`, secretEnv: `LBANK_BOT_${letter}_SECRET` });
}

async function checkBalances(bot, botName) {
    if (CONFIG.dryRun) return balances[botName];
    const now = Date.now();
    if (balanceCache[botName].data && (now - balanceCache[botName].timestamp) < BALANCE_CACHE_TTL) return balanceCache[botName].data;
    try {
        const bal = await lbankSpotBalance(bot);
        const res = { usdt: bal['USDT'] ? bal['USDT'].free : 0, l1x: bal['L1X'] ? bal['L1X'].free : 0 };
        balanceCache[botName] = { data: res, timestamp: now };
        return res;
    } catch (e) { return { usdt: 0, l1x: 0 }; }
}

async function takeAndLogInventorySnapshot(botA, botB, reason = '') {
    try {
        const [botABal, botBBal] = await Promise.all([ checkBalances(botA, 'botA'), checkBalances(botB, 'botB') ]);
        const currentTotal = (botABal.l1x || 0) + (botBBal.l1x || 0);
        const netChange = currentTotal - ((initialInventorySnapshot.botA.l1x || 0) + (initialInventorySnapshot.botB.l1x || 0));
        const label = reason || 'periodic';
        broadcastLog(`🏦 Inventory Snapshot (${label}): botA USDT=${(botABal.usdt || 0).toFixed(2)} L1X=${(botABal.l1x || 0).toFixed(4)} | botB USDT=${(botBBal.usdt || 0).toFixed(2)} L1X=${(botBBal.l1x || 0).toFixed(4)} | Net ΔL1X=${netChange.toFixed(4)}`, 'info');
        await logInventorySnapshot(botABal, botBBal, netChange);
    } catch (e) {}
}

async function fetchTickerCached(bot, pair) { return await bot.fetchTicker(pair); }

function calculateOrganicSleep(startTime, currentVol) {
    const dailyRemainingVol = (CONFIG.dailyVolumeTarget || 0) - currentVol;
    if (!CONFIG.timeTargetEnabled) {
        if (dailyRemainingVol <= 0) return { sleepMs: 60000 };
        return { sleepMs: randomVal(10000, 30000) };
    }
    const targetVol = Number(CONFIG.timeTargetVolume);
    const hours = Number(CONFIG.timeTargetHours);
    const totalMs = hours * 60 * 60 * 1000;
    const elapsedMs = Date.now() - startTime;
    const remainingMs = totalMs - elapsedMs;
    const remainingVol = targetVol - currentVol;

    if (!Number.isFinite(targetVol) || targetVol <= 0 || !Number.isFinite(totalMs) || totalMs <= 0) {
        return { sleepMs: randomVal(10000, 30000) };
    }
    if (remainingVol <= 0) return { sleepMs: 60000 };
    if (remainingMs <= 0) return { sleepMs: 0 };

    const fallbackAvgUsd = (Number(CONFIG.minTradeSize) + Number(CONFIG.maxTradeSize)) / 2;
    const avgUsdPerTrade = (stats.count && stats.count > 0 && Number.isFinite(currentVol))
        ? (currentVol / stats.count)
        : (Number.isFinite(fallbackAvgUsd) && fallbackAvgUsd > 0 ? fallbackAvgUsd : 1);

    const tradesNeeded = Math.max(1, Math.ceil(remainingVol / avgUsdPerTrade));
    const desiredSleepMs = Math.floor(remainingMs / tradesNeeded);
    const sleepMs = Math.max(1000, Math.min(15000, desiredSleepMs)); // 15s max cap (was 30s) for higher throughput
    return { sleepMs };
}

// ============================================================
// 5. TRADE LOGIC
// ============================================================
// The CEX price the dynamic band compares against the DEX. This used to be the
// order-book MID, which is not a price when one side of the book is thin: with
// sellers at $8.65 and the best buyer at $7.00 the mid read $7.83, so a DEX at
// $8.65 looked 10% high and the band froze ("treasury handles it"). The last trade
// was $8.54 — 1.3% away — and the treasury, which reads the last trade, saw nothing
// to do, so the pattern bot stood down indefinitely. The grid and the treasury
// already use the last trade; this brings the pattern bot in line.
// The last trade is kept inside the live spread, so a stale print from before a
// move cannot stand in for the current market. No usable last trade -> 0, which the
// band treats as "compare against my own centre" — never a false freeze.
function bandReferencePrice(bestBid, bestAsk, lastTrade) {
    if (!Number.isFinite(lastTrade) || lastTrade <= 0) return 0;
    const lo = Number.isFinite(bestBid) && bestBid > 0 ? bestBid : lastTrade;
    const hi = Number.isFinite(bestAsk) && bestAsk > 0 ? bestAsk : lastTrade;
    return Math.min(hi, Math.max(lo, lastTrade));
}

// A sell-first maker needs L1X and its buyer needs USDT. Pick the pairing with
// the most room on BOTH sides. Choosing only "whoever holds more L1X" kept one bot
// selling until the other's USDT was nearly gone: with the live balances, bot A
// sold five times running, bot B fell from $120.89 to $20.89 USDT, and the pair
// then ping-ponged with bot B pinned at the $10 reserve — unable to buy anything
// over ~$11 while trades are $15-30. Weighing both sides keeps both bots able to
// take either role.
function decidePreferredMakerForSell(balA, balB, price) {
    const minUsdt = 10;   // same reserve validateAndPlaceTradeWithFallback keeps
    const room = (seller, buyer) => Math.min((seller?.l1x || 0) * price, (buyer?.usdt || 0) - minUsdt);
    const aSells = room(balA, balB), bSells = room(balB, balA);
    if (aSells >= bSells) return { preferredMakerBotName: 'botA', reason: `botA sells ($${aSells.toFixed(0)} room vs $${bSells.toFixed(0)})` };
    return { preferredMakerBotName: 'botB', reason: `botB sells ($${bSells.toFixed(0)} room vs $${aSells.toFixed(0)})` };
}

function decidePreferredMakerForBuyOnly(balA, balB, price) {
    const minUsdt = 10;
    const aUsdt = Math.max(0, (balA?.usdt || 0) - minUsdt);
    const bUsdt = Math.max(0, (balB?.usdt || 0) - minUsdt);
    if (aUsdt > bUsdt) return { preferredMakerBotName: 'botA', reason: 'botA has more USDT' };
    return { preferredMakerBotName: 'botB', reason: 'botB has more USDT' };
}

async function validateAndPlaceTradeWithFallback(botA, botB, side, usdSize, price, preferredMakerBotName) {
    const [balA, balB] = await Promise.all([checkBalances(botA, 'botA'), checkBalances(botB, 'botB')]);
    const minUsdt = 10;
    
    const tryPair = (makerName) => {
        const makerBal = makerName === 'botA' ? balA : balB;
        const takerBal = makerName === 'botA' ? balB : balA;
        const makerBot = makerName === 'botA' ? botA : botB;
        const takerBot = makerName === 'botA' ? botB : botA;
        
        if (side === 'buy') {
            if ((makerBal.usdt - minUsdt) > usdSize && (takerBal.l1x * price) > usdSize) return { makerBot, takerBot, makerName, takerName: makerName === 'botA' ? 'botB' : 'botA' };
        } else {
            if ((makerBal.l1x * price) > usdSize && (takerBal.usdt - minUsdt) > usdSize) return { makerBot, takerBot, makerName, takerName: makerName === 'botA' ? 'botB' : 'botA' };
        }
        return null;
    };

    let res = tryPair(preferredMakerBotName) || tryPair(preferredMakerBotName === 'botA' ? 'botB' : 'botA');
    if (!res) return { success: false, reason: 'Insufficient Funds' };

    // Amount / price at the exchange's own precision (V3: L1X quantity step
    // 0.01 — 4 decimals are refused with 2022013). Maker and taker share them.
    const order = formatOrder(res.makerBot, CONFIG.pair, usdSize / price, price, { dryRun: CONFIG.dryRun });
    if (!order) return { success: false, reason: 'Order size rounds to 0' };

    return {
        success: true,
        makerBot: res.makerBot, takerBot: res.takerBot, makerBotName: res.makerName, takerBotName: res.takerName,
        finalUsdSize: order.usd,
        finalAmountStr: order.amountStr,
        finalPriceStr: order.priceStr,
        side
    };
}

// ============================================================
// 6. MAIN ENGINE (STRICT LBANK VERSION)
// ============================================================
async function runLiveEngine() {
    broadcastLog("🚀 STARTING STRICT PURE VOLUME ENGINE (LBank)...", 'req');
    await initDatabase();
    isRunning = true;
    io.emit('status_update', true);

    try {
        // assign the module-level botA/botB (no `let` — so cancelAllOrders can reuse them)
        botA = makeBot('A');
        botB = makeBot('B');
        broadcastLog(`🔌 LBank API ${botA.apiVersion || 'v2'}`, 'info');
        if(!CONFIG.dryRun) { await botA.loadMarkets(); await botB.loadMarkets(); }
    } catch(e) { isRunning = false; return broadcastLog("❌ Init Failed: " + e.message, 'warn'); }

    const rawSymbol = CONFIG.pair; // LBank handles L1X/USDT correctly
    let startTime = Date.now();
    const volumeTarget = CONFIG.timeTargetVolume; 
    const timeLimit = startTime + (CONFIG.timeTargetHours * 3600000);

    if (CONFIG.dryRun) {
        simPrice = (CONFIG.hardFloorPrice + CONFIG.hardResistancePrice) / 2;
    }

    initialInventorySnapshot = { botA: await checkBalances(botA,'botA'), botB: await checkBalances(botB,'botB') };
    if (CONFIG.timeTargetEnabled) {
        broadcastLog(`⏱️ Time target enabled: $${Number(volumeTarget).toFixed(2)} in ${CONFIG.timeTargetHours} hour(s)`, 'info');
    }
    broadcastLog(`🔀 First order: ${CONFIG.firstSide === 'floor'
        ? `sell within ${CONFIG.sellFirstWithinPct}% of the floor, buy above`
        : CONFIG.firstSide.toUpperCase() + ' at every price'} (PATTERN_FIRST_SIDE)`, 'info');
    await takeAndLogInventorySnapshot(botA, botB, 'initial');

    let bandRef = 0;   // CEX price the band compares with the DEX — see bandReferencePrice
    // Seed from the REAL current market so the band's first read references the
    // live price, not the static box midpoint — otherwise the band seeds low (~$8.50)
    // and the bot sits in "No trade room" while it slowly climbs. Best-effort.
    if (priceBand.isEnabled() && !CONFIG.dryRun) {
        try {
            const [seedBook, seedTick] = await Promise.all([
                botA.fetchOrderBook(CONFIG.pair),
                botA.fetchTicker(CONFIG.pair).catch(() => null)
            ]);
            bandRef = bandReferencePrice(seedBook?.bids?.[0]?.[0], seedBook?.asks?.[0]?.[0], Number(seedTick?.last));
            if (bandRef > 0) broadcastLog(`📊 Band seed: last trade $${bandRef.toFixed(4)}`, 'info');
        } catch (e) { broadcastLog(`⚠️ band seed fetch failed: ${String(e.message).slice(0, 50)}`, 'warn'); }
    }
    while (isRunning && stats.volume < volumeTarget && Date.now() < timeLimit) {
        try {
            if(!isRunning) break;

            // 0. DYNAMIC BAND — follow the DEX (only if DYNAMIC_BAND=true; else the
            //    fixed CONFIG box, so behavior is unchanged when off).
            let bandFloor = CONFIG.hardFloorPrice, bandResist = CONFIG.hardResistancePrice, bandMinAsk = CONFIG.minBestAskToTrade;
            let bandFrozen = false, bandReason = 'ok';
            if (priceBand.isEnabled()) {
                try {
                    const band = await priceBand.getBand(bandRef); // 0/falsy => seed from the DEX, never a stale static mid (avoids false freeze)
                    bandFloor = band.floor; bandResist = band.resistance; bandMinAsk = band.minAsk; bandFrozen = !!band.frozen; bandReason = band.reason || 'ok';
                    if (band.moved || band.frozen) broadcastLog(`📊 BAND center $${band.center.toFixed(4)} [$${bandFloor.toFixed(4)}–$${bandResist.toFixed(4)}] DEX $${band.dexPrice ? band.dexPrice.toFixed(4) : 'n/a'} CEX(last) $${bandRef > 0 ? bandRef.toFixed(4) : 'n/a'}${band.frozen ? ' FROZEN(' + band.reason + ')' : ''}`, 'info');
                } catch (e) { broadcastLog(`⚠️ band unavailable, using fixed box: ${String(e.message).slice(0, 60)}`, 'warn'); }
            }

            // 1. GET MARKET DATA
            let bestBid, bestAsk, lastTrade = NaN;
            if (CONFIG.dryRun) {
                if (microTrend.targetPrice > 0) {
                    let move = (microTrend.targetPrice - simPrice) * 0.05;
                    simPrice += move;
                }
                simPrice += randomVal(-0.0005, 0.0005);
                simPrice = Math.max(bandFloor, Math.min(bandResist, simPrice));
                bestBid = simPrice;
                bestAsk = simPrice + 0.003;
            } else {
                // The ticker (last trade) is for the band only; fetched alongside the
                // book so it adds no latency, and a failure never blocks trading.
                const [book, tick] = await Promise.all([
                    botA.fetchOrderBook(CONFIG.pair),
                    botA.fetchTicker(CONFIG.pair).catch(() => null)
                ]);
                bestBid = book.bids[0][0];
                bestAsk = book.asks[0][0];
                lastTrade = Number(tick?.last);
            }

            // Keep the band's reference price current EVERY tick — even if we bail out
            // below on "no trade room"/gatekeeper — so it never goes stale during a lockout.
            {
                bandRef = CONFIG.dryRun ? (bestBid + bestAsk) / 2 : bandReferencePrice(bestBid, bestAsk, lastTrade);
            }

            // 2. SAFETY GATES — stand down ONLY when the band is FROZEN (a big DEX
            //    spike the treasury handles) or the market has crashed below the
            //    absolute floor. Everything else trades for volume (step 3).
            const _bandCfg = priceBand.isEnabled() ? priceBand.config() : null;
            const fenceLo = _bandCfg ? _bandCfg.absMin : CONFIG.hardFloorPrice;
            const fenceHi = _bandCfg ? _bandCfg.absMax : CONFIG.hardResistancePrice;
            if (bandFrozen) {
                broadcastLog(`❄️ Band frozen (${bandReason}) — standing down; treasury handles it.`, 'warn');
                await delay(5000); continue;
            }
            if (bestAsk < fenceLo) {
                broadcastLog(`🛑 GATEKEEPER: Best Ask (${bestAsk.toFixed(4)}) < floor ($${Number(fenceLo).toFixed(4)}). Waiting.`, 'warn');
                await delay(5000); continue;
            }

            // 3. VALID TRADING ZONE — generate volume within the CURRENT MARKET
            //    spread, bounded by the absolute safety fence. The tight band box no
            //    longer gates volume: a buy-only bot can't hold price to a moving
            //    box, so gating on it caused the recurring "No trade room" whenever
            //    the (thin, jumpy) DEX and the CEX diverged. The GRID follows the
            //    band center for price structure; the pattern bot just does volume.
            let lowerBound = Math.max(bestBid + CONFIG.safeZoneBuffer, fenceLo);
            let upperBound = Math.min(bestAsk - CONFIG.safeZoneBuffer, fenceHi);

            if (lowerBound >= upperBound) {
                broadcastLog(`⚠️ No trade room. Spread ${bestBid.toFixed(4)}-${bestAsk.toFixed(4)} outside fence [$${Number(fenceLo).toFixed(2)}-$${Number(fenceHi).toFixed(2)}] or tighter than buffer.`, 'warn');
                await delay(5000); continue;
            }

            // 4. NATURAL PRICE CALCULATION
            const currentMid = (bestBid + bestAsk) / 2;
            updateMicroTrend(currentMid, lowerBound, upperBound);

            const now = Date.now();
            const progress = Math.max(0, Math.min(1, (now - microTrend.startTime) / (microTrend.endTime - microTrend.startTime)));
            let basePrice = lerp(microTrend.startPrice, microTrend.targetPrice, progress);
            let naturalPrice = gaussianRandom(basePrice, microTrend.volatility);

            // 5. FINAL STRICT CLAMP
            let targetPrice = Math.max(lowerBound, Math.min(upperBound, naturalPrice));

            // 6. EXECUTE
            const usdSize = randomVal(CONFIG.minTradeSize, CONFIG.maxTradeSize);
            // Which order goes first — see CONFIG.firstSide. Anything that isn't
            // 'buy' or 'floor' (including a bad dashboard value) means sell first.
            const nearFloor = CONFIG.sellFirstWithinPct > 0
                && targetPrice <= fenceLo * (1 + CONFIG.sellFirstWithinPct / 100);
            const side = CONFIG.firstSide === 'buy' ? 'buy'
                : CONFIG.firstSide === 'floor' ? (nearFloor ? 'sell' : 'buy')
                : 'sell';
            // Decide on fresh balances. The cache lasts 3s and only the maker's entry
            // was cleared after a trade, so the buyer's USDT could be one trade stale —
            // the check could pass for a buy it can no longer afford, leaving the
            // maker's order resting with nothing to match it.
            invalidateBalanceCache('botA'); invalidateBalanceCache('botB');
            const [balA, balB] = await Promise.all([checkBalances(botA, 'botA'), checkBalances(botB, 'botB')]);
            const { preferredMakerBotName, reason: makerReason } = side === 'sell'
                ? decidePreferredMakerForSell(balA, balB, targetPrice)
                : decidePreferredMakerForBuyOnly(balA, balB, targetPrice);
            const tradeInfo = await validateAndPlaceTradeWithFallback(botA, botB, side, usdSize, targetPrice, preferredMakerBotName);

            if (!tradeInfo.success) {
                broadcastLog(tradeInfo.reason === 'Insufficient Funds' ? "⚠️ Funds low." : `⚠️ Skipped: ${tradeInfo.reason}.`, 'warn');
                await delay(5000); continue;
            }

            const { makerBot, takerBot, makerBotName, takerBotName, finalAmountStr, finalPriceStr, finalUsdSize } = tradeInfo;
            const oppSide = side === 'buy' ? 'sell' : 'buy';

            broadcastLog(`⚡ VOL: ${side.toUpperCase()} ${finalAmountStr} @ ${finalPriceStr} (${side} first [${CONFIG.firstSide}]: ${makerReason})`, 'info');

            if (CONFIG.dryRun) {
                broadcastLog(`✅ Dry run: trade simulated. Counting volume.`, 'success');
                stats.volume += finalUsdSize;
                stats.count++;
                await logTradeHistory({ pair: CONFIG.pair, side, price: targetPrice, amount: finalAmountStr, totalUsd: finalUsdSize, is_dry_run: true });
                io.emit('stats', { volume: stats.volume, balances });
                const dryPacing = calculateOrganicSleep(startTime, stats.volume);
                await delay(dryPacing.sleepMs);
                continue;
            }

            // REAL EXECUTION (Adapted for LBank)
            let makerOrderId = null;
            const makerStartTime = Date.now();
            try {
                // LBank uses unified createOrder
                const makerOrder = await makerBot.createOrder(CONFIG.pair, 'limit', side, Number(finalAmountStr), Number(finalPriceStr));
                makerOrderId = makerOrder.id;
                invalidateBalanceCache(makerBotName);
                broadcastLog(`✅ ${makerBotName} Maker Order Placed: ${side.toUpperCase()} ${finalAmountStr} @ ${finalPriceStr}`, 'res');
                await logTradeHistory({
                    pair: CONFIG.pair, side, price: targetPrice, amount: finalAmountStr, totalUsd: finalUsdSize,
                    makerBot: makerBotName, takerBot: takerBotName, makerOrderId, makerOrderStatus: 'OPEN',
                    takerOrderId: null, takerOrderStatus: 'PENDING'
                });
            } catch (e) {
                broadcastLog(`❌ Maker Failed: ${e.message}`, 'warn');
                await delay(5000);
                continue;
            }

            // Order 1 is exposed on the public book until order 2 lands — keep the gap short.
            {
                const lo = Math.min(CONFIG.lingerMinMs, CONFIG.lingerMaxMs);
                const hi = Math.max(CONFIG.lingerMinMs, CONFIG.lingerMaxMs);
                if (hi > 0) await delay(randomVal(lo, hi));
            }

            // Anti-sniper. Bot B's order matches the BEST price on the book, whoever
            // placed it — an exchange will not let you pick one specific order. So
            // before sending it, make sure no outside order sits in front of ours:
            //   buy first  -> bot B SELLS: abort if a real bid is above ours.
            //   sell first -> bot B BUYS:  abort if our sell is no longer there untouched
            //                 (an outside buyer took it — buying now would leave bot B's
            //                 bid resting to be sold into), or if a real ask sits below
            //                 ours (bot B would buy from them, not us).
            // On abort the maker is cancelled and the next round places a fresh order at
            // the current market — never chasing below the BAND_ABS_MIN fence.
            // The book and the order status are fetched together, so this is one round trip.
            // LBank's ticker carries no bid/ask (ccxt leaves them undefined), so the best
            // prices come from the order book.
            let isSafeToTrade = true;
            let makerStatusKnown = null;   // set when we can see the maker was already taken
            try {
                const myPriceVal = parseFloat(finalPriceStr);
                const [book, makerNow] = await Promise.all([
                    takerBot.fetchOrderBook(CONFIG.pair),
                    side === 'sell' ? fetchFreshOrder(makerBot, makerOrderId, CONFIG.pair) : Promise.resolve(null)
                ]);
                const bestBid = Number(book?.bids?.[0]?.[0]);
                const bestAsk = Number(book?.asks?.[0]?.[0]);
                if (side === 'buy') {
                    if (Number.isFinite(bestBid) && bestBid > (myPriceVal + 0.0001)) {
                        broadcastLog(`🛑 ABORT: Real bid ${bestBid} would take our fill.`, 'warn');
                        isSafeToTrade = false;
                    }
                } else {
                    const makerState = deriveDbOrderStatus(makerNow, Number(finalAmountStr));
                    if (makerState !== 'OPEN') {
                        // FILLED / PARTIAL_FILLED = an outside buyer took it. Anything else
                        // (unreadable, cancelled) fails closed: don't buy blind.
                        if (makerState === 'FILLED' || makerState === 'PARTIAL_FILLED') makerStatusKnown = makerState;
                        broadcastLog(`🛑 ABORT: our sell is no longer there untouched (${makerState}) — not buying.`, 'warn');
                        isSafeToTrade = false;
                    } else if (Number.isFinite(bestAsk) && bestAsk < (myPriceVal - 0.0001)) {
                        broadcastLog(`🛑 ABORT: Real ask ${bestAsk} is below ours — bot B would buy from them.`, 'warn');
                        isSafeToTrade = false;
                    }
                }
            } catch (e) {
                broadcastLog(`⚠️ Anti-sniper check failed. Aborting.`, 'warn');
                isSafeToTrade = false;
            }

            if (!isSafeToTrade) {
                // Always record the outcome. Previously a failed cancel — e.g. because an
                // outsider had already filled the order — skipped the log entirely, so
                // the row stayed OPEN/PENDING and that leak never showed in the data.
                let makerFinal = makerStatusKnown;
                try {
                    await makerBot.cancelOrder(makerOrderId, CONFIG.pair);
                    broadcastLog(`↩️ ${makerBotName} Maker cancelled.`, 'warn');
                    if (!makerFinal) makerFinal = 'CANCELLED';
                } catch (c) {
                    broadcastLog(`⚠️ Cancel failed: ${c.message}`, 'warn');
                    if (!makerFinal) makerFinal = 'PENDING';   // syncOrderStatuses resolves it later
                }
                await logTradeHistory({ makerOrderId, makerOrderStatus: makerFinal, takerOrderStatus: 'NOT_ATTEMPTED', executionTimeMs: Date.now() - makerStartTime }, true);
                io.emit('stats', { volume: stats.volume, balances });
                await delay(5000);
                continue;
            }

            broadcastLog(`📋 ${takerBotName} Taker Order Details: ${finalAmountStr} @ $${finalPriceStr} = $${Number(finalUsdSize).toFixed(2)}`, 'info');
            let takerOrderId = null;
            try {
                // LBank uses unified createOrder
                const takerOrder = await takerBot.createOrder(CONFIG.pair, 'limit', oppSide, Number(finalAmountStr), Number(finalPriceStr));
                takerOrderId = takerOrder.id;
                broadcastLog(`✅ ${takerBotName} Taker Order Placed: ${oppSide.toUpperCase()} ${finalAmountStr} @ $${finalPriceStr}`, 'res');
                await logTradeHistory({
                    makerOrderId, makerOrderStatus: 'OPEN', takerOrderId, takerOrderStatus: 'OPEN',
                    takerPrice: parseFloat(finalPriceStr), takerAmount: parseFloat(finalAmountStr),
                    takerTotalUsd: finalUsdSize, executionTimeMs: Date.now() - makerStartTime
                }, true);
            } catch (e) {
                broadcastLog(`❌ Taker Failed: ${e.message}`, 'warn');
                try { await makerBot.cancelOrder(makerOrderId, CONFIG.pair); } catch (_) {}
                await logTradeHistory({ makerOrderId, makerOrderStatus: 'CANCELLED', takerOrderStatus: 'FAILED', executionTimeMs: Date.now() - makerStartTime }, true);
                io.emit('stats', { volume: stats.volume, balances });
                await delay(5000);
                continue;
            }

            // Wait for fills and Handle Failures (Red Logic)
            const filled = await waitForBothFills({ makerBot, takerBot, makerOrderId, takerOrderId, pair: CONFIG.pair, makerAmount: finalAmountStr, takerAmount: finalAmountStr });
            
            if (filled.success) {
                broadcastLog(`✅ Matched trade filled (maker+taker). Counting volume.`, 'success');
                stats.volume += finalUsdSize;
                stats.count++;
                await logTradeHistory({
                    makerOrderId, makerOrderStatus: 'FILLED', takerOrderId, takerOrderStatus: 'FILLED',
                    takerPrice: parseFloat(finalPriceStr), takerAmount: parseFloat(finalAmountStr),
                    takerTotalUsd: finalUsdSize, executionTimeMs: Date.now() - makerStartTime
                }, true);
            } else {
                // FAILURE HANDLING (Red Logic)
                broadcastLog(`⚠️ Fills not confirmed. Cancelling both.`, 'warn');
                try { await makerBot.cancelOrder(makerOrderId, CONFIG.pair); } catch (_) {}
                try { await takerBot.cancelOrder(takerOrderId, CONFIG.pair); } catch (_) {}
                
                const makerAfter = await fetchOrderSafe(makerBot, makerOrderId, CONFIG.pair);
                const takerAfter = await fetchOrderSafe(takerBot, takerOrderId, CONFIG.pair);
                
                await logTradeHistory({
                    makerOrderId, makerOrderStatus: deriveDbOrderStatus(makerAfter, parseFloat(finalAmountStr)),
                    takerOrderId, takerOrderStatus: deriveDbOrderStatus(takerAfter, parseFloat(finalAmountStr)),
                    takerPrice: parseFloat(finalPriceStr), takerAmount: parseFloat(finalAmountStr),
                    takerTotalUsd: finalUsdSize, executionTimeMs: Date.now() - makerStartTime
                }, true);
            }

            // Inventory & Order Sync (Red Logic)
            if (stats.count > 0 && stats.count % 10 === 0) {
                broadcastLog(`🔄 Every 10 trades refresh (trade #${stats.count}): cancel pending, sync orders, inventory snapshot.`, 'info');
                await cancelPendingOrders(botA, botB);
                await syncOrderStatuses(botA, botB);
                await takeAndLogInventorySnapshot(botA, botB, `every 10 trades`);
            }

            io.emit('stats', { volume: stats.volume, balances });
            const pacing = calculateOrganicSleep(startTime, stats.volume);
            await delay(pacing.sleepMs);

        } catch (e) {
            console.error(e);
            await delay(5000);
        }
    }
    broadcastLog("🛑 ENGINE STOPPED.");
    try { await takeAndLogInventorySnapshot(botA, botB, 'final'); } catch (_) {}
    isRunning = false;
    io.emit('status_update', false);
}

// ============================================================
// 7. CLEANUP & SOCKETS
// ============================================================
async function cancelAllOrders() {
    if(CONFIG.dryRun) return;
    try {
        // Reuse the throttled, markets-loaded instances from the engine. Only
        // fall back to fresh ones (still rate-limited) if the engine never ran —
        // the old code made un-throttled instances that reloaded markets every
        // call, which is what tripped LBank's Cloudflare rate-limit and crashed.
        const a = botA || makeBot('A');
        const b = botB || makeBot('B');
        await a.cancelAllOrders(CONFIG.pair);
        await b.cancelAllOrders(CONFIG.pair);
        broadcastLog("🚨 EMERGENCY STOP: All Orders Cancelled.", 'warn');
    } catch(e) { console.error('cancelAllOrders failed:', String((e && e.message) || e).slice(0, 200)); }
}

io.on('connection', (socket) => {
    socket.emit('status_update', isRunning);
    socket.emit('stats', { volume: stats.volume, balances });
    socket.on('request_config', () => socket.emit('config_data', CONFIG));
    socket.on('update_config', (newConfig) => {
        if (isRunning) return broadcastLog("⚠️ Stop engine to update config.", 'warn');
        CONFIG = { ...CONFIG, ...newConfig };
        socket.emit('config_data', CONFIG);
        broadcastLog("⚙️ Config Updated.", 'info');
    });
    // The dashboard's Start / Stop are remembered, so an auto-start after a
    // restart never undoes a deliberate Stop (see lbank/engineState.js).
    socket.on('start_engine', () => { engineState.writeWanted('running'); if(!isRunning) runLiveEngine(); });
    socket.on('stop_engine', async () => { engineState.writeWanted('stopped'); isRunning = false; await cancelAllOrders(); io.emit('status_update', false); });
});

(async function startServer() {
    await initDatabase();
    server.listen(5001, () => {
        console.log('✅ LBANK PURE VOLUME BOT RUNNING ON PORT 5001');
        const enabled = engineState.autoStartEnabled();
        const wanted = engineState.readWanted();
        if (engineState.shouldAutoStart({ enabled, wanted })) {
            const ms = engineState.autoStartDelayMs();
            broadcastLog(`▶️ Auto-start (LBANK_VOLUME_AUTOSTART): starting the engine in ${Math.round(ms / 1000)}s`, 'info');
            setTimeout(() => { if (!isRunning) runLiveEngine(); }, ms);
        } else if (enabled) {
            broadcastLog('⏸️ Auto-start skipped: the engine was stopped from the dashboard. Press Start Engine to run it.', 'info');
        }
    });
})();

process.on('SIGINT', async () => {
    console.log("\n🛑 DETECTED SHUTDOWN SIGNAL (Ctrl+C)");
    isRunning = false;
    try { await logSystemLog('INFO', 'System shutdown via SIGINT (Ctrl+C)'); } catch (_) {}
    try { await cancelAllOrders(); } catch (_) {}
    try { if (dbPool) await dbPool.end(); } catch (_) {}
    console.log("👋 System Exit.");
    process.exit();
});
