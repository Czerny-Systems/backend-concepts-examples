// Purpose: circuit breakers. When a dependency starts failing, the
// worst thing a caller can do is keep asking it for help at full
// speed. Every request waits, holds a worker, and often retries, so
// the struggling service gets more load exactly when it can handle
// less, and the caller's own service fills with requests that cannot
// succeed. One sick corner becomes an outage everywhere.
//
// A circuit breaker is the decision to stop calling for a while. It
// counts recent failures to one dependency. When they pass a
// threshold inside a window, the breaker opens: new calls fail
// immediately, without touching the network, and the caller can run
// a fallback, serve stale data with a clear label, or return an
// honest error fast. After a cooldown, the breaker does not simply
// close and release the flood. It goes half open and lets a small
// number of trial requests through. Enough trial successes close it.
// A trial failure opens it again and the waiting starts over.
// Recovery is tested, not assumed.
//
// Three details decide whether a breaker helps or hurts. First,
// count failures over a window, not forever, because ten failures in
// a minute means something different from ten failures in a week.
// Second, decide what counts as a failure: a timeout or a server
// error usually does, while a clean not found response usually does
// not, because the dependency answered. Third, give each dependency
// its own breaker, so one bad payment provider does not block calls
// to a healthy search service. Timeouts, retries, and breakers work
// as a team: the timeout bounds one attempt, the retry policy
// decides whether another attempt is safe, and the breaker decides
// whether attempts should happen at all right now.

// ---------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------

// Thrown when a call is refused without being attempted, either
// because the breaker is open and still cooling down, or because it
// is half open and its trial slots are already taken. The operation
// was never invoked, so nothing was sent to the dependency. That is
// the point. retryAfterMs says when a trial may be allowed, so a
// caller can schedule around it instead of guessing.
export class CircuitOpenError extends Error {
  constructor(name, { state, retryAfterMs }) {
    super(
      state === "half-open"
        ? `circuit breaker "${name}" is half open and its trial ` +
            `slots are taken`
        : `circuit breaker "${name}" is open; a trial may be ` +
            `allowed in ${retryAfterMs} ms`,
    );
    this.name = "CircuitOpenError";
    this.breakerName = name;
    this.state = state;
    this.retryAfterMs = retryAfterMs;
  }
}

// ---------------------------------------------------------------------
// The breaker
// ---------------------------------------------------------------------

function requirePositiveInteger(name, value) {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
}

