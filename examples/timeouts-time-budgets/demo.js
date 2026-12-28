// Purpose: show why timeouts set in isolation fail, and what one
// shared time budget changes. A request crosses three hops. First,
// each hop gets its own generous five second timeout, the way layers
// are usually configured one at a time, and the request runs long
// past the two seconds the caller was willing to wait. Then the same
// hops spend from one two second budget: a healthy run fits, and a
// sick hop leaves so little that the next hop is refused before it
// starts. Finally, retries are shown spending from the same budget
// instead of starting after the deadline.
//
// Every duration below is a simulation input, stated where it is
// used, and an injectable clock advances by those amounts instead of
// really waiting. The numbers printed are this simulation's own
// output, not production measurements.

import {
  createTimeBudget,
  retryWithinBudget,
  BudgetExhaustedError,
} from "./time-budget.js";

const CALLER_PATIENCE_MS = 2_000;
const ISOLATED_TIMEOUT_MS = 5_000;
const RESERVE_MS = 200; // kept back for the caller's own work and return trip
const MINIMUM_WORTH_STARTING_MS = 300;

// One simulated hop: it takes durationMs of clock time, and it is
// granted timeoutMs. Returns how long it actually ran.
function runHop(clock, { name, durationMs, timeoutMs }) {
  const ranMs = Math.min(durationMs, timeoutMs);
  clock.ms += ranMs;
  const outcome =
    durationMs <= timeoutMs
      ? `finished in ${durationMs} ms`
      : `hit its ${timeoutMs} ms timeout`;
  console.log(
    `  ${name}: granted ${timeoutMs} ms, ${outcome} (clock at ${clock.ms} ms)`,
  );
  return durationMs <= timeoutMs;
}

console.log(
  `The caller will wait ${CALLER_PATIENCE_MS} ms. ` +
    `Simulation inputs: three hops taking 1,800, 1,600, and 1,400 ms.`,
);

console.log("\nTimeouts set in isolation, five seconds each:");
{
  const clock = { ms: 0 };
  for (const [name, durationMs] of [
    ["api to service", 1_800],
    ["service to database", 1_600],
    ["service to payments", 1_400],
  ]) {
    runHop(clock, { name, durationMs, timeoutMs: ISOLATED_TIMEOUT_MS });
  }
  console.log(
    `  total ${clock.ms} ms. Every layer obeyed its own timeout, and ` +
      `the caller gave up at ${CALLER_PATIENCE_MS} ms. ` +
      `The last ${clock.ms - CALLER_PATIENCE_MS} ms of work was for nobody.`,
  );
}

console.log("\nOne shared budget of 2,000 ms, healthy hops:");
{
  const clock = { ms: 0 };
  const budget = createTimeBudget({
    totalMs: CALLER_PATIENCE_MS,
    now: () => clock.ms,
  });
  for (const [name, durationMs] of [
    ["api to service", 700],
    ["service to database", 600],
    ["service to payments", 300],
  ]) {
    const timeoutMs = budget.allocate({
      capMs: ISOLATED_TIMEOUT_MS,
      reserveMs: RESERVE_MS,
      minimumMs: MINIMUM_WORTH_STARTING_MS,
    });
    if (timeoutMs === null) {
      console.log(
        `  ${name}: refused, only ${budget.remainingMs()} ms left. Failing fast.`,
      );
      break;
    }
    runHop(clock, { name, durationMs, timeoutMs });
  }
  console.log(
    `  total ${budget.elapsedMs()} ms, ${budget.remainingMs()} ms to spare. ` +
      `Each hop got what was left, never a fresh allowance.`,
  );
}

console.log("\nThe same budget, one sick hop:");
{
  const clock = { ms: 0 };
  const budget = createTimeBudget({
    totalMs: CALLER_PATIENCE_MS,
    now: () => clock.ms,
  });
  for (const [name, durationMs] of [
    ["api to service", 700],
    ["service to database", 900],
    ["service to payments", 1_400],
  ]) {
    const timeoutMs = budget.allocate({
      capMs: ISOLATED_TIMEOUT_MS,
      reserveMs: RESERVE_MS,
      minimumMs: MINIMUM_WORTH_STARTING_MS,
    });
    if (timeoutMs === null) {
      console.log(
        `  ${name}: refused before starting, only ${budget.remainingMs()} ms ` +
          `left and ${RESERVE_MS} ms of it is the reserve. ` +
          `The slot is freed for a request that still has a chance.`,
      );
      break;
    }
    runHop(clock, { name, durationMs, timeoutMs });
  }
  console.log(
    `  stopped at ${budget.elapsedMs()} ms instead of discovering the ` +
      `problem after the caller left.`,
  );
}

console.log("\nRetries inside the budget:");
{
  const clock = { ms: 0 };
  const budget = createTimeBudget({
    totalMs: CALLER_PATIENCE_MS,
    now: () => clock.ms,
  });
  // Simulation input: every attempt takes 500 ms and fails. The
  // per-attempt cap is 500 ms and the pause between attempts is
  // 100 ms, all charged to the same 2,000 ms.
  const alwaysFails = async ({ timeoutMs }) => {
    clock.ms += 500;
    console.log(
      `  attempt granted ${timeoutMs} ms, failed after 500 ms ` +
        `(clock at ${clock.ms} ms, ${budget.remainingMs()} ms left)`,
    );
    throw new Error("dependency unavailable");
  };
  try {
    await retryWithinBudget(alwaysFails, {
      budget,
      maxAttempts: 5,
      perAttemptMs: 500,
      backoffMs: 100,
      reserveMs: RESERVE_MS,
      minimumMs: MINIMUM_WORTH_STARTING_MS,
      sleep: async (ms) => {
        clock.ms += ms;
        console.log(`  pausing ${ms} ms, charged to the budget`);
      },
    });
  } catch (error) {
    if (!(error instanceof BudgetExhaustedError)) throw error;
    console.log(
      `  stopped after ${error.attempts} attempts with ` +
        `${error.remainingMs} ms left, instead of retrying past the ` +
        `deadline. Last failure: ${error.cause.message}.`,
    );
  }
}

console.log(
  "\nOne request, one budget, and every hop spends from the same account. " +
    "Give every call a deadline, pass what is left downstream, and let " +
    "late work stop instead of piling up.",
);
