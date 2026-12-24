import { test } from "node:test";
import assert from "node:assert/strict";
import { createIdempotentExecutor } from "../examples/idempotency/idempotency.js";
import { pageAfter } from "../examples/cursor-pagination/cursor-pagination.js";
import { createLogicalClock, compareStamps } from "../examples/clock-skew/clock-skew.js";
import { createStore } from "../examples/transactional-outbox/outbox.js";
import { createBoundedQueue } from "../examples/backpressure/bounded-queue.js";
import { createPool } from "../examples/connection-pooling/pool.js";
import { createMigration } from "../examples/expand-contract-migrations/expand-contract.js";
import {
  backoffCap,
  fullJitter,
  equalJitter,
  decorrelatedJitter,
  createRetryPolicy,
  createSeededRandom,
  simulateRetryStorm,
} from "../examples/retry-jitter/retry-jitter.js";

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

test("causal chain stays ordered across three nodes", () => {
  const a = createLogicalClock("a");
  const b = createLogicalClock("b");
  const c = createLogicalClock("c");
  const sentByA = a.tick();
  const receivedByB = b.observe(sentByA);
  const forwardedByB = b.tick();
  const receivedByC = c.observe(forwardedByB);
  assert.ok(sentByA < receivedByB);
  assert.ok(receivedByB < forwardedByB);
  assert.ok(forwardedByB < receivedByC);
});

test("observing an older timestamp never moves time backwards", () => {
  const clock = createLogicalClock("a");
  clock.tick();
  clock.tick();
  const before = clock.now();
  const after = clock.observe(1);
  assert.ok(after > before);
});

test("logical clock rejects invalid timestamps and node ids", () => {
  const clock = createLogicalClock("a");
  assert.throws(() => clock.observe(-1), TypeError);
  assert.throws(() => clock.observe(1.5), TypeError);
  assert.throws(() => clock.observe("3"), TypeError);
  assert.throws(() => createLogicalClock(""), TypeError);
});

test("concurrent stamps tie-break deterministically by node id", () => {
  const a = createLogicalClock("server-a");
  const b = createLogicalClock("server-b");
  const stampA = a.stamp();
  const stampB = b.stamp();
  assert.equal(stampA.counter, stampB.counter);
  assert.ok(compareStamps(stampA, stampB) < 0);
  assert.ok(compareStamps(stampB, stampA) > 0);
  assert.equal(compareStamps(stampA, stampA), 0);
  const sorted = [stampB, stampA].sort(compareStamps);
  assert.deepEqual(sorted, [stampA, stampB]);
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

test("expand and contract renames a column without breaking old readers", () => {
  const m = createMigration({
    oldColumn: "name",
    newColumn: "full_name",
    rows: [{ id: 1, name: "Ada" }, { id: 2, name: "Grace" }],
  });
  assert.equal(m.read(1), "Ada");
  m.expand();
  assert.deepEqual(m.rows()[0], { id: 1, name: "Ada", full_name: null });
  assert.equal(m.read(1), "Ada");
  m.write(2, "Grace Hopper");
  m.insert(3, "Edsger");
  assert.deepEqual(m.rows()[1], { id: 2, name: "Grace Hopper", full_name: "Grace Hopper" });
  assert.equal(m.backfillBatch(10), 1);
  assert.equal(m.phase(), "backfilled");
  assert.deepEqual(m.verify(), []);
  m.switchReads();
  assert.equal(m.read(2), "Grace Hopper");
  m.contract();
  assert.deepEqual(m.rows()[0], { id: 1, full_name: "Ada" });
  m.write(1, "Ada Lovelace");
  assert.equal(m.read(1), "Ada Lovelace");
});

test("migration refuses to skip steps", () => {
  const m = createMigration({ oldColumn: "a", newColumn: "b", rows: [{ id: 1, a: "x" }] });
  assert.throws(() => m.contract(), /cannot contract/);
  assert.throws(() => m.switchReads(), /cannot switch reads/);
  assert.throws(() => m.verify(), /cannot verify/);
  m.expand();
  assert.throws(() => m.expand(), /cannot expand/);
  assert.throws(() => m.contract(), /cannot contract/);
});

test("batched backfill makes progress and is safe to re-run", () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, name: `n${i + 1}` }));
  const m = createMigration({ oldColumn: "name", newColumn: "full_name", rows });
  m.expand();
  assert.equal(m.backfillBatch(2), 2);
  assert.equal(m.phase(), "expanded");
  assert.equal(m.backfillBatch(2), 2);
  assert.equal(m.backfillBatch(2), 1);
  assert.equal(m.phase(), "backfilled");
  assert.equal(m.backfillBatch(2), 0);
  assert.throws(() => m.backfillBatch(0), TypeError);
});

