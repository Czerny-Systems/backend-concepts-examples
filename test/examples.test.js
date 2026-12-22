import { test } from "node:test";
import assert from "node:assert/strict";
import { createIdempotentExecutor } from "../examples/idempotency/idempotency.js";
import { pageAfter } from "../examples/cursor-pagination/cursor-pagination.js";
import { createLogicalClock } from "../examples/clock-skew/clock-skew.js";
import { createStore } from "../examples/transactional-outbox/outbox.js";
import { createBoundedQueue } from "../examples/backpressure/bounded-queue.js";
import { createPool } from "../examples/connection-pooling/pool.js";

test("idempotent retry runs the operation once", async () => {
  const execute = createIdempotentExecutor();
  let runs = 0;
  const op = async () => ++runs;
  assert.equal(await execute("k", op), 1);
  assert.equal(await execute("k", op), 1);
  assert.equal(runs, 1);
});

test("cursor pages cover every item exactly once", () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ id: i + 1 }));
  const seen = [];
  let cursor = null;
  do {
    const { page, nextCursor } = pageAfter(items, cursor, 3);
    seen.push(...page.map((i) => i.id));
    cursor = nextCursor;
  } while (cursor !== null);
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7]);
});

test("logical clock orders receive after send", () => {
  const a = createLogicalClock();
  const b = createLogicalClock();
  const sent = a.tick();
  assert.ok(b.observe(sent) > sent);
});

test("outbox relays every event exactly once", () => {
  const store = createStore();
  store.placeOrder({ id: 1 });
  store.placeOrder({ id: 2 });
  const published = [];
  store.relay((e) => published.push(e.orderId));
  store.relay((e) => published.push(e.orderId));
  assert.deepEqual(published, [1, 2]);
  assert.equal(store.pending(), 0);
});

test("bounded queue rejects beyond capacity", () => {
  const queue = createBoundedQueue(2);
  assert.equal(queue.offer(1), true);
  assert.equal(queue.offer(2), true);
  assert.equal(queue.offer(3), false);
  queue.take();
  assert.equal(queue.offer(3), true);
});

test("pool lends, waits, and reuses connections", async () => {
  let nextId = 0;
  const pool = createPool(1, () => ({ id: ++nextId }));
  const first = await pool.acquire();
  const waiting = pool.acquire();
  pool.release(first);
  const second = await waiting;
  assert.equal(second.id, first.id);
});
