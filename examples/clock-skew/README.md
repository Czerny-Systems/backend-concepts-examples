# Clock Skew

No two machines agree on the exact time. Clocks drift, NTP corrections step
them backwards, and virtual machines pause and resume. If you order events
by wall clock timestamps, a reply can appear to happen before the message
it answers, and last-write-wins can quietly keep the older write.

Logical clocks solve ordering without trusting wall time. Each node keeps a
counter. Every local event increments it. When a message arrives carrying
the sender's counter value, the receiver jumps its own counter past that
value before recording the receive. The receive therefore always orders
after the send, no matter how far apart the two wall clocks are.

## The tie breaker

Two concurrent events on different nodes can land on the same counter
value, because neither caused the other. Lamport clocks alone leave that
pair unordered. Adding the node id as a tie breaker, counter first and id
second, turns the partial order into one total order that every node
computes identically, with no coordination. That is what `stamp()` and
`compareStamps()` in this example do.

## What logical clocks do not tell you

A higher counter does not prove one event caused another; concurrent
events still get ordered, just arbitrarily but consistently. Detecting
true concurrency, and true causality, takes vector clocks, which track one
counter per node. And neither replaces wall time when you genuinely need
to know when something happened in the real world, such as billing periods
or token expiry. Use each clock for the question it can actually answer.

## Run it

```bash
node examples/clock-skew/demo.js
node --test
```

The demo shows a server whose wall clock runs five minutes behind
appearing to receive a message before it was sent, then the same events
ordered correctly by logical time, plus concurrent stamps sorted by the
tie breaker. The tests cover causal chains across three nodes, observing
an older timestamp without going backwards, rejecting invalid timestamps,
and deterministic tie breaking.

More from Czerny Systems: https://www.czernysystems.com
