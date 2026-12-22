// Purpose: clock skew. Wall clocks on different machines disagree, so
// ordering events by timestamp alone can invert cause and effect. A Lamport
// logical clock preserves causal order without trusting wall time.

// ----- Core Logic -----
export function createLogicalClock() {
  let counter = 0;
  return {
    tick() { return ++counter; },
    observe(received) { counter = Math.max(counter, received) + 1; return counter; },
  };
}
