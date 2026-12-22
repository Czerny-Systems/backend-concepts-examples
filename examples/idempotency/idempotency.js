// Purpose: demonstrate idempotency keys. A client that retries a request
// with the same key gets the original result, and the operation runs once.

// ----- Core Logic -----
export function createIdempotentExecutor() {
  const completedByKey = new Map();
  return async function execute(key, operation) {
    if (completedByKey.has(key)) return completedByKey.get(key);
    const result = await operation();
    completedByKey.set(key, result);
    return result;
  };
}