function requirePositive(name, value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive number`);
  }
}

// Creates one circuit breaker for one dependency. Options:
//   name                        label used in errors and snapshots,
//                               and the unit of isolation: one
//                               breaker per dependency
//   failureThreshold            counted failures inside the window
//                               that open the breaker
//   windowMs                    how long a failure counts for.
//                               Failures older than this expire, so
//                               a slow trickle never opens it
//   cooldownMs                  how long the breaker stays open
//                               before a trial is allowed
//   halfOpenMaxConcurrentTrials trial calls allowed in flight at
//                               once while half open, so recovery
//                               is probed, not flooded
//   halfOpenSuccessesToClose    trial successes needed to close.
//                               More than one guards against one
//                               lucky answer ending the cooldown
//   isFailure                   decides whether an error counts
//                               against the dependency. Default:
//                               every error counts. Pass a predicate
//                               to exclude answers that prove the
//                               dependency is up, such as a clean
//                               not found response
//   now                         clock returning milliseconds,
//                               injectable so demos and tests can
//                               control time (default Date.now)
//   onStateChange               called with { name, from, to, atMs }
//                               on every transition, the hook real
//                               code uses for metrics and alerts. An
//                               open breaker deserves an alert, not
//                               silence
export function createCircuitBreaker({
  name = "dependency",
  failureThreshold = 5,
  windowMs = 60_000,
  cooldownMs = 30_000,
  halfOpenMaxConcurrentTrials = 1,
  halfOpenSuccessesToClose = 1,
  isFailure = () => true,
  now = Date.now,
  onStateChange,
} = {}) {
  if (typeof name !== "string" || name.length === 0) {
    throw new TypeError("name must be a non-empty string");
  }
  requirePositiveInteger("failureThreshold", failureThreshold);
  requirePositive("windowMs", windowMs);
  requirePositive("cooldownMs", cooldownMs);
  requirePositiveInteger(
    "halfOpenMaxConcurrentTrials",
    halfOpenMaxConcurrentTrials,
  );
  requirePositiveInteger(
    "halfOpenSuccessesToClose",
    halfOpenSuccessesToClose,
  );
  if (typeof isFailure !== "function") {
    throw new TypeError("isFailure must be a function");
  }
  if (typeof now !== "function") {
    throw new TypeError("now must be a function");
  }
  if (onStateChange !== undefined && typeof onStateChange !== "function") {
    throw new TypeError("onStateChange must be a function");
  }

  // "closed" lets calls through and counts failures. "open" refuses
  // calls without attempting them. "half-open" lets a few trial
  // calls through to test whether the dependency has recovered.
  let state = "closed";
  let failureTimestampsMs = [];
  let openedAtMs = null;
  let trialsInFlight = 0;
  let trialSuccesses = 0;

  // Lifetime counters for metrics. Rejected calls are counted apart
  // from failures, because a rejected call never reached the
  // dependency and says nothing new about its health.
  const counters = {
    successes: 0,
    failures: 0,
    notCountedErrors: 0,
    rejected: 0,
    fallbacksRun: 0,
  };

  function transition(to) {
    if (state === to) return;
    const from = state;
    state = to;
    if (onStateChange) {
      onStateChange({ name, from, to, atMs: now() });
    }
  }

  // Failures only count inside the window. Pruning on every read
  // keeps the count honest without a background timer.
  function pruneFailures() {
    const cutoffMs = now() - windowMs;
    failureTimestampsMs = failureTimestampsMs.filter(
      (atMs) => atMs > cutoffMs,
    );
  }

  function open() {
    openedAtMs = now();
    trialSuccesses = 0;
    transition("open");
  }

  function close() {
    // A recovered dependency starts with a clean record. Keeping the
    // old failures would reopen the breaker on the first new error,
    // long after the incident that earned them.
    failureTimestampsMs = [];
    openedAtMs = null;
    trialSuccesses = 0;
    transition("closed");
  }

  // The state right now, applying the cooldown lazily: an open
  // breaker whose cooldown has elapsed is half open, whether or not
  // a call has arrived to notice. No timer is needed, and the
  // transition is reported the moment anyone looks.
  function currentState() {
    if (state === "open" && now() - openedAtMs >= cooldownMs) {
      trialSuccesses = 0;
      transition("half-open");
    }
    return state;
  }

  function retryAfterMs() {
    if (state !== "open") return 0;
    return Math.max(0, openedAtMs + cooldownMs - now());
  }

  // Runs one operation through the breaker. Options:
  //   fallback  called with the error when the operation fails or
  //             the call is rejected, and its return value becomes
  //             the result. Decide the fallback while calm, not
  //             during the incident: cached data with a clear
  //             label, a queued job for later, or no fallback at
  //             all and an honest error that arrives quickly. If
  //             the fallback itself throws, that error propagates.
  //
  // Without a fallback, the operation's own error propagates, and a
  // rejected call throws CircuitOpenError. The operation is never
  // invoked for a rejected call.
  async function execute(operation, { fallback } = {}) {
    if (typeof operation !== "function") {
      throw new TypeError("operation must be a function");
    }
    if (fallback !== undefined && typeof fallback !== "function") {
      throw new TypeError("fallback must be a function");
    }

    const runFallback = async (error) => {
      counters.fallbacksRun += 1;
      return fallback(error);
    };

    const stateAtCall = currentState();

    if (stateAtCall === "open") {
      counters.rejected += 1;
      const error = new CircuitOpenError(name, {
        state: "open",
        retryAfterMs: retryAfterMs(),
      });
      if (fallback) return runFallback(error);
      throw error;
    }

    const isTrial = stateAtCall === "half-open";
    if (isTrial) {
      if (trialsInFlight >= halfOpenMaxConcurrentTrials) {
        // The probe is already running. Extra calls wait for its
        // verdict by failing fast, not by joining the flood.
        counters.rejected += 1;
        const error = new CircuitOpenError(name, {
          state: "half-open",
          retryAfterMs: 0,
        });
        if (fallback) return runFallback(error);
        throw error;
      }
      trialsInFlight += 1;
    }

    try {
      const value = await operation();
      counters.successes += 1;
      // Only a verdict delivered while still half open counts. A
      // slow trial that finishes after another trial already closed
      // or reopened the breaker must not move it again.
      if (isTrial && state === "half-open") {
        trialSuccesses += 1;
        if (trialSuccesses >= halfOpenSuccessesToClose) close();
      }
      return value;
    } catch (error) {
      if (!isFailure(error)) {
        // The dependency answered, so this is not evidence it is
        // down. In the half open state it even counts as a trial
        // success, because the question being tested is whether the
        // dependency responds at all.
        counters.notCountedErrors += 1;
        if (isTrial && state === "half-open") {
          trialSuccesses += 1;
          if (trialSuccesses >= halfOpenSuccessesToClose) close();
        }
        if (fallback) return runFallback(error);
        throw error;
      }

      counters.failures += 1;
      if (isTrial) {
        // One counted trial failure is verdict enough: the
        // dependency is not back, so the cooldown starts over.
        if (state === "half-open") open();
      } else {
        failureTimestampsMs.push(now());
        pruneFailures();
        // A call admitted while closed may fail after other calls
        // already opened the breaker. It still counts in the
        // window, but it must not restart a cooldown already
        // running.
        if (
          state === "closed" &&
          failureTimestampsMs.length >= failureThreshold
        ) {
          open();
        }
      }
      if (fallback) return runFallback(error);
      throw error;
    } finally {
      if (isTrial) trialsInFlight -= 1;
    }
  }

  return {
    name,

    execute,

    // The current state, with the cooldown applied. Reading the
    // state is how metrics and health checks watch the breaker.
    state: currentState,

    // A plain snapshot for metrics, logs, and tests. failuresInWindow
    // is the count that can still open the breaker; the lifetime
    // counters say how the breaker has behaved since it was created.
    snapshot() {
      const stateNow = currentState();
      pruneFailures();
      return {
        name,
        state: stateNow,
        failuresInWindow: failureTimestampsMs.length,
        failureThreshold,
        windowMs,
        cooldownMs,
        openedAtMs,
        retryAfterMs: retryAfterMs(),
        trialsInFlight,
        trialSuccesses,
        halfOpenSuccessesToClose,
        counters: { ...counters },
      };
    },

    // Back to closed with a clean record, for an operator override
    // or a test. Lifetime counters are kept, because resetting the
    // breaker should not erase the evidence that it opened.
    reset() {
      failureTimestampsMs = [];
      openedAtMs = null;
      trialSuccesses = 0;
      transition("closed");
    },
  };
}
