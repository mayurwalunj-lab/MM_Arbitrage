'use strict';

// Run: node --test lbank/gridPacing.test.js
const test = require('node:test');
const assert = require('node:assert');
const { nextDelayMs, createPacer } = require('./gridPacing');

// Simulate one refresh on a fake clock: each operation takes apiMs, then pace().
async function simulate({ totalOps, windowMs, apiMs, minMs = 1000, startAt = 0 }) {
  let now = startAt;
  const pacer = createPacer({ totalOps, deadline: startAt + windowMs, minMs, clock: () => now, sleep: async (ms) => { now += ms; } });
  const waits = [];
  for (let i = 0; i < totalOps; i++) {
    now += typeof apiMs === 'function' ? apiMs(i) : apiMs;
    waits.push(await pacer.pace());
  }
  return { finishedAt: now, waits };
}

test('nextDelayMs: time left shared by the operations left, never under the minimum', () => {
  assert.strictEqual(nextDelayMs({ deadline: 100000, now: 10000, opsLeft: 9 }), 10000);
  assert.strictEqual(nextDelayMs({ deadline: 100000, now: 99500, opsLeft: 5 }), 1000);   // nearly out of time
  assert.strictEqual(nextDelayMs({ deadline: 100000, now: 120000, opsLeft: 5 }), 1000);  // past it: still the minimum
  assert.strictEqual(nextDelayMs({ deadline: 100000, now: 10000, opsLeft: 0 }), 0);      // last one done: no wait
});

test('the old fixed wait overran the 310 s stop; the new pacing finishes in the window', async () => {
  // Today's full refresh: 18 slots x (place + cancel) = 36 operations.
  // Old: 8.06 s fixed wait + ~0.5 s of API time per operation.
  const oldFinish = 36 * (290000 / 36 + 500);
  assert.ok(oldFinish > 300000, `old ${oldFinish}`);
  const { finishedAt } = await simulate({ totalOps: 36, windowMs: 280000, apiMs: 500 });
  assert.ok(finishedAt <= 281000, `new ${finishedAt}`);
  assert.ok(finishedAt < 310000);
});

test('slow API calls shorten the later waits instead of pushing past the stop', async () => {
  // LBank slow for the first 10 calls (4 s each), then normal.
  const { finishedAt, waits } = await simulate({ totalOps: 36, windowMs: 280000, apiMs: (i) => (i < 10 ? 4000 : 500) });
  assert.ok(finishedAt <= 281000, `finished at ${finishedAt}`);
  assert.ok(waits[20] < 290000 / 36, 'later waits got shorter');
});

test('few operations: still spread over the window (no burst)', async () => {
  const { finishedAt, waits } = await simulate({ totalOps: 6, windowMs: 280000, apiMs: 500 });
  assert.ok(waits[0] > 40000);
  assert.ok(finishedAt <= 281000 && finishedAt > 270000, `finished at ${finishedAt}`);
});

test('very many operations: the 1 s minimum holds even if that runs long', async () => {
  const { waits } = await simulate({ totalOps: 400, windowMs: 280000, apiMs: 500 });
  assert.ok(waits.slice(0, -1).every((w) => w >= 1000));
});
