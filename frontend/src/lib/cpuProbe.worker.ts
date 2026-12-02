/**
 * Whole-machine CPU contention probe for the load governor's telemetry.
 *
 * Everything else the governor measures only says whether *this page* kept up. Users report the
 * opposite symptom — Connect keeps up while the rest of the computer (other tabs, other apps)
 * gets sluggish — so this measures how much CPU is left for anyone: once a second it runs the
 * same fixed piece of arithmetic and reports how long it took, plus how late its own timer fired.
 * On an idle machine both stay at their floor; when every core is busy the OS time-slices this
 * thread with everyone else and both stretch. Compare against the session's own floor (the
 * summary script uses a low percentile), not across machines.
 *
 * Runs in a dedicated worker: not throttled when the tab is hidden, and never blocks the page.
 * Cost: a few ms of one core per second.
 */

const TICK_MS = 1000;
/** The fixed work the result is expressed in: ms to do this many iterations at the measured speed. */
const ITERATIONS = 400_000;
const CHUNK = 20_000;
/** Run for about this long each tick, however fast the machine is. */
const TARGET_MS = 4;
const MAX_CHUNKS = 400;

let lastTick = performance.now();
let sink = 1;

/**
 * Time-boxed rather than fixed (2026-12-01): the fixed 400k-iteration loop reported 0ms in
 * practically every call since it was added (62k of 63k samples), though it takes ~1.7ms in V8.
 * Measuring how many iterations fit in ~4ms and scaling to ITERATIONS gives the same number
 * without depending on one short span reading right; Date.now covers a performance.now that
 * didn't advance, and the checksum goes out with the result so the loop can't be dropped.
 */
function work(): number {
  const t0 = performance.now();
  const d0 = Date.now();
  let x = sink;
  let chunks = 0;
  do {
    for (let i = 1; i <= CHUNK; i += 1) x = (x * 1.000001 + Math.sqrt(i)) % 1e9;
    chunks += 1;
  } while (performance.now() - t0 < TARGET_MS && chunks < MAX_CHUNKS);
  sink = x || 1;
  let elapsed = performance.now() - t0;
  if (elapsed <= 0) elapsed = Date.now() - d0;
  return elapsed > 0 ? (elapsed * ITERATIONS) / (chunks * CHUNK) : 0;
}

setInterval(() => {
  const now = performance.now();
  const lateMs = Math.max(0, now - lastTick - TICK_MS);
  lastTick = now;
  const workMs = work();
  self.postMessage({ workMs, lateMs, check: sink > 0 ? 1 : 0 });
}, TICK_MS);
