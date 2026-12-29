# Circuit Breakers

When a dependency starts failing, the worst thing your service can
do is keep asking it for help at full speed. Every request waits,
holds a worker, and often retries. The struggling service gets more
load exactly when it can handle less. Your service fills with
requests that cannot succeed, and one corner becomes an outage
everywhere.

A circuit breaker is the decision to stop calling for a while. Like
the breaker in a house, it watches for trouble and opens the circuit
before the wiring burns. The breaker counts recent failures to a
dependency. When failures pass a threshold, it opens. New calls fail
immediately, without touching the network, and your code can return
a fallback, serve stale data, or give the user an honest error
fast.

Fast failure sounds like giving up. It is the opposite. A request
that fails immediately frees its worker for work that can succeed.
The dependency gets quiet, which is often what it needs to drain its
queue, restart, or finish recovering. Hammering a sick service is
not persistence. It is how a small incident earns a second one.

## How it works

1. **Closed.** Calls go through, and counted failures are recorded
   with their timestamps. Count failures over a window, not forever,
   because ten failures in a minute means something different from
   ten failures in a week. Failures older than the window expire, so
   a slow trickle never opens the breaker.
2. **Open.** The threshold was reached inside the window. New calls
   are rejected at once with a `CircuitOpenError` that says how
   long until a trial may be allowed, and the operation is never
   invoked. That is where the fallback runs: cached data with a
   clear label, a queued job that runs later, or no safe fallback
   and an honest error that arrives quickly instead of a spinner
   that ends in one. Decide that while you are calm, not during the
   incident.
3. **Half open.** After the cooldown, the breaker does not simply
   close and release the flood. It lets a small number of trial
   requests through. If enough of them succeed, normal traffic
   resumes. If a trial fails, the breaker opens again and the
   waiting starts over. Recovery is tested, not assumed.

The details matter. Decide what counts as a failure: timeouts and
server errors usually do, while a clean not found response usually
does not, because the dependency answered. Give each dependency its
own breaker, so one bad payment provider does not block calls to a
healthy search service. Watch its state in your metrics. An open
breaker deserves an alert, not silence.

Timeouts, retries, and breakers work as a team. The timeout bounds
one attempt. The retry policy decides whether another attempt is
safe. The breaker decides whether attempts should happen at all
right now. Leave one out and the others carry weight they were not
built for. There are timeouts and retry jitter examples in this
repository for the other two parts.

This is the classic pattern Michael Nygard popularized in
*Release It!*, as Martin Fowler describes it: wrap the protected
call, monitor failures, trip at a threshold so further calls return
an error without the protected call being made, then use a half
open trial call to detect recovery. Fowler also notes that not all
errors should trip the circuit, and that state changes should be
logged and monitored. See
https://martinfowler.com/bliki/CircuitBreaker.html

## This example

`circuit-breaker.js` holds one breaker for one dependency.
`createCircuitBreaker` takes the failure threshold, the window
failures count in, the cooldown before a trial, how many trial
calls may run at once while half open, how many trial successes
close it, an `isFailure` predicate that decides what counts against
the dependency, and an `onStateChange` hook for metrics and alerts.
`execute` runs an operation through the breaker, rejects calls
without invoking the operation while open or while the trial slots
are taken, and runs an optional fallback for failures and
rejections alike. `snapshot` reports the state, the failures still
inside the window, the time until a trial may be allowed, and
lifetime counters, with rejected calls counted apart from failures
because a rejected call never reached the dependency.

Two concurrency details are handled in code, not just prose. Extra
calls arriving while the trial slots are taken fail fast instead of
joining the probe, and a slow trial that finishes after another
trial already closed or reopened the breaker cannot move it again.
A call admitted while closed that fails after other calls opened
the breaker still counts in the window, but it does not restart a
cooldown already running.

The demo replays one dependency going sick and recovering. With a
threshold of three counted failures in ten seconds, the third
timeout opens the breaker, the next calls are rejected without the
operation being attempted, and a labelled stale fallback answers
instead. A separate search breaker stays closed and answers while
payments is open. After a thirty second cooldown the first trial
fails and the breaker opens again. After the second cooldown, two
trial successes close it, because one lucky answer was not set as
enough. A not found answer at the end does not count against the
dependency. Those thresholds and durations are simulation inputs
stated in the demo, the printed counters are the simulation's own
output, and an injectable clock keeps the demo and the tests
reproducible. Real code should use `Date.now`, which is the default
here.

## Run it

```bash
node examples/circuit-breakers/demo.js
node --test
```

The tests cover the breaker opening at the threshold and rejecting
calls without invoking the operation, the fallback answering for
rejections and failures, failures expiring out of the window so a
slow trickle never opens it, the cooldown ending in a half open
trial, a failed trial reopening the breaker and restarting the
cooldown, the configured number of trial successes being required
to close, trial concurrency being limited while half open, errors
the predicate excludes not counting, one dependency's breaker not
affecting another's, state changes being reported, and invalid
configuration being rejected.

The rule to remember is short. When a dependency is down, stop
asking, fail fast, and test your way back. Protecting your own
service and giving theirs room to recover is the same decision.

More from Czerny Systems: https://www.czernysystems.com
