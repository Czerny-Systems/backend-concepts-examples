// Purpose: show a cache stampede and its defences, measured. A popular
// key expires and a thousand requests arrive together. Without
// coalescing every one of them rebuilds the value. With coalescing one
// rebuild serves them all. Then stale-while-revalidate answers
// instantly from the old value, and randomised TTLs spread a warm-up's
// expiry times so the herd never forms. All numbers below are this
// simulation's own output, with its inputs stated.

import { createCache, createSeededRandom } from "./cache-stampede.js";

const REQUESTS = 1_000;
const REBUILD_MS = 50;

// A rebuild that takes real time, so concurrent readers genuinely
// overlap the way they would against a slow database query.
function makeLoader(counter) {
  return async () => {
    counter.loads += 1;
    await new Promise((resolve) => setTimeout(resolve, REBUILD_MS));
    return "the expensive homepage payload";
  };
}

async function stampede(coalesce) {
  const counter = { loads: 0 };
  const cache = createCache({ ttlMs: 60_000, staleMs: 0, coalesce });
  // The key is not cached, as if it just expired: every request misses.
  await Promise.all(
    Array.from({ length: REQUESTS }, () => cache.get("homepage", makeLoader(counter))),
  );
  return counter.loads;
}

const unprotected = await stampede(false);
const protectedLoads = await stampede(true);
console.log(`${REQUESTS} requests miss the same expired key, rebuild takes ${REBUILD_MS} ms:`);
console.log("  no coalescing:".padEnd(18), `${unprotected} rebuilds hit the database`);
console.log("  with coalescing:".padEnd(18), `${protectedLoads} rebuild, ${REQUESTS - protectedLoads} requests share its result`);

// Stale-while-revalidate, on a controllable clock so the demo does not
// have to wait out a real TTL.
let clockMs = 0;
const staleCache = createCache({
  ttlMs: 1_000,
  staleMs: 5_000,
  jitterRatio: 0,
  now: () => clockMs,
});
staleCache.set("pricing", "prices from a second ago");
clockMs = 2_000; // expired, but inside the stale window
let refreshes = 0;
const served = await staleCache.get("pricing", async () => {
  refreshes += 1;
  return "fresh prices";
});
console.log(`expired key inside its stale window: served "${served}" immediately, ${refreshes} background refresh started`);
await new Promise((resolve) => setTimeout(resolve, 0));
console.log(`after the refresh lands: "${await staleCache.get("pricing", async () => "unused")}"`);

// Randomised TTLs: warm a thousand keys in the same instant and look at
// how their expiry times spread instead of landing on one second.
const warmCache = createCache({
  ttlMs: 3_600_000,
  jitterRatio: 0.1,
  now: () => 0,
  random: createSeededRandom(42),
});
const expiries = [];
for (let i = 0; i < REQUESTS; i += 1) {
  warmCache.set(`key-${i}`, i);
  expiries.push(warmCache.freshUntil(`key-${i}`));
}
const spreadSeconds = Math.round((Math.max(...expiries) - Math.min(...expiries)) / 1_000);
console.log(`${REQUESTS} keys warmed together with a 1 hour TTL and 10% jitter: expiries spread over ${spreadSeconds} seconds instead of one instant`);
console.log("A cache does not remove the work. It concentrates it at expiry. Design for that moment.");
