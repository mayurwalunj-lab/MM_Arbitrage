'use strict';

// Pacing for the grid refresh: spread the place / cancel calls over the time
// window, counting the time the API calls themselves take.
//
// The old pacing worked out one fixed wait up front (window / operations, e.g.
// 290 s / 36 = 8.1 s) and waited that long after every call. The calls' own
// time (balance check, create, cancel, DB log: ~0.5 s each) came on top, so a
// full 18-order refresh took 306-330 s against the 310 s hard stop, and the
// last orders were skipped whenever LBank was slow. Now each wait is the time
// left until the target finish, shared by the operations still to do, so slow
// calls shorten the later waits instead of pushing the refresh past the stop.

const DEFAULT_MIN_DELAY_MS = 1000; // never hit the API faster than this

// Wait before the next operation.
//   deadline: ms timestamp by which the last operation should have started
//   opsLeft:  operations still to do (after the one just finished)
function nextDelayMs({ deadline, now, opsLeft, minMs = DEFAULT_MIN_DELAY_MS }) {
  if (!(opsLeft > 0)) return 0; // nothing left: no reason to wait
  const msLeft = deadline - now;
  return Math.max(minMs, Math.floor(msLeft / opsLeft));
}

// A pacer for one refresh. Call pace() once after each operation.
function createPacer({ totalOps, deadline, minMs = DEFAULT_MIN_DELAY_MS, clock = Date.now, sleep }) {
  let done = 0;
  return {
    async pace() {
      done++;
      const ms = nextDelayMs({ deadline, now: clock(), opsLeft: totalOps - done, minMs });
      if (ms > 0) await sleep(ms);
      return ms;
    },
    get done() { return done; },
  };
}

module.exports = { nextDelayMs, createPacer, DEFAULT_MIN_DELAY_MS };
