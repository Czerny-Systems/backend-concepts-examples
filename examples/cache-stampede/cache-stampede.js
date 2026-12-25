// Purpose: the cache stampede. A popular cached value expires and every
// request that was happily reading it misses at the same moment, so one
// expired key becomes a thousand identical rebuilds hitting the database
// at once. This example implements the three standard defences: request
// coalescing (one rebuild, everyone else shares its result),
// stale-while-revalidate (serve the slightly old value while one
// background refresh replaces it), and randomised TTLs (keys warmed
// together do not expire together).

// ----- Constants -----
// How a read was answered, reported in the stats so the demo and tests
// can count exactly what happened instead of guessing.
export const OUTCOMES = Object.freeze([
  "fresh",
  "coalesced",
  "stale",
  "rebuilt",
]);

// ----- Core Logic -----
// A tiny deterministic random source (mulberry32), duplicated from the
// retry jitter example so each example stays self contained. Real code
// should use Math.random; a seeded source keeps demo output and tests
// identical on every run.
export function createSeededRandom(seed) {
  if (!Number.isInteger(seed)) {
    throw new TypeError("seed must be an integer");
  }
  let state = seed >>> 0;
  return function nextRandom() {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

// Creates an in-memory cache with stampede protection.
//
// ttlMs is how long a value stays fresh. staleMs is the extra window
// after expiry during which the old value may still be served while a
// single background refresh runs; past that window a read waits for the
// rebuild. jitterRatio spreads each key's real TTL uniformly between
// ttlMs and ttlMs * (1 + jitterRatio), so keys written in the same
// deploy warm-up do not all expire in the same second. coalesce turns
// request coalescing on or off; turning it off reproduces the stampede,
// which is what the demo measures. now and random are injectable so
// tests control time instead of sleeping through it.
export function createCache({
  ttlMs = 60_000,
  staleMs = 30_000,
  jitterRatio = 0.1,
  coalesce = true,
  now = Date.now,
  random = Math.random,
} = {}) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError("ttlMs must be a positive number");
  }
  if (!Number.isFinite(staleMs) || staleMs < 0) {
    throw new TypeError("staleMs must be a non-negative number");
  }
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
    throw new TypeError("jitterRatio must be between 0 and 1");
  }

  // key -> { value, freshUntilMs, staleUntilMs }
  const entries = new Map();
  // key -> Promise for the one rebuild currently in flight. This map is
  // the whole coalescing mechanism: the first miss starts the rebuild
  // and registers it here, later misses find it and share the result
  // instead of starting rebuilds of their own.
  const inFlight = new Map();
  const counts = { fresh: 0, coalesced: 0, stale: 0, rebuilt: 0, loads: 0 };

  function effectiveTtlMs() {
    return ttlMs * (1 + jitterRatio * random());
  }

  function store(key, value) {
    const storedAtMs = now();
    const freshUntilMs = storedAtMs + effectiveTtlMs();
    entries.set(key, {
      value,
      freshUntilMs,
      staleUntilMs: freshUntilMs + staleMs,
    });
  }

  // Runs the loader once and stores the result. A failed load stores
  // nothing, so the next read retries instead of caching the failure,
  // and every waiter sharing this promise sees the same rejection.
  function startLoad(key, loader) {
    counts.loads += 1;
    const promise = (async () => {
      const value = await loader(key);
      store(key, value);
      return value;
    })();
    if (coalesce) {
      inFlight.set(key, promise);
      // Clear the slot when the rebuild settles, whichever way it went,
      // so a later expiry can start a fresh rebuild.
      const clear = () => {
        if (inFlight.get(key) === promise) inFlight.delete(key);
      };
      promise.then(clear, clear);
    }
    return promise;
  }

  return {
    // Reads key, calling loader(key) only when a rebuild is needed.
    // Fresh values return immediately. Expired values inside the stale
    // window return immediately too, while exactly one background
    // refresh runs. Anything else waits for a rebuild, sharing the one
    // already in flight when coalescing is on.
    async get(key, loader) {
      const entry = entries.get(key);
      const atMs = now();
      if (entry && atMs < entry.freshUntilMs) {
        counts.fresh += 1;
        return entry.value;
      }
      if (entry && atMs < entry.staleUntilMs) {
        counts.stale += 1;
        if (!inFlight.has(key)) {
          // Background refresh. Its failure is swallowed here on
          // purpose: readers keep getting the stale value until the
          // stale window ends, and the next stale read retries.
          startLoad(key, loader).catch(() => {});
        }
        return entry.value;
      }
      const pending = coalesce ? inFlight.get(key) : undefined;
      if (pending) {
        counts.coalesced += 1;
        return pending;
      }
      counts.rebuilt += 1;
      return startLoad(key, loader);
    },

    // Seeds or overwrites a value directly, as a deploy warm-up would.
    // The TTL jitter still applies, which is the point: a thousand keys
    // warmed in the same second get a thousand different expiry times.
    set(key, value) {
      store(key, value);
    },

    // When a key stops being fresh, or null if it is not cached.
    // Exposed so the demo and tests can show the TTL spread directly.
    freshUntil(key) {
      const entry = entries.get(key);
      return entry ? entry.freshUntilMs : null;
    },

    stats() {
      return { ...counts };
    },
  };
}
