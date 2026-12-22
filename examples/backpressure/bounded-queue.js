// Purpose: backpressure. A bounded queue refuses work when full, forcing
// producers to slow down instead of burying the consumer and crashing.

// ----- Core Logic -----
export function createBoundedQueue(capacity) {
  const items = [];
  return {
    offer(item) {
      if (items.length >= capacity) return false;
      items.push(item);
      return true;
    },
    take: () => items.shift(),
    size: () => items.length,
  };
}