test("reads can flip back after switching because dual writes continued", () => {
  const m = createMigration({ oldColumn: "name", newColumn: "full_name", rows: [{ id: 1, name: "Ada" }] });
  m.expand();
  m.backfillBatch(1);
  m.verify();
  m.switchReads();
  m.write(1, "Ada Lovelace");
  m.switchReadsBack();
  assert.equal(m.read(1), "Ada Lovelace");
  m.switchReads();
  assert.equal(m.read(1), "Ada Lovelace");
});

test("migration rejects invalid column names", () => {
  assert.throws(() => createMigration({ oldColumn: "", newColumn: "b" }), TypeError);
  assert.throws(() => createMigration({ oldColumn: "a", newColumn: "a" }), TypeError);
});

test("backoff cap doubles each attempt and clamps at the maximum", () => {
  const config = { baseMs: 100, maxMs: 1_000 };
  assert.equal(backoffCap(0, config), 100);
  assert.equal(backoffCap(1, config), 200);
  assert.equal(backoffCap(2, config), 400);
  assert.equal(backoffCap(10, config), 1_000);
  assert.throws(() => backoffCap(-1, config), TypeError);
});

test("each jitter strategy stays inside its bounds", () => {
  const random = createSeededRandom(99);
  for (let i = 0; i < 1_000; i += 1) {
    const full = fullJitter(800, random);
    assert.ok(full >= 0 && full <= 800);
    const equal = equalJitter(800, random);
    assert.ok(equal >= 400 && equal <= 800);
    const decorrelated = decorrelatedJitter(300, { baseMs: 100, maxMs: 5_000 }, random);
    assert.ok(decorrelated >= 100 && decorrelated <= 900);
  }
  // The maximum still wins when the previous sleep was already large.
  assert.ok(decorrelatedJitter(10_000, { baseMs: 100, maxMs: 5_000 }, () => 1) <= 5_000);
});

test("seeded random is reproducible", () => {
  const a = createSeededRandom(42);
  const b = createSeededRandom(42);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
});

test("policy stops at the attempt limit and the total time budget", () => {
  const policy = createRetryPolicy({
    baseMs: 100,
    maxMs: 1_000,
    maxAttempts: 3,
    maxTotalMs: 450,
    random: () => 1,
  });
  assert.equal(policy.delayFor(0), 100);
  assert.equal(policy.delayFor(1, { elapsedMs: 100 }), 200);
  // 300 ms already spent, so a 400 ms wait breaks the 450 ms budget.
  assert.equal(policy.delayFor(2, { elapsedMs: 300 }), null);
  // The attempt limit stops retries even with budget to spare.
  assert.equal(policy.delayFor(3, { elapsedMs: 0 }), null);
});

test("Retry-After is a floor, but never overrides the budget", () => {
  const policy = createRetryPolicy({
    baseMs: 100,
    maxMs: 1_000,
    maxAttempts: 5,
    maxTotalMs: 1_000,
    random: () => 0,
  });
  assert.equal(policy.delayFor(0, { retryAfterMs: 900 }), 900);
  assert.equal(policy.delayFor(0, { elapsedMs: 200, retryAfterMs: 900 }), null);
  assert.throws(() => policy.delayFor(0, { retryAfterMs: -5 }), TypeError);
});

test("policy rejects invalid configuration", () => {
  assert.throws(() => createRetryPolicy({ baseMs: 0 }), TypeError);
  assert.throws(() => createRetryPolicy({ baseMs: 500, maxMs: 100 }), TypeError);
  assert.throws(() => createRetryPolicy({ strategy: "none" }), TypeError);
  assert.throws(() => createRetryPolicy({ maxAttempts: -1 }), TypeError);
});

test("jitter spreads the storm instead of marching in step", () => {
  const plain = simulateRetryStorm({ jitter: false, random: createSeededRandom(42) });
  const jittered = simulateRetryStorm({ jitter: true, random: createSeededRandom(42) });
  assert.equal(plain.totalRetries, jittered.totalRetries);
  // Without jitter every client lands in the same bucket each wave.
  assert.equal(plain.peakBucket, 1_000);
  assert.equal(plain.bucketsUsed, 4);
  // With jitter the peak a recovering service feels collapses.
  assert.ok(jittered.peakBucket < plain.peakBucket / 4);
  assert.ok(jittered.bucketsUsed > plain.bucketsUsed * 10);
});
