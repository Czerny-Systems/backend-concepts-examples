// Purpose: connection pooling. Opening a database connection is expensive,
// so a pool keeps a fixed set ready and lends them out under load.

// ----- Core Logic -----
export function createPool(size, factory) {
  const idle = Array.from({ length: size }, factory);
  const waiters = [];
  return {
    acquire() {
      if (idle.length) return Promise.resolve(idle.pop());
      return new Promise((resolve) => waiters.push(resolve));
    },
    release(connection) {
      const waiter = waiters.shift();
      if (waiter) waiter(connection);
      else idle.push(connection);
    },
    idleCount: () => idle.length,
  };
}
