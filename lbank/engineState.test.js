'use strict';

// Run: node --test lbank/engineState.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { autoStartEnabled, autoStartDelayMs, readWanted, writeWanted, shouldAutoStart, DEFAULT_DELAY_MS } = require('./engineState');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-state-')), 'sub', 'volume_engine.json');

test('autoStartEnabled: only explicit yes values turn it on', () => {
  for (const v of ['true', 'TRUE', '1', 'yes', 'on', ' true ']) assert.strictEqual(autoStartEnabled({ LBANK_VOLUME_AUTOSTART: v }), true, v);
  for (const v of [undefined, '', 'false', '0', 'no', 'off', 'maybe']) assert.strictEqual(autoStartEnabled({ LBANK_VOLUME_AUTOSTART: v }), false, String(v));
});

test('autoStartDelayMs: default 10s, typos fall back to the default', () => {
  assert.strictEqual(autoStartDelayMs({}), DEFAULT_DELAY_MS);
  assert.strictEqual(autoStartDelayMs({ LBANK_VOLUME_AUTOSTART_DELAY_MS: '' }), DEFAULT_DELAY_MS);
  assert.strictEqual(autoStartDelayMs({ LBANK_VOLUME_AUTOSTART_DELAY_MS: '15000' }), 15000);
  assert.strictEqual(autoStartDelayMs({ LBANK_VOLUME_AUTOSTART_DELAY_MS: '0' }), 0);
  assert.strictEqual(autoStartDelayMs({ LBANK_VOLUME_AUTOSTART_DELAY_MS: '10s' }), DEFAULT_DELAY_MS);
  assert.strictEqual(autoStartDelayMs({ LBANK_VOLUME_AUTOSTART_DELAY_MS: '-5' }), DEFAULT_DELAY_MS);
});

test('state file: written and read back, folder created, missing/corrupt reads as null', () => {
  const file = tmpFile();
  assert.strictEqual(readWanted(file), null); // nothing yet
  assert.strictEqual(writeWanted('running', { file }), true);
  assert.strictEqual(readWanted(file), 'running');
  assert.strictEqual(writeWanted('stopped', { file }), true);
  assert.strictEqual(readWanted(file), 'stopped');
  fs.writeFileSync(file, 'not json');
  assert.strictEqual(readWanted(file), null);
  fs.writeFileSync(file, JSON.stringify({ wanted: 'paused' }));
  assert.strictEqual(readWanted(file), null);
  assert.throws(() => writeWanted('paused', { file }), /bad engine state/);
});

test('state file: a write that cannot happen returns false instead of throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-state-'));
  const blocker = path.join(dir, 'a-file');
  fs.writeFileSync(blocker, 'x');
  assert.strictEqual(writeWanted('running', { file: path.join(blocker, 'volume_engine.json') }), false);
});

test('shouldAutoStart: on unless off, or the last dashboard action was Stop', () => {
  assert.strictEqual(shouldAutoStart({ enabled: true, wanted: null }), true);       // first boot with auto-start on
  assert.strictEqual(shouldAutoStart({ enabled: true, wanted: 'running' }), true);  // was running before the restart
  assert.strictEqual(shouldAutoStart({ enabled: true, wanted: 'stopped' }), false); // someone pressed Stop: respect it
  assert.strictEqual(shouldAutoStart({ enabled: false, wanted: 'running' }), false);
  assert.strictEqual(shouldAutoStart({ enabled: false, wanted: null }), false);
});
