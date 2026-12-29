// Purpose: show a circuit breaker opening, refusing calls without
// touching the dependency, testing recovery with trial requests, and
// closing again only after the trials succeed. A second breaker for
// a healthy dependency runs alongside, to show that one bad
// dependency does not block calls to a good one.
//
// Every number below is a simulation input, stated where it is
// used, and an injectable clock advances by those amounts instead of
// really waiting. The counts printed are this simulation's own
// output, not production measurements.

import {
  createCircuitBreaker,
  CircuitOpenError,
} from "./circuit-breaker.js";

// Simulation inputs: three counted failures inside ten seconds open
// the breaker, it then cools down for thirty seconds, and two trial
// successes in the half open state are needed to close it again.
const FAILURE_THRESHOLD = 3;
const WINDOW_MS = 10_000;
const COOLDOWN_MS = 30_000;
const TRIAL_SUCCESSES_TO_CLOSE = 2;

const clock = { ms: 0 };
const transitions = [];
const payments = createCircuitBreaker({
  name: "payments",
  failureThreshold: FAILURE_THRESHOLD,
  windowMs: WINDOW_MS,
  cooldownMs: COOLDOWN_MS,
  halfOpenSuccessesToClose: TRIAL_SUCCESSES_TO_CLOSE,
  // A clean not found answer proves the dependency is up, so it
  // does not count against it. Timeouts and server errors do.
  isFailure: (error) => error.status !== 404,
  now: () => clock.ms,
  onStateChange: ({ from, to }) => transitions.push(`${from} -> ${to}`),
});

// The fallback was decided while calm: serve the last known answer,
// clearly labelled stale, instead of a spinner that ends in an
// error. No fallback can invent a payment result, so this one only
// stands in for a read.
const staleFallback = (error) =>
  `stale cached answer (fallback after ${error.name})`;

let paymentCallsAttempted = 0;
const paymentCall = (outcome) => async () => {
  paymentCallsAttempted += 1;
  if (outcome === "ok") return "payment provider answered";
  const error = new Error(
    outcome === "not-found" ? "no such payment" : "provider timed out",
  );
  error.status = outcome === "not-found" ? 404 : 504;
  throw error;
};

async function attempt(label, outcome, options) {
  try {
    const value = await payments.execute(paymentCall(outcome), options);
    console.log(`  ${label}: ${value} [breaker ${payments.state()}]`);
  } catch (error) {
    const detail =
      error instanceof CircuitOpenError
        ? `rejected without calling, retry in ${error.retryAfterMs} ms`
        : error.message;
    console.log(`  ${label}: ${detail} [breaker ${payments.state()}]`);
  }
}

console.log(
  `Simulation inputs: ${FAILURE_THRESHOLD} counted failures in ` +
    `${WINDOW_MS} ms open the breaker, cooldown ${COOLDOWN_MS} ms, ` +
    `${TRIAL_SUCCESSES_TO_CLOSE} trial successes to close.`,
);

console.log("\nA healthy call, then the dependency starts timing out:");
await attempt("call 1", "ok");
await attempt("call 2", "timeout");
await attempt("call 3", "timeout");
console.log(
  `  failures in window: ${payments.snapshot().failuresInWindow} ` +
    `of ${FAILURE_THRESHOLD}, still closed`,
);
await attempt("call 4", "timeout");
console.log(
  `  the threshold is reached, so the breaker opens. ` +
    `Calls actually attempted so far: ${paymentCallsAttempted}`,
);

console.log("\nWhile open, calls fail fast and the fallback answers:");
await attempt("call 5", "ok", { fallback: staleFallback });
await attempt("call 6", "ok", { fallback: staleFallback });
console.log(
  `  calls actually attempted is still ${paymentCallsAttempted}. ` +
    `The dependency got quiet, and no worker waited on it.`,
);

console.log("\nOne breaker per dependency:");
{
  const search = createCircuitBreaker({
    name: "search",
    failureThreshold: FAILURE_THRESHOLD,
    windowMs: WINDOW_MS,
    cooldownMs: COOLDOWN_MS,
    now: () => clock.ms,
  });
  const value = await search.execute(async () => "search answered");
  console.log(
    `  payments is ${payments.state()}, and ${value} anyway. ` +
      `One bad provider does not block a healthy service.`,
  );
}

console.log("\nThe cooldown runs, then recovery is tested, not assumed:");
clock.ms += COOLDOWN_MS - 1_000;
await attempt("call 7, one second early", "ok");
clock.ms += 1_000;
console.log(`  cooldown over, breaker is ${payments.state()}`);
await attempt("trial 1", "timeout");
console.log(
  "  the trial failed, so the breaker opened again and the " +
    "waiting starts over",
);

clock.ms += COOLDOWN_MS;
console.log(`\nAfter the second cooldown, breaker is ${payments.state()}:`);
await attempt("trial 1", "ok");
console.log(
  `  one trial success is not enough here, breaker stays ` +
    `${payments.state()}`,
);
await attempt("trial 2", "ok");
console.log("  the second trial success closes the breaker");

console.log("\nWhat counts as a failure is a decision:");
await attempt("not found answer", "not-found");
console.log(
  `  failures in window: ${payments.snapshot().failuresInWindow}. ` +
    `The dependency answered, so the 404 did not count against it.`,
);

const snapshot = payments.snapshot();
console.log(
  `\nFinal state ${snapshot.state}. Counters from this simulation: ` +
    `${snapshot.counters.successes} successes, ` +
    `${snapshot.counters.failures} counted failures, ` +
    `${snapshot.counters.notCountedErrors} not counted error, ` +
    `${snapshot.counters.rejected} rejected without calling, ` +
    `${snapshot.counters.fallbacksRun} fallbacks run.`,
);
console.log(`State transitions: ${transitions.join(", ")}`);
console.log(
  "\nWhen a dependency is down, stop asking, fail fast, and test " +
    "your way back. Protecting your own service and giving theirs " +
    "room to recover is the same decision.",
);
