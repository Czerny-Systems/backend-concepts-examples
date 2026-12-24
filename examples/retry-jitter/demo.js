// Purpose: show a retry storm with and without jitter. One thousand
// clients time out together and retry against a dependency that stays
// down. Plain exponential backoff keeps them marching in step, so every
// wave lands at once. Full jitter spreads the same retries over time,
// and the peak a recovering service feels drops with it.

import {
  createRetryPolicy,
  createSeededRandom,
  simulateRetryStorm,
} from "./retry-jitter.js";

// A seeded random source keeps the demo output identical on every run.
const CLIENTS = 1_000;
const ATTEMPTS = 4;
const BUCKET_MS = 100;

const plain = simulateRetryStorm({
  clients: CLIENTS,
  attempts: ATTEMPTS,
  bucketMs: BUCKET_MS,
  jitter: false,
  random: createSeededRandom(42),
});
const jittered = simulateRetryStorm({
  clients: CLIENTS,
  attempts: ATTEMPTS,
  bucketMs: BUCKET_MS,
  jitter: true,
  random: createSeededRandom(42),
});

console.log(`${CLIENTS} clients, ${ATTEMPTS} retries each, arrivals counted per ${BUCKET_MS} ms:`);
console.log(
  "  backoff only:".padEnd(18),
  `${plain.totalRetries} retries in ${plain.bucketsUsed} buckets, peak ${plain.peakBucket} at once`,
);
console.log(
  "  with jitter:".padEnd(18),
  `${jittered.totalRetries} retries in ${jittered.bucketsUsed} buckets, peak ${jittered.peakBucket} at once`,
);
console.log("Same retries. One arrives as a wall, the other as a slope.");

// One client's schedule under a real policy, with budgets doing their job.
const policy = createRetryPolicy({
  baseMs: 200,
  maxMs: 5_000,
  maxAttempts: 5,
  maxTotalMs: 4_000,
  strategy: "full",
  random: createSeededRandom(7),
});
let elapsedMs = 0;
for (let attempt = 0; ; attempt += 1) {
  // The server asks for at least 900 ms on the second failure.
  const retryAfterMs = attempt === 1 ? 900 : null;
  const delayMs = policy.delayFor(attempt, { elapsedMs, retryAfterMs });
  if (delayMs === null) {
    console.log(`attempt ${attempt}: policy says stop (budget spent at ${Math.round(elapsedMs)} ms)`);
    break;
  }
  console.log(
    `attempt ${attempt}: wait ${Math.round(delayMs)} ms` +
      (retryAfterMs ? ` (Retry-After floor ${retryAfterMs} ms honoured)` : ""),
  );
  elapsedMs += delayMs;
}
