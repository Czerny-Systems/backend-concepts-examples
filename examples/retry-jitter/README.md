# Retry Jitter

Every client in your system can be well behaved on its own and still take
the whole thing down together. All it takes is one small outage, one
shared timeout, and ten thousand clients politely deciding to try again
at exactly the same moment.

That is the retry storm, and it is rarely caused by bad code. It is
caused by good code with identical timing. A dependency slows down for
thirty seconds. Requests time out together. Every client waits the same
one second, retries together, times out together, and retries together
again. The service that was starting to recover gets hit by a wave that
arrives all at once, every time, right on schedule.

Exponential backoff helps, but on its own it is not enough. Waiting one
second, then two, then four, then eight sounds patient. If every client
follows the same schedule, they are still marching in step, just more
slowly. The waves get further apart. They do not get any smaller.

## The strategies

Jitter is the missing piece, and it is almost embarrassingly simple. Add
randomness to the wait, so each client picks its own moment inside the
backoff window. There are three standard ways to do it, named in the AWS
Architecture Blog write-up on backoff and jitter:

1. **Full jitter** picks a random wait between zero and the current
   backoff cap. The widest spread, and the right default for most
   systems.
2. **Equal jitter** keeps half the wait fixed and randomises the rest.
   Clients still spread out, but nobody retries almost instantly.
3. **Decorrelated jitter** bases the next wait on the previous one,
   random between the base and three times the last sleep. Because each
   client's history differs, their schedules drift apart instead of
   reconverging on the same cap.

The details matter less than the principle. Any real randomness beats a
perfectly synchronised retry.

## The limits matter too

Jitter spreads the load out. It does not remove it. So the policy in this
example also caps the number of attempts and the total time a client will
spend retrying, and it honours the Retry-After header when a server sends
one, since the server knows better than the client when it will be ready.
The server's floor still does not override the client's own budget. And
only retry work that is safe to repeat. A payment or an order needs an
idempotency key before it needs a retry policy, or the retry that saves
you from a timeout creates a duplicate charge instead.

## This example

`retry-jitter.js` implements the backoff cap, all three jitter
strategies, a retry policy with attempt and total time budgets plus
Retry-After support, and a storm simulation. The simulation runs a
thousand clients through four retries against a dependency that stays
down and counts arrivals in 100 millisecond buckets. Without jitter,
every wave lands in a single bucket, a thousand retries at once. With
full jitter, the same four thousand retries spread across well over a
hundred buckets and the peak drops to a small fraction of that. A seeded random
source keeps the demo and the tests reproducible; real clients should
use `Math.random`, which is the default everywhere here.

## Run it

```bash
node examples/retry-jitter/demo.js
node --test
```

The demo prints the storm comparison, then walks one client through a
policy until its time budget says stop. The tests cover the cap doubling
and clamping, each strategy staying inside its bounds, the attempt and
time budgets, Retry-After being honoured without overriding the budget,
invalid configuration being rejected, and the jittered storm peaking far
below the synchronised one.

Backoff decides how long to wait. Jitter decides when, inside that wait,
you actually go.

More from Czerny Systems: https://www.czernysystems.com
