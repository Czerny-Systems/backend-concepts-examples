// Purpose: clock skew. Wall clocks on different machines disagree, so
// ordering events by timestamp alone can invert cause and effect. A Lamport
// logical clock preserves causal order without trusting wall time, and a
// node id tie breaker turns that partial order into one total order every
// node agrees on.

// ----- Constants -----
// The first counter value a fresh clock hands out. Starting above zero keeps
// "no event yet" (zero) distinct from the first real event.
const FIRST_COUNTER_VALUE = 1;

// ----- Core Logic -----
// Creates a Lamport logical clock for one node. The node id only breaks
// ties between concurrent events that share a counter value; it never
// changes causal order.
export function createLogicalClock(nodeId = "node") {
  // Reject ids that cannot take part in a deterministic tie break.
  if (typeof nodeId !== "string" || nodeId.length === 0) {
    throw new TypeError("nodeId must be a non-empty string");
  }
  // The counter starts at zero, meaning this node has seen no events yet.
  let counter = 0;
  return {
    // Records a local event and returns its logical time. Every local
    // event advances the counter, so later events always sort after it.
    tick() {
      counter = Math.max(counter + 1, FIRST_COUNTER_VALUE);
      return counter;
    },
    // Records receiving a message stamped with the sender's logical time.
    // The local counter jumps past the sender's value, so the receive
    // always orders after the send even if this machine's wall clock is
    // minutes behind. Observing an older value never moves time backwards.
    observe(received) {
      // A logical timestamp is a non-negative whole number; anything else
      // is a bug in the sender and must fail loudly instead of poisoning
      // the ordering for every later event.
      if (!Number.isInteger(received) || received < 0) {
        throw new TypeError("received logical time must be a non-negative integer");
      }
      counter = Math.max(counter, received) + 1;
      return counter;
    },
    // Stamps a new local event with both the counter and this node's id.
    // Two concurrent events on different nodes can share a counter value;
    // the id is what lets every node sort that tie the same way.
    stamp() {
      return { counter: this.tick(), nodeId };
    },
    // Reads the current counter without recording an event, for logging
    // and health checks that must not disturb the ordering.
    now() {
      return counter;
    },
  };
}

// Compares two stamps into a single total order: lower counter first, and
// for concurrent events with equal counters, the lexicographically smaller
// node id first. Every node running this comparison sorts the same pair of
// events the same way, with no coordination and no wall clock involved.
// Returns a negative number when a sorts before b, positive when after,
// and zero only for the identical stamp.
export function compareStamps(a, b) {
  if (a.counter !== b.counter) {
    return a.counter - b.counter;
  }
  if (a.nodeId === b.nodeId) {
    return 0;
  }
  return a.nodeId < b.nodeId ? -1 : 1;
}
