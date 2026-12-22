# Idempotency

Networks fail after the server did the work but before the client heard back.
The client retries, and without protection the customer is charged twice.

An idempotency key fixes this: the client sends a unique key per operation,
the server stores the result under that key, and a retry returns the stored
result instead of running the operation again.

Run: `node examples/idempotency/demo.js`

More from Czerny Systems: https://www.czernysystems.com
