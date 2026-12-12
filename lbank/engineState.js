'use strict';

// Auto-start for the LBank volume bot's engine after a restart.
//
// The engine normally starts only from its dashboard (Start Engine), so every
// restart — a deploy, a crash, a server reboot — left volume trading off until
// someone pressed Start. With LBANK_VOLUME_AUTOSTART=true the process starts
// the engine by itself, unless the last thing anyone did on the dashboard was
// Stop Engine: that choice is remembered in a small state file, so a restart
// never undoes a deliberate stop.

const fs = require('fs');
const path = require('path');

const DEFAULT_STATE_FILE = path.join(__dirname, 'state', 'volume_engine.json');
const DEFAULT_DELAY_MS = 10000;

function isOn(v) {
  return ['1', 'true', 'yes', 'on'].includes(String(v == null ? '' : v).trim().toLowerCase());
}

function autoStartEnabled(env = process.env) {
  return isOn(env.LBANK_VOLUME_AUTOSTART);
}

// Delay before the auto-start, so the previous process's orders are gone and
// the database is up. A typo falls back to the default, never to 0 / NaN.
function autoStartDelayMs(env = process.env) {
  const raw = env.LBANK_VOLUME_AUTOSTART_DELAY_MS;
  if (raw == null || String(raw).trim() === '') return DEFAULT_DELAY_MS;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_DELAY_MS;
}

// 'running' | 'stopped' | null (no choice recorded yet, or unreadable).
function readWanted(file = DEFAULT_STATE_FILE) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && (s.wanted === 'running' || s.wanted === 'stopped') ? s.wanted : null;
  } catch (_) {
    return null;
  }
}

// Record what the operator asked for. Never throws: a failed write only means
// the next restart falls back to "start" (when auto-start is on).
function writeWanted(state, { file = DEFAULT_STATE_FILE, by = 'dashboard', now = () => new Date() } = {}) {
  if (state !== 'running' && state !== 'stopped') throw new Error(`bad engine state ${state}`);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ wanted: state, by, at: now().toISOString() }) + '\n');
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    return false;
  }
}

// Start on boot when auto-start is on and the last dashboard action was not Stop.
function shouldAutoStart({ enabled, wanted }) {
  return Boolean(enabled) && wanted !== 'stopped';
}

module.exports = { autoStartEnabled, autoStartDelayMs, readWanted, writeWanted, shouldAutoStart, DEFAULT_STATE_FILE, DEFAULT_DELAY_MS };
