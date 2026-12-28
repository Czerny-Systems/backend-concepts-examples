# Timeouts and Time Budgets

Every network call needs a deadline. Without one, a slow dependency
does not just slow down one request. It holds a worker, a connection,
and a slot in your pool while it decides whether to answer. Enough of
those, and your own service stops answering too, even though your
code is fine.

The trap is setting each timeout in isolation. Your API allows five
seconds. It calls a service that allows five seconds. That service
calls a database and a payment provider, each allowed five seconds.
On paper every layer looks reasonable. In practice the request can
run far past the point where the caller has already given up, and the
work continues for nobody.

## How it works

A time budget fixes that. The request starts with one total
allowance, and every hop receives what is left, not a fresh
allowance.

1. **One budget per request.** The allowance is set at the edge and
   only shrinks as the request moves. If the first call uses part of
   it, the next one gets at most what remains, and it should keep a
   margin for its own work and the trip back. That margin is the
   reserve.
2. **Pass what is left downstream.** Send the remaining time with the
   call, or send an absolute deadline instead: finish by this moment,
   or do not bother. The gRPC documentation describes deadlines the
   same way, as a point in time by which a call should complete, and
   notes that a client can set one so a call does not run
   indefinitely. See https://grpc.io/docs/guides/deadlines/
3. **Fail fast when little is left.** A service that receives a
   request with almost no time left can refuse it instead of starting
   expensive work that cannot finish. Failing fast is not rude. It
   frees the slot for a request that still has a chance.
4. **Retries spend from the same account.** A retry that starts after
   the deadline is just extra load on a struggling service, and the
   caller will never see the result. Count each attempt and each
   pause between attempts against the same allowance, and stop when
   the budget is spent. The deadline is the boss. The retry policy
   works for it.

Set the numbers from evidence, not hope. Look at how long the
dependency actually takes on a bad day, not a good one, and put the
timeout near that slow tail with a little room. A timeout far beyond
the tail is not patience. It is a decision to let one sick dependency
collect your workers. Too tight is its own failure, because normal
variance starts tripping it, so revisit the number as traffic
changes.

There is a limit worth naming. A timeout tells you that you stopped
waiting. It does not tell you whether the other side finished the
work. A charge, a write, or a message may still land after you walk
away. Cancellation helps when the work cooperates and checks for it,
which is why this example hands every operation an `AbortSignal`.
For work that cannot be called back, timeouts pair with idempotency
keys, so a safe retry does not do the work twice. There is an
idempotency example in this repository for exactly that half of the
problem.

## This example

`time-budget.js` holds three pieces. `createTimeBudget` is one
request's allowance: it reports elapsed and remaining time, allocates
a timeout for a single hop as the smallest of the hop's own cap, what
is left, and what is left after the reserve, and hands downstream
hops a child budget that can never outlive the parent. It accepts an
absolute `deadlineMs` as well as a duration, because that is the form
many systems pass along. `callWithTimeout` runs one operation under
an allocation, refuses to start it at all when the budget cannot fund
it, and fires an `AbortSignal` when the timeout expires.
`retryWithinBudget` retries with every attempt and every pause
charged to the same budget, discards a result that arrives after its
allocation, and stops instead of starting an attempt the caller will
never see.

The demo replays one request three ways, then shows the retries. With
five second timeouts set in isolation, three hops taking 1,800,
1,600, and 1,400 ms finish at 4,800 ms while the caller gave up at
2,000 ms. Under one shared 2,000 ms budget with a 200 ms reserve, the
healthy hops finish at 1,600 ms. When the second hop turns sick and
takes 900 ms, the third hop is refused before it starts, with 400 ms
left and 200 ms of it held as reserve. The retry scene fails every
attempt at 500 ms with 100 ms pauses, and stops after three attempts
with 300 ms left rather than retrying past the deadline. Those
durations are simulation inputs stated in the demo, and the totals
are the simulation's own output, not production measurements. An
injectable clock keeps the demo and the tests reproducible; real code
should use `Date.now`, which is the default here.

## Run it

```bash
node examples/timeouts-time-budgets/demo.js
node --test
```

The tests cover remaining time shrinking and never going negative, an
absolute deadline being honoured, allocation being capped by the
hop's limit, the remaining budget, and the reserve, a child budget
never outliving its parent, a call being refused before it starts
when the budget is nearly spent, a slow call timing out and receiving
the abort signal while its late completion changes nothing, retries
succeeding inside the budget with pauses charged, retries stopping
when the next attempt cannot fit, a late success being discarded, and
invalid configuration being rejected.

The rule to remember is short. One request, one budget, and every hop
spends from the same account. Give every call a deadline, pass what
is left downstream, and let late work stop instead of piling up.

More from Czerny Systems: https://www.czernysystems.com
