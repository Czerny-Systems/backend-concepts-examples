// Purpose: retry jitter. Exponential backoff alone keeps every client on
// the same schedule, so a recovering service gets hit by synchronized
// retry waves. This example implements the three standard jitter
// strategies (full, equal, and decorrelated), wraps them in a policy with
// attempt and total time budgets plus Retry-After support, and simulates
// a retry storm so the difference between marching in step and spreading
// out is measurable instead of theoretical.

// ----- Constants -----
// The jitter strategies this example supports, named the way the AWS
// Architecture Blog names them in its backoff and jitter write-up.
export const STRATEGIES = Object.freeze(["full", "equal", "decorrelated"]);

// Decorrelated jitter grows from the previous sleep by up to this factor
// before randomising, which is what spreads clients further apart.
const DECORRELATED_GROWTH_FACTOR = 3;

// ----- Core Logic -----
// A tiny deterministic random source (mulberry32). Real clients should use
// Math.random; a seeded source exists here so the demo and the tests print
// the same numbers on every run instead of asserting on luck.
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

// The exponential backoff cap for a given attempt: base, then double each
// time, never above maxMs. Attempt counting starts at 0 for the first
// retry. The cap is a ceiling, not a schedule; jitter decides where
// inside it the client actually goes.
export function backoffCap(attempt, { baseMs, maxMs }) {
  if (!Number.isInteger(attempt) || attempt < 0) {
    throw new TypeError("attempt must be a non-negative integer");
  }
  return Math.min(maxMs, baseMs * 2 ** attempt);
}

// Full jitter: pick uniformly between zero and the cap. The widest spread,
// and the strategy most systems should reach for first.
export function fullJitter(capMs, random = Math.random) {
  return random() * capMs;
}

// Equal jitter: half the cap is fixed, half is random. Clients still
// spread out, but nobody retries almost instantly.
export function equalJitter(capMs, random = Math.random) {
  const half = capMs / 2;
  return half + random() * half;
}

// Decorrelated jitter: the next sleep is random between the base and
// three times the previous sleep, clamped to the maximum. Because each
// client's history differs, their schedules drift apart instead of
// reconverging on the same cap.
export function decorrelatedJitter(previousDelayMs, { baseMs, maxMs }, random = Math.random) {
  const ceiling = Math.max(baseMs, previousDelayMs * DECORRELATED_GROWTH_FACTOR);
  return Math.min(maxMs, baseMs + random() * (ceiling - baseMs));
}

// Creates a retry policy. Jitter spreads the load out; the budgets are
// what actually remove it. delayFor returns how long to wait before the
// next attempt, or null when the client must stop: either the attempt
// limit is reached or the wait would exceed the total time budget. A
// server Retry-After is honoured as a floor, because the server knows
// better than the client when it will be ready, but it does not override
// the client's own budget.
export function createRetryPolicy({
  baseMs = 100,
  maxMs = 30_000,
  maxAttempts = 5,
  maxTotalMs = 60_000,
  strategy = "full",
  random = Math.random,
} = {}) {
  if (!Number.isFinite(baseMs) || baseMs <= 0) {
    throw new TypeError("baseMs must be a positive number");
  }
  if (!Number.isFinite(maxMs) || maxMs < baseMs) {
    throw new TypeError("maxMs must be at least baseMs");
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 0) {
    throw new TypeError("maxAttempts must be a non-negative integer");
  }
  if (!Number.isFinite(maxTotalMs) || maxTotalMs <= 0) {
    throw new TypeError("maxTotalMs must be a positive number");
  }
  if (!STRATEGIES.includes(strategy)) {
    throw new TypeError(`strategy must be one of: ${STRATEGIES.join(", ")}`);
  }
  return {
    // attempt is the retry about to be made, starting at 0. elapsedMs is
    // the total time already spent retrying. previousDelayMs feeds the
    // decorrelated strategy. retryAfterMs is the server's floor, if any.
    delayFor(attempt, { elapsedMs = 0, previousDelayMs = baseMs, retryAfterMs = null } = {}) {
      if (attempt >= maxAttempts) return null;
      const capMs = backoffCap(attempt, { baseMs, maxMs });
      let delayMs;
      if (strategy === "full") delayMs = fullJitter(capMs, random);
      else if (strategy === "equal") delayMs = equalJitter(capMs, random);
      else delayMs = decorrelatedJitter(previousDelayMs, { baseMs, maxMs }, random);
      if (retryAfterMs !== null) {
        if (!Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
          throw new TypeError("retryAfterMs must be a non-negative number");
        }
        delayMs = Math.max(delayMs, retryAfterMs);
      }
      if (elapsedMs + delayMs > maxTotalMs) return null;
      return delayMs;
    },
  };
}

// Simulates many clients retrying against a dependency that stays down,
// and reports how their retries land over time. With jitter off, every
// client waits exactly the cap, so each wave lands in a single bucket.
// With jitter on, the same number of retries spreads across the window.
// bucketMs is the width of the time buckets arrivals are counted in, and
// peakBucket is the largest number of retries landing in any one bucket,
// which is the spike a recovering service actually feels.
export function simulateRetryStorm({
  clients = 1_000,
  attempts = 4,
  baseMs = 1_000,
  maxMs = 30_000,
  bucketMs = 100,
  jitter = true,
  random = Math.random,
} = {}) {
  if (!Number.isInteger(clients) || clients <= 0) {
    throw new TypeError("clients must be a positive integer");
  }
  const buckets = new Map();
  let totalRetries = 0;
  for (let client = 0; client < clients; client += 1) {
    let elapsedMs = 0;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const capMs = backoffCap(attempt, { baseMs, maxMs });
      elapsedMs += jitter ? fullJitter(capMs, random) : capMs;
      const bucket = Math.floor(elapsedMs / bucketMs);
      buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1);
      totalRetries += 1;
    }
  }
  const peakBucket = Math.max(...buckets.values());
  return { totalRetries, bucketsUsed: buckets.size, peakBucket };
}
