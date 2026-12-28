// Purpose: timeouts and time budgets. Every network call needs a
// deadline, because a dependency that never answers holds a worker, a
// connection, and a slot in your pool while it decides. The trap is
// setting each timeout in isolation: the API allows five seconds, the
// service it calls allows five seconds, the database under that allows
// five seconds, and the request runs long past the point where the
// caller gave up. The work continues for nobody.
//
// A time budget fixes that. The request starts with one total
// allowance, and every hop receives what is left, not a fresh
// allowance. The budget only shrinks as the request moves. A hop that
// receives almost no time can fail fast instead of starting expensive
// work that cannot finish, and retries spend from the same account
// instead of starting after the deadline.
//
// One limit is worth naming in code, not just in prose: a timeout
// tells you that you stopped waiting. It does not tell you whether
// the other side finished the work. That is why callWithTimeout hands
// the operation an AbortSignal, so cooperative work can actually stop,
// and why timeouts pair with idempotency keys for work that cannot be
// called back.

// ---------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------

// Thrown when a single call runs past the timeout it was given. The
// operation may still finish on the other side; this error only says
// the caller stopped waiting.
export class TimeoutError extends Error {
  constructor(timeoutMs) {
    super(`call timed out after ${timeoutMs} ms`);
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

// Thrown when the shared budget cannot fund a call at all, so the
// call is refused before it starts. Failing fast frees the slot for
// a request that still has a chance.
export class BudgetExhaustedError extends Error {
  constructor(message, { remainingMs = 0, attempts = 0, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "BudgetExhaustedError";
    this.remainingMs = remainingMs;
    this.attempts = attempts;
  }
}

// ---------------------------------------------------------------------
// The budget
// ---------------------------------------------------------------------

function requirePositive(name, value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive number`);
  }
}

function requireNonNegative(name, value) {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative number`);
  }
}

// Creates one request's time budget. Options:
//   totalMs      the whole allowance for the request, across every hop
//                and every retry
//   now          clock function returning milliseconds, injectable so
//                demos and tests can control time (default Date.now)
//   deadlineMs   an absolute deadline instead of a duration, the form
//                many systems pass downstream: finish by this moment,
//                or do not bother. When given, it wins over totalMs.
export function createTimeBudget({ totalMs, deadlineMs, now = Date.now } = {}) {
  if (typeof now !== "function") {
    throw new TypeError("now must be a function");
  }
  const startedAtMs = now();
  let deadline;
  if (deadlineMs !== undefined) {
    if (!Number.isFinite(deadlineMs)) {
      throw new TypeError("deadlineMs must be a finite number");
    }
    deadline = deadlineMs;
  } else {
    requirePositive("totalMs", totalMs);
    deadline = startedAtMs + totalMs;
  }
  const total = deadline - startedAtMs;
  if (total <= 0) {
    throw new TypeError("the deadline must be in the future");
  }

  const budget = {
    // The original allowance. It never grows; hops only spend it.
    totalMs: total,

    // The absolute moment by which everything must be done. This is
    // the value to pass downstream when the next service can take a
    // deadline rather than a duration.
    deadlineMs() {
      return deadline;
    },

    elapsedMs() {
      return Math.max(0, now() - startedAtMs);
    },

    // What is left to spend. Clamped at zero: an overdrawn budget is
    // spent, not negative, so callers never allocate negative time.
    remainingMs() {
      return Math.max(0, deadline - now());
    },

    expired() {
      return now() >= deadline;
    },

    hasAtLeast(ms) {
      requireNonNegative("ms", ms);
      return budget.remainingMs() >= ms;
    },

    // Decides how long one hop may take. The answer is the smallest
    // of three limits: the hop's own cap, what the budget has left,
    // and what is left after keeping a reserve for the caller's own
    // work and the trip back. Returns null when what remains is
    // below minimumMs, because starting work that cannot finish
    // only holds resources. Null means fail fast.
    allocate({ capMs = Infinity, reserveMs = 0, minimumMs = 1 } = {}) {
      if (capMs !== Infinity) requirePositive("capMs", capMs);
      requireNonNegative("reserveMs", reserveMs);
      requirePositive("minimumMs", minimumMs);
      const availableMs = budget.remainingMs() - reserveMs;
      const timeoutMs = Math.min(capMs, availableMs);
      return timeoutMs >= minimumMs ? timeoutMs : null;
    },

    // Hands a downstream hop its own budget that can never outlive
    // this one. The child deadline is this deadline minus the
    // reserve, capped further if the hop has its own limit. Returns
    // null when there is not enough left to fund the hop at all.
    child({ capMs = Infinity, reserveMs = 0, minimumMs = 1 } = {}) {
      const timeoutMs = budget.allocate({ capMs, reserveMs, minimumMs });
      if (timeoutMs === null) return null;
      return createTimeBudget({ totalMs: timeoutMs, now });
    },
  };

  return budget;
}

// ---------------------------------------------------------------------
// One call, one deadline
// ---------------------------------------------------------------------

// Runs one operation under a timeout drawn from the shared budget.
// Options:
//   budget     the request budget to spend from (optional; without
//              one, timeoutMs alone is the limit)
//   timeoutMs  this call's own cap, before the budget shrinks it
//   reserveMs  time to keep back for the caller after this call
//   minimumMs  below this much remaining time, do not start at all
//
// The operation receives { signal, timeoutMs }: the timeout it was
// actually granted, and an AbortSignal that fires when that timeout
// expires, so cooperative work can stop instead of running on for
// nobody. If the budget cannot fund the call, the operation is never
// invoked and BudgetExhaustedError is thrown instead.
export async function callWithTimeout(
  operation,
  { budget, timeoutMs: capMs, reserveMs = 0, minimumMs = 1 } = {},
) {
  if (typeof operation !== "function") {
    throw new TypeError("operation must be a function");
  }
  let timeoutMs;
  if (budget !== undefined) {
    timeoutMs = budget.allocate({ capMs, reserveMs, minimumMs });
    if (timeoutMs === null) {
      throw new BudgetExhaustedError(
        `only ${budget.remainingMs()} ms left in the budget, ` +
          `not enough to start this call`,
        { remainingMs: budget.remainingMs() },
      );
    }
  } else {
    requirePositive("timeoutMs", capMs);
    timeoutMs = capMs;
  }

  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      // Tell cooperative work to stop, then stop waiting either way.
      controller.abort();
      reject(new TimeoutError(timeoutMs));
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      operation({ signal: controller.signal, timeoutMs }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------
// Retries that live inside the budget
// ---------------------------------------------------------------------

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Retries an operation, with every attempt and every pause between
// attempts charged to the same budget. Options:
//   budget        the request budget (required; retries without one
//                 are how a deadline gets ignored)
//   maxAttempts   hard cap on attempts, budget or no budget
//   perAttemptMs  cap for a single attempt, before the budget
//                 shrinks it
//   backoffMs     pause between attempts, a number or a function of
//                 the attempt index. The pause is charged too, and
//                 a retry whose pause would eat the budget is not
//                 started.
//   reserveMs     time to keep back for the caller
//   minimumMs     below this much remaining time, stop
//   sleep         injectable pause, so tests can advance a fake
//                 clock instead of really waiting
//
// Resolves with { value, attempts }. When the budget runs out it
// throws BudgetExhaustedError carrying the attempt count and the last
// failure as its cause, rather than starting one more attempt the
// caller will never see the result of.
export async function retryWithinBudget(
  operation,
  {
    budget,
    maxAttempts = 3,
    perAttemptMs,
    backoffMs = 0,
    reserveMs = 0,
    minimumMs = 1,
    sleep = defaultSleep,
  } = {},
) {
  if (typeof operation !== "function") {
    throw new TypeError("operation must be a function");
  }
  if (!budget || typeof budget.allocate !== "function") {
    throw new TypeError("retryWithinBudget needs a budget");
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new TypeError("maxAttempts must be a positive integer");
  }
  if (typeof sleep !== "function") {
    throw new TypeError("sleep must be a function");
  }

  let attempts = 0;
  let lastError;
  while (attempts < maxAttempts) {
    const timeoutMs = budget.allocate({
      capMs: perAttemptMs,
      reserveMs,
      minimumMs,
    });
    if (timeoutMs === null) break;

    attempts += 1;
    const attemptStartedAtMs = budget.elapsedMs();
    try {
      const value = await callWithTimeout(operation, {
        timeoutMs,
      });
      // A result that arrives after its allocation is too late to
      // use, even if the work eventually succeeded. The caller has
      // already moved on, so count it as the timeout it was.
      if (budget.elapsedMs() - attemptStartedAtMs > timeoutMs) {
        throw new TimeoutError(timeoutMs);
      }
      return { value, attempts };
    } catch (error) {
      lastError = error;
    }

    if (attempts >= maxAttempts) break;
    const pauseMs =
      typeof backoffMs === "function" ? backoffMs(attempts) : backoffMs;
    requireNonNegative("backoffMs", pauseMs);
    // The pause is spending too. If pausing leaves nothing worth
    // retrying with, stop now instead of sleeping into the deadline.
    if (!budget.hasAtLeast(pauseMs + reserveMs + minimumMs)) break;
    if (pauseMs > 0) await sleep(pauseMs);
  }

  throw new BudgetExhaustedError(
    `stopped after ${attempts} attempt(s) with ` +
      `${budget.remainingMs()} ms left in the budget`,
    { remainingMs: budget.remainingMs(), attempts, cause: lastError },
  );
}
