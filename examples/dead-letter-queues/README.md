# Dead Letter Queues

Every queue eventually meets a message it cannot process. Maybe the
payload is malformed. Maybe it references a record that was deleted.
Maybe your code has a bug that only this one message triggers. Whatever
the cause, the consumer fails, the visibility timeout expires, and the
message comes back. It fails again. It comes back again. One bad
message, retried forever, can clog a queue and starve every healthy
message behind it.

That is a poison message, and the answer is a dead letter queue. A dead
letter queue, or DLQ, is a separate queue where messages go after they
have failed too many times. Not deleted. Not lost. Set aside, intact,
where a human can inspect them.

## How it works

1. **Set a max receive count.** The redrive policy says how many failed
   attempts a message gets, say five. Each failure makes the message
   visible again and the count climbs. When the count hits the limit,
   the broker moves the message to the DLQ instead of delivering it
   again. The main queue keeps flowing, and the failure is preserved
   instead of repeated.
2. **Store the evidence.** Keep the original payload exactly as it
   arrived, plus the error, the attempt count, and the timestamps. When
   someone opens the DLQ at 2 a.m., they should see what the message
   said and why it kept failing, not just that something, somewhere,
   went wrong.
3. **Alert on it.** A DLQ nobody watches is just a trash can with better
   branding. Alert on depth and on the age of the oldest message. One
   message sitting there is already a signal, because it means real
   work did not happen. A payment did not process. An email did not
   send. Someone is waiting on that.
4. **Replay after the fix.** Most brokers let you redrive messages from
   the DLQ back to the source queue. Do it in small batches, watch the
   error rate, and make sure your handlers are idempotent first. A
   replayed message may repeat work that partially succeeded, so
   receiving it twice has to be harmless.

A few habits separate a useful DLQ from a dumping ground. Give each
consumer its own DLQ, so failures point at the code that owns them. Set
a retention period long enough to investigate, and review what lands
there on a schedule, not just during incidents. And never route
messages to the DLQ to make an error go away. If everything ends up
there, you have not handled failures. You have hidden them.

## This example

`dead-letter-queue.js` is a small in-memory queue with a dead letter
queue beside it, a configurable max receive count, failure evidence on
every dead letter, depth and oldest-age stats for alerting, and
batched replay. A failed message requeues at the back of the line, so
healthy messages keep flowing past a poison one while its attempt
count climbs.

The demo sends five email jobs through a buggy consumer with a max
receive count of three. One job is malformed and can never succeed.
One fails twice on a simulated flaky downstream, then succeeds inside
its budget. The healthy jobs all complete, the poison message lands in
the DLQ with its payload, attempt count, and last error intact, and
after a simulated fix it is replayed through an idempotent handler
that deduplicates on message id. Those numbers are the simulation's
own output, with its inputs stated in the demo, not production
measurements. An injectable clock keeps the demo and the tests
reproducible; real code should use `Date.now`, which is the default
here.

## Run it

```bash
node examples/dead-letter-queues/demo.js
node --test
```

The tests cover a poison message dead-lettering after exactly the max
receive count with its evidence intact, healthy messages behind it
still processing, a transient failure recovering inside its budget,
DLQ depth and oldest-age stats, replay succeeding after a fix, replay
returning to the DLQ when the bug is still there, batched replay
respecting its limit, inspection copies that cannot mutate the stored
evidence, and invalid configuration being rejected.

Failed messages are evidence. Give them a place to wait, a limit on
retries, and an alarm when they arrive, and a poison message becomes a
bug report instead of an outage.

More from Czerny Systems: https://www.czernysystems.com
