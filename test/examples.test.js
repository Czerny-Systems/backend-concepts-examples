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

import { createCache, createSeededRandom as createCacheSeededRandom } from "../examples/cache-stampede/cache-stampede.js";

test("a thousand concurrent misses coalesce into one load", async () => {
  const cache = createCache({ ttlMs: 60_000, staleMs: 0 });
  let loads = 0;
  const loader = async () => {
    loads += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return "payload";
  };
  const results = await Promise.all(
    Array.from({ length: 1_000 }, () => cache.get("homepage", loader)),
  );
  assert.ok(results.every((value) => value === "payload"));
  assert.equal(loads, 1);
  assert.equal(cache.stats().coalesced, 999);
  assert.equal(cache.stats().loads, 1);
});

test("without coalescing every miss rebuilds, which is the stampede", async () => {
  const cache = createCache({ ttlMs: 60_000, staleMs: 0, coalesce: false });
  let loads = 0;
  const loader = async () => {
    loads += 1;
    return "payload";
  };
  await Promise.all(Array.from({ length: 100 }, () => cache.get("k", loader)));
  assert.equal(loads, 100);
});

test("fresh hits never call the loader", async () => {
  let clockMs = 0;
  const cache = createCache({ ttlMs: 1_000, jitterRatio: 0, now: () => clockMs });
  cache.set("k", "v");
  clockMs = 999;
  let loads = 0;
  const value = await cache.get("k", async () => {
    loads += 1;
    return "other";
  });
  assert.equal(value, "v");
  assert.equal(loads, 0);
  assert.equal(cache.stats().fresh, 1);
});

test("stale values serve immediately while exactly one refresh runs", async () => {
  let clockMs = 0;
  const cache = createCache({ ttlMs: 1_000, staleMs: 5_000, jitterRatio: 0, now: () => clockMs });
  cache.set("k", "old");
  clockMs = 2_000;
  let loads = 0;
  let releaseRefresh;
  const loader = () => {
    loads += 1;
    return new Promise((resolve) => {
      releaseRefresh = () => resolve("new");
    });
  };
  // Many stale reads, one background refresh, nobody waits for it.
  const served = await Promise.all(Array.from({ length: 50 }, () => cache.get("k", loader)));
  assert.ok(served.every((value) => value === "old"));
  assert.equal(loads, 1);
  assert.equal(cache.stats().stale, 50);
  releaseRefresh();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(await cache.get("k", loader), "new");
  assert.equal(loads, 1);
});

test("past the stale window a read waits for the rebuild", async () => {
  let clockMs = 0;
  const cache = createCache({ ttlMs: 1_000, staleMs: 5_000, jitterRatio: 0, now: () => clockMs });
  cache.set("k", "old");
  clockMs = 6_001;
  const value = await cache.get("k", async () => "new");
  assert.equal(value, "new");
  assert.equal(cache.stats().rebuilt, 1);
});

test("a failed rebuild rejects every waiter and caches nothing", async () => {
  const cache = createCache({ ttlMs: 60_000, staleMs: 0 });
  let loads = 0;
  const failing = async () => {
    loads += 1;
    throw new Error("database is down");
  };
  const waiters = Array.from({ length: 10 }, () => cache.get("k", failing));
  const outcomes = await Promise.allSettled(waiters);
  assert.ok(outcomes.every((outcome) => outcome.status === "rejected"));
  assert.equal(loads, 1);
  // The failure was not cached, so the next read tries again.
  assert.equal(await cache.get("k", async () => "recovered"), "recovered");
});

test("TTL jitter spreads expiry times inside its bounds", () => {
  const cache = createCache({
    ttlMs: 3_600_000,
    jitterRatio: 0.1,
    now: () => 0,
    random: createCacheSeededRandom(42),
  });
  const expiries = new Set();
  for (let i = 0; i < 1_000; i += 1) {
    cache.set(`key-${i}`, i);
    const freshUntil = cache.freshUntil(`key-${i}`);
    assert.ok(freshUntil >= 3_600_000 && freshUntil <= 3_960_000);
    expiries.add(freshUntil);
  }
  // Warmed together, but they do not expire together.
  assert.ok(expiries.size > 900);
  assert.equal(cache.freshUntil("missing"), null);
});

test("cache rejects invalid configuration", () => {
  assert.throws(() => createCache({ ttlMs: 0 }), TypeError);
  assert.throws(() => createCache({ staleMs: -1 }), TypeError);
  assert.throws(() => createCache({ jitterRatio: 2 }), TypeError);
});

import { createQueue } from "../examples/dead-letter-queues/dead-letter-queue.js";

test("a poison message dead-letters after exactly the max receive count, evidence intact", async () => {
  let clockMs = 0;
  const queue = createQueue({ maxReceiveCount: 3, now: () => clockMs });
  const id = queue.enqueue({ subject: "Missing recipient" });
  let attempts = 0;
  await queue.process(async () => {
    attempts += 1;
    clockMs += 1_000;
    throw new Error("payload.to is required");
  });
  assert.equal(attempts, 3);
  const [dead] = queue.dlqEntries();
  assert.equal(dead.id, id);
  assert.deepEqual(dead.payload, { subject: "Missing recipient" });
  assert.equal(dead.attempts, 3);
  assert.equal(dead.lastError, "payload.to is required");
  assert.equal(dead.firstFailedAtMs, 1_000);
  assert.equal(dead.deadLetteredAtMs, 3_000);
  assert.equal(queue.stats().queueDepth, 0);
  assert.equal(queue.stats().dlqDepth, 1);
});

test("healthy messages behind a poison message still process", async () => {
  const queue = createQueue({ maxReceiveCount: 2 });
  queue.enqueue({ poison: true });
  queue.enqueue({ to: "ada@example.com" });
  queue.enqueue({ to: "grace@example.com" });
  const sent = [];
  await queue.process(async (payload) => {
    if (payload.poison) throw new Error("cannot process");
    sent.push(payload.to);
  });
  assert.deepEqual(sent, ["ada@example.com", "grace@example.com"]);
  assert.equal(queue.stats().processed, 2);
  assert.equal(queue.stats().deadLettered, 1);
});

test("a transient failure recovers inside its attempt budget", async () => {
  const queue = createQueue({ maxReceiveCount: 5 });
  queue.enqueue({ to: "ada@example.com" });
  let failuresLeft = 2;
  await queue.process(async () => {
    if (failuresLeft > 0) {
      failuresLeft -= 1;
      throw new Error("downstream timeout");
    }
  });
  assert.equal(queue.stats().processed, 1);
  assert.equal(queue.stats().failedAttempts, 2);
  assert.equal(queue.stats().dlqDepth, 0);
});

test("DLQ stats report depth and the age of the oldest dead letter", async () => {
  let clockMs = 10_000;
  const queue = createQueue({ maxReceiveCount: 1, now: () => clockMs });
  queue.enqueue({ n: 1 });
  queue.enqueue({ n: 2 });
  await queue.process(async () => {
    throw new Error("broken");
  });
  clockMs += 60_000;
  const stats = queue.stats();
  assert.equal(stats.dlqDepth, 2);
  assert.equal(stats.oldestDlqAgeMs, 60_000);
  assert.equal(createQueue().stats().oldestDlqAgeMs, null);
});

test("replay succeeds after the bug is fixed", async () => {
  const queue = createQueue({ maxReceiveCount: 2 });
  queue.enqueue({ subject: "Missing recipient" });
  await queue.process(async (payload) => {
    if (!payload.to) throw new Error("payload.to is required");
  });
  assert.equal(queue.stats().dlqDepth, 1);
  const sent = [];
  const result = await queue.replay(async (payload) => {
    sent.push(payload.to ?? "fallback@example.com");
  });
  assert.deepEqual(result, { succeeded: 1, returned: 0, remaining: 0 });
  assert.deepEqual(sent, ["fallback@example.com"]);
  assert.equal(queue.stats().replayed, 1);
});

test("replay returns to the DLQ when the bug is still there", async () => {
  const queue = createQueue({ maxReceiveCount: 2 });
  queue.enqueue({ poison: true });
  const handler = async () => {
    throw new Error("still broken");
  };
  await queue.process(handler);
  const result = await queue.replay(handler);
  assert.deepEqual(result, { succeeded: 0, returned: 1, remaining: 1 });
  const [dead] = queue.dlqEntries();
  assert.equal(dead.attempts, 2);
  assert.equal(dead.lastError, "still broken");
});

test("batched replay respects its limit", async () => {
  const queue = createQueue({ maxReceiveCount: 1 });
  for (let i = 0; i < 5; i += 1) queue.enqueue({ n: i });
  await queue.process(async () => {
    throw new Error("broken");
  });
  const result = await queue.replay(async () => {}, { limit: 2 });
  assert.deepEqual(result, { succeeded: 2, returned: 0, remaining: 3 });
});

test("DLQ inspection copies cannot mutate the stored evidence", async () => {
  const queue = createQueue({ maxReceiveCount: 1 });
  queue.enqueue({ to: "ada@example.com", tags: ["welcome"] });
  await queue.process(async () => {
    throw new Error("broken");
  });
  const [copy] = queue.dlqEntries();
  copy.payload.to = "attacker@example.com";
  copy.payload.tags.push("tampered");
  const [fresh] = queue.dlqEntries();
  assert.equal(fresh.payload.to, "ada@example.com");
  assert.deepEqual(fresh.payload.tags, ["welcome"]);
});

test("queue rejects invalid configuration", async () => {
  assert.throws(() => createQueue({ maxReceiveCount: 0 }), TypeError);
  assert.throws(() => createQueue({ maxReceiveCount: 2.5 }), TypeError);
  const queue = createQueue();
  await assert.rejects(() => queue.replay(async () => {}, { limit: 0 }), TypeError);
});

import {
  createLockService,
  createFencedResource,
} from "../examples/fencing-tokens/fencing-tokens.js";

test("every lock grant carries a strictly increasing token", () => {
  let clockMs = 0;
  const lock = createLockService({ leaseMs: 1_000, now: () => clockMs });
  const first = lock.acquire("worker-a");
  assert.equal(first.token, 1);
  assert.equal(lock.release(first), true);
  // Even after a clean release the next token is higher, because the
  // old owner may still be holding token 1 somewhere.
  const second = lock.acquire("worker-b");
  assert.equal(second.token, 2);
  clockMs += 1_001;
  const third = lock.acquire("worker-c");
  assert.equal(third.token, 3);
  assert.equal(lock.stats().grants, 3);
  assert.equal(lock.stats().lastIssuedToken, 3);
});

test("acquisition is denied while a lease is valid, granted after expiry", () => {
  let clockMs = 0;
  const lock = createLockService({ leaseMs: 30_000, now: () => clockMs });
  assert.notEqual(lock.acquire("worker-a"), null);
  clockMs = 29_999;
  assert.equal(lock.acquire("worker-b"), null);
  clockMs = 30_000;
  const takeover = lock.acquire("worker-b");
  assert.equal(takeover.owner, "worker-b");
  assert.equal(lock.stats().denied, 1);
});

test("fenced resource rejects a stale owner's write", () => {
  let clockMs = 0;
  const lock = createLockService({
    leaseMs: 30_000,
    initialToken: 40,
    now: () => clockMs,
  });
  const resource = createFencedResource();
  const leaseA = lock.acquire("worker-a");
  assert.equal(leaseA.token, 41);
  clockMs = 31_000; // A paused past its lease
  const leaseB = lock.acquire("worker-b");
  assert.equal(leaseB.token, 42);
  assert.equal(
    resource.write({ owner: "worker-b", token: leaseB.token, value: "fresh" })
      .accepted,
    true,
  );
  const stale = resource.write({
    owner: "worker-a",
    token: leaseA.token,
    value: "stale",
  });
  assert.equal(stale.accepted, false);
  assert.equal(stale.highestTokenSeen, 42);
  assert.deepEqual(resource.read(), {
    value: "fresh",
    lastWriter: "worker-b",
    highestTokenSeen: 42,
  });
  assert.equal(resource.stats().rejectedWrites, 1);
});

test("the current owner may write repeatedly with its own token", () => {
  const resource = createFencedResource();
  assert.equal(resource.write({ owner: "a", token: 7, value: 1 }).accepted, true);
  assert.equal(resource.write({ owner: "a", token: 7, value: 2 }).accepted, true);
  assert.equal(resource.read().value, 2);
  assert.equal(resource.stats().acceptedWrites, 2);
});

test("without fencing the same stale write lands on top", () => {
  const resource = createFencedResource({ fencing: false });
  resource.write({ owner: "worker-b", token: 42, value: "fresh" });
  const stale = resource.write({ owner: "worker-a", token: 41, value: "stale" });
  assert.equal(stale.accepted, true);
  assert.equal(resource.read().value, "stale");
  assert.equal(resource.read().lastWriter, "worker-a");
});

test("a stale owner cannot release or renew the new owner's lease", () => {
  let clockMs = 0;
  const lock = createLockService({ leaseMs: 1_000, now: () => clockMs });
  const leaseA = lock.acquire("worker-a");
  clockMs = 1_500;
  const leaseB = lock.acquire("worker-b");
  assert.equal(lock.release(leaseA), false);
  assert.equal(lock.renew(leaseA), null);
  assert.equal(lock.stats().currentOwner, "worker-b");
  assert.equal(lock.release(leaseB), true);
  assert.equal(lock.stats().held, false);
});

test("renewal extends a valid lease but not an expired one", () => {
  let clockMs = 0;
  const lock = createLockService({ leaseMs: 1_000, now: () => clockMs });
  const lease = lock.acquire("worker-a");
  clockMs = 900;
  const renewed = lock.renew(lease);
  assert.equal(renewed.expiresAtMs, 1_900);
  assert.equal(renewed.token, lease.token);
  clockMs = 1_500;
  assert.equal(lock.acquire("worker-b"), null);
  clockMs = 2_000; // expired, and nobody has taken over yet
  assert.equal(lock.renew(renewed), null);
  const reacquired = lock.acquire("worker-a");
  assert.equal(reacquired.token, lease.token + 1);
});

test("a restarted lock service resumes above its old tokens", () => {
  const before = createLockService({ initialToken: 40 });
  assert.equal(before.acquire("worker-a").token, 41);
  // The service restarts and is told the last token it issued, so no
  // token is ever repeated for a resource that remembers 41.
  const after = createLockService({
    initialToken: before.stats().lastIssuedToken,
  });
  assert.equal(after.acquire("worker-b").token, 42);
});

test("fencing example rejects invalid configuration and writes", () => {
  assert.throws(() => createLockService({ leaseMs: 0 }), TypeError);
  assert.throws(() => createLockService({ initialToken: -1 }), TypeError);
  assert.throws(() => createLockService({ initialToken: 1.5 }), TypeError);
  assert.throws(() => createFencedResource({ fencing: "yes" }), TypeError);
  const lock = createLockService();
  assert.throws(() => lock.acquire(""), TypeError);
  const resource = createFencedResource();
  assert.throws(
    () => resource.write({ owner: "a", token: 0, value: 1 }),
    TypeError,
  );
  assert.throws(
    () => resource.write({ owner: "", token: 1, value: 1 }),
    TypeError,
  );
});

import {
  createTimeBudget,
  callWithTimeout,
  retryWithinBudget,
  TimeoutError,
  BudgetExhaustedError,
} from "../examples/timeouts-time-budgets/time-budget.js";

test("remaining time only shrinks and never goes negative", () => {
  let clockMs = 0;
  const budget = createTimeBudget({ totalMs: 2_000, now: () => clockMs });
  assert.equal(budget.remainingMs(), 2_000);
  assert.equal(budget.deadlineMs(), 2_000);
  clockMs = 700;
  assert.equal(budget.elapsedMs(), 700);
  assert.equal(budget.remainingMs(), 1_300);
  assert.equal(budget.expired(), false);
  clockMs = 5_000; // long past the deadline
  assert.equal(budget.remainingMs(), 0);
  assert.equal(budget.expired(), true);
  assert.equal(budget.hasAtLeast(1), false);
});

test("an absolute deadline works the way downstream services receive it", () => {
  let clockMs = 10_000;
  const budget = createTimeBudget({ deadlineMs: 12_000, now: () => clockMs });
  assert.equal(budget.totalMs, 2_000);
  clockMs = 11_500;
  assert.equal(budget.remainingMs(), 500);
  assert.throws(
    () => createTimeBudget({ deadlineMs: 9_000, now: () => clockMs }),
    TypeError,
  );
});

test("allocation is capped by the hop, the budget, and the reserve", () => {
  let clockMs = 0;
  const budget = createTimeBudget({ totalMs: 2_000, now: () => clockMs });
  // The hop's own five second cap loses to what is left after reserve.
  assert.equal(budget.allocate({ capMs: 5_000, reserveMs: 200 }), 1_800);
  // A tighter cap wins when the budget can afford it.
  assert.equal(budget.allocate({ capMs: 500, reserveMs: 200 }), 500);
  clockMs = 1_600;
  // 400 ms left, 200 of it reserve, so 200 is all a hop may take.
  assert.equal(budget.allocate({ capMs: 5_000, reserveMs: 200 }), 200);
  // Below the minimum worth starting, the answer is fail fast.
  assert.equal(
    budget.allocate({ capMs: 5_000, reserveMs: 200, minimumMs: 300 }),
    null,
  );
});

test("a child budget can never outlive its parent", () => {
  let clockMs = 0;
  const parent = createTimeBudget({ totalMs: 2_000, now: () => clockMs });
  clockMs = 700;
  const child = parent.child({ capMs: 5_000, reserveMs: 200 });
  assert.equal(child.totalMs, 1_100);
  assert.ok(child.deadlineMs() <= parent.deadlineMs() - 200);
  clockMs = 1_900;
  assert.equal(parent.child({ reserveMs: 200, minimumMs: 300 }), null);
});

test("a call the budget cannot fund is refused before it starts", async () => {
  let clockMs = 0;
  const budget = createTimeBudget({ totalMs: 2_000, now: () => clockMs });
  clockMs = 1_900;
  let started = false;
  await assert.rejects(
    () =>
      callWithTimeout(
        async () => {
          started = true;
          return "done";
        },
        { budget, timeoutMs: 5_000, reserveMs: 200, minimumMs: 300 },
      ),
    BudgetExhaustedError,
  );
  assert.equal(started, false);
});

test("a fast call resolves and is told the timeout it was granted", async () => {
  const budget = createTimeBudget({ totalMs: 2_000 });
  const value = await callWithTimeout(
    async ({ timeoutMs, signal }) => {
      assert.equal(timeoutMs, 500);
      assert.equal(signal.aborted, false);
      return "payload";
    },
    { budget, timeoutMs: 500 },
  );
  assert.equal(value, "payload");
});

test("a slow call times out, gets the abort signal, and its late finish changes nothing", async () => {
  let aborted = false;
  let finishedLate = false;
  const slow = ({ signal }) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      setTimeout(() => {
        finishedLate = true;
        resolve("too late");
      }, 60);
    });
  await assert.rejects(
    () => callWithTimeout(slow, { timeoutMs: 10 }),
    (error) => error instanceof TimeoutError && error.timeoutMs === 10,
  );
  assert.equal(aborted, true);
  // The timeout said the caller stopped waiting, not that the work
  // stopped. The operation still completes on its own schedule.
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(finishedLate, true);
});

test("retries succeed inside the budget, pauses charged", async () => {
  let clockMs = 0;
  const budget = createTimeBudget({ totalMs: 2_000, now: () => clockMs });
  let failuresLeft = 2;
  const result = await retryWithinBudget(
    async () => {
      clockMs += 500;
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error("dependency unavailable");
      }
      return "payload";
    },
    {
      budget,
      maxAttempts: 5,
      perAttemptMs: 500,
      backoffMs: 100,
      reserveMs: 200,
      minimumMs: 300,
      sleep: async (ms) => {
        clockMs += ms;
      },
    },
  );
  assert.deepEqual(result, { value: "payload", attempts: 3 });
  // Three 500 ms attempts and two 100 ms pauses, all from one budget.
  assert.equal(budget.elapsedMs(), 1_700);
  assert.equal(budget.remainingMs(), 300);
});

test("retries stop when the next attempt cannot fit in the budget", async () => {
  let clockMs = 0;
  const budget = createTimeBudget({ totalMs: 2_000, now: () => clockMs });
  await assert.rejects(
    () =>
      retryWithinBudget(
        async () => {
          clockMs += 500;
          throw new Error("dependency unavailable");
        },
        {
          budget,
          maxAttempts: 5,
          perAttemptMs: 500,
          backoffMs: 100,
          reserveMs: 200,
          minimumMs: 300,
          sleep: async (ms) => {
            clockMs += ms;
          },
        },
      ),
    (error) =>
      error instanceof BudgetExhaustedError &&
      error.attempts === 3 &&
      error.remainingMs === 300 &&
      error.cause.message === "dependency unavailable",
  );
  assert.equal(clockMs, 1_700);
});

test("a success that arrives after its allocation is discarded as a timeout", async () => {
  let clockMs = 0;
  const budget = createTimeBudget({ totalMs: 2_000, now: () => clockMs });
  let attempts = 0;
  const result = await retryWithinBudget(
    async () => {
      attempts += 1;
      // First attempt overruns its 500 ms allocation before answering.
      clockMs += attempts === 1 ? 800 : 200;
      return attempts === 1 ? "stale answer" : "fresh answer";
    },
    {
      budget,
      maxAttempts: 3,
      perAttemptMs: 500,
      backoffMs: 0,
      sleep: async () => {},
    },
  );
  assert.deepEqual(result, { value: "fresh answer", attempts: 2 });
});

test("time budget example rejects invalid configuration", async () => {
  assert.throws(() => createTimeBudget({ totalMs: 0 }), TypeError);
  assert.throws(() => createTimeBudget({}), TypeError);
  const budget = createTimeBudget({ totalMs: 1_000 });
  assert.throws(() => budget.allocate({ reserveMs: -1 }), TypeError);
  assert.throws(() => budget.allocate({ minimumMs: 0 }), TypeError);
  await assert.rejects(() => callWithTimeout(async () => {}, {}), TypeError);
  await assert.rejects(
    () => retryWithinBudget(async () => {}, { maxAttempts: 3 }),
    TypeError,
  );
  await assert.rejects(
    () => retryWithinBudget(async () => {}, { budget, maxAttempts: 0 }),
    TypeError,
  );
});

import {
  createCircuitBreaker,
  CircuitOpenError,
} from "../examples/circuit-breakers/circuit-breaker.js";

function makeBreaker(clock, overrides = {}) {
  return createCircuitBreaker({
    name: "payments",
    failureThreshold: 3,
    windowMs: 10_000,
    cooldownMs: 30_000,
    now: () => clock.ms,
    ...overrides,
  });
}

const fail = async () => {
  throw new Error("provider timed out");
};

test("circuit breaker opens at the threshold and rejects without calling", async () => {
  const clock = { ms: 0 };
  const breaker = makeBreaker(clock);
  await assert.rejects(() => breaker.execute(fail), /timed out/);
  await assert.rejects(() => breaker.execute(fail), /timed out/);
  assert.equal(breaker.state(), "closed");
  await assert.rejects(() => breaker.execute(fail), /timed out/);
  assert.equal(breaker.state(), "open");

  let attempted = 0;
  await assert.rejects(
    () =>
      breaker.execute(async () => {
        attempted += 1;
        return "should never run";
      }),
    (error) =>
      error instanceof CircuitOpenError &&
      error.state === "open" &&
      error.retryAfterMs === 30_000,
  );
  assert.equal(attempted, 0);
  const snapshot = breaker.snapshot();
  assert.equal(snapshot.counters.failures, 3);
  assert.equal(snapshot.counters.rejected, 1);
});

test("circuit breaker fallback answers for failures and rejections", async () => {
  const clock = { ms: 0 };
  const breaker = makeBreaker(clock, { failureThreshold: 1 });
  const fallback = (error) => `fallback after ${error.name}`;
  assert.equal(
    await breaker.execute(fail, { fallback }),
    "fallback after Error",
  );
  assert.equal(breaker.state(), "open");
  assert.equal(
    await breaker.execute(async () => "never runs", { fallback }),
    "fallback after CircuitOpenError",
  );
  assert.equal(breaker.snapshot().counters.fallbacksRun, 2);
});

test("circuit breaker failures expire out of the window", async () => {
  const clock = { ms: 0 };
  const breaker = makeBreaker(clock);
  await assert.rejects(() => breaker.execute(fail));
  clock.ms = 6_000;
  await assert.rejects(() => breaker.execute(fail));
  // The first failure is now older than the ten second window, so
  // this third failure is only the second one that still counts.
  clock.ms = 11_000;
  await assert.rejects(() => breaker.execute(fail));
  assert.equal(breaker.state(), "closed");
  assert.equal(breaker.snapshot().failuresInWindow, 2);
});

test("a failed half open trial reopens and restarts the cooldown", async () => {
  const clock = { ms: 0 };
  const breaker = makeBreaker(clock, { failureThreshold: 1 });
  await assert.rejects(() => breaker.execute(fail));
  clock.ms = 29_999;
  assert.equal(breaker.state(), "open");
  assert.equal(breaker.snapshot().retryAfterMs, 1);
  clock.ms = 30_000;
  assert.equal(breaker.state(), "half-open");
  await assert.rejects(() => breaker.execute(fail), /timed out/);
  assert.equal(breaker.state(), "open");
  // The cooldown restarted at the failed trial, not at the first open.
  assert.equal(breaker.snapshot().retryAfterMs, 30_000);
  clock.ms = 59_999;
  assert.equal(breaker.state(), "open");
  clock.ms = 60_000;
  assert.equal(breaker.state(), "half-open");
});

test("closing needs the configured number of trial successes", async () => {
  const clock = { ms: 0 };
  const breaker = makeBreaker(clock, {
    failureThreshold: 1,
    halfOpenSuccessesToClose: 2,
  });
  await assert.rejects(() => breaker.execute(fail));
  clock.ms = 30_000;
  assert.equal(await breaker.execute(async () => "ok"), "ok");
  assert.equal(breaker.state(), "half-open");
  assert.equal(await breaker.execute(async () => "ok"), "ok");
  assert.equal(breaker.state(), "closed");
  // A recovered dependency starts with a clean record.
  assert.equal(breaker.snapshot().failuresInWindow, 0);
});

test("half open trial concurrency is limited, extras fail fast", async () => {
  const clock = { ms: 0 };
  const breaker = makeBreaker(clock, { failureThreshold: 1 });
  await assert.rejects(() => breaker.execute(fail));
  clock.ms = 30_000;

  let releaseTrial;
  const trial = breaker.execute(
    () =>
      new Promise((resolve) => {
        releaseTrial = () => resolve("recovered");
      }),
  );
  let attempted = 0;
  await assert.rejects(
    () =>
      breaker.execute(async () => {
        attempted += 1;
        return "should never run";
      }),
    (error) =>
      error instanceof CircuitOpenError && error.state === "half-open",
  );
  assert.equal(attempted, 0);
  releaseTrial();
  assert.equal(await trial, "recovered");
  assert.equal(breaker.state(), "closed");
});

test("errors the predicate excludes do not count against the dependency", async () => {
  const clock = { ms: 0 };
  const breaker = makeBreaker(clock, {
    isFailure: (error) => error.status !== 404,
  });
  const notFound = async () => {
    const error = new Error("no such payment");
    error.status = 404;
    throw error;
  };
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(() => breaker.execute(notFound), /no such/);
  }
  assert.equal(breaker.state(), "closed");
  const snapshot = breaker.snapshot();
  assert.equal(snapshot.failuresInWindow, 0);
  assert.equal(snapshot.counters.notCountedErrors, 5);
  assert.equal(snapshot.counters.failures, 0);
});

test("one dependency's breaker does not affect another's", async () => {
  const clock = { ms: 0 };
  const payments = makeBreaker(clock, { failureThreshold: 1 });
  const search = makeBreaker(clock, { name: "search" });
  await assert.rejects(() => payments.execute(fail));
  assert.equal(payments.state(), "open");
  assert.equal(await search.execute(async () => "results"), "results");
  assert.equal(search.state(), "closed");
});

test("circuit breaker reports state changes for metrics and alerts", async () => {
  const clock = { ms: 0 };
  const transitions = [];
  const breaker = makeBreaker(clock, {
    failureThreshold: 1,
    onStateChange: ({ name, from, to }) =>
      transitions.push(`${name}: ${from} -> ${to}`),
  });
  await assert.rejects(() => breaker.execute(fail));
  clock.ms = 30_000;
  await breaker.execute(async () => "ok");
  assert.deepEqual(transitions, [
    "payments: closed -> open",
    "payments: open -> half-open",
    "payments: half-open -> closed",
  ]);
});

test("circuit breaker rejects invalid configuration", async () => {
  assert.throws(() => createCircuitBreaker({ name: "" }), TypeError);
  assert.throws(
    () => createCircuitBreaker({ failureThreshold: 0 }),
    TypeError,
  );
  assert.throws(() => createCircuitBreaker({ windowMs: 0 }), TypeError);
  assert.throws(() => createCircuitBreaker({ cooldownMs: -1 }), TypeError);
  assert.throws(
    () => createCircuitBreaker({ halfOpenMaxConcurrentTrials: 0 }),
    TypeError,
  );
  assert.throws(
    () => createCircuitBreaker({ isFailure: "yes" }),
    TypeError,
  );
  const breaker = createCircuitBreaker();
  await assert.rejects(() => breaker.execute("not a function"), TypeError);
  await assert.rejects(
    () => breaker.execute(async () => "ok", { fallback: "stale" }),
    TypeError,
  );
});

import {
  createPageComposer,
  CoreSectionError,
  PRESSURE,
} from "../examples/graceful-degradation/graceful-degradation.js";

function makePage(clock, overrides = {}) {
  return createPageComposer({
    now: () => clock.ms,
    sections: [
      { name: "rooms", core: true, load: async () => "rooms live" },
      {
        name: "suggestions",
        shedAtPressure: PRESSURE.ELEVATED,
        load: async () => "suggestions live",
        fallback: "plain list",
      },
      { name: "reviews", load: async () => "reviews live" },
    ],
    ...overrides,
  });
}

test("a healthy page renders complete with every section ok", async () => {
  const page = makePage({ ms: 0 });
  const result = await page.render();
  assert.equal(result.complete, true);
  assert.deepEqual(result.degraded, []);
  assert.equal(result.sections.rooms.value, "rooms live");
  assert.equal(result.sections.suggestions.status, "ok");
});

test("an optional failure degrades to its fallback, core unaffected", async () => {
  const clock = { ms: 0 };
  const reported = [];
  const page = createPageComposer({
    now: () => clock.ms,
    onDegraded: ({ name, reason }) => reported.push(`${name}:${reason}`),
    sections: [
      { name: "rooms", core: true, load: async () => "rooms live" },
      {
        name: "suggestions",
        load: async () => {
          throw new Error("recommendation service unavailable");
        },
        fallback: "plain list",
      },
    ],
  });
  const result = await page.render();
  assert.equal(result.complete, false);
  assert.deepEqual(result.degraded, ["suggestions"]);
  assert.equal(result.sections.rooms.value, "rooms live");
  assert.equal(result.sections.suggestions.value, "plain list");
  assert.equal(result.sections.suggestions.reason, "error");
  assert.match(result.sections.suggestions.errorMessage, /unavailable/);
  assert.deepEqual(reported, ["suggestions:error"]);
});

test("without a fallback the last good value serves, labelled with its age", async () => {
  const clock = { ms: 0 };
  let reviewsUp = true;
  const page = createPageComposer({
    now: () => clock.ms,
    sections: [
      { name: "rooms", core: true, load: async () => "rooms live" },
      {
        name: "reviews",
        load: async () => {
          if (!reviewsUp) throw new Error("review service unavailable");
          return "reviews live";
        },
      },
    ],
  });
  await page.render();
  reviewsUp = false;
  clock.ms = 300_000;
  const result = await page.render();
  assert.equal(result.sections.reviews.value, "reviews live");
  assert.equal(result.sections.reviews.status, "degraded");
  assert.equal(result.sections.reviews.cachedAgeMs, 300_000);
});

test("a section with no fallback and no cache degrades to null, not a guess", async () => {
  const page = createPageComposer({
    sections: [
      { name: "rooms", core: true, load: async () => "rooms live" },
      {
        name: "reviews",
        load: async () => {
          throw new Error("down");
        },
      },
    ],
  });
  const result = await page.render();
  assert.equal(result.sections.reviews.value, null);
  assert.equal(result.sections.reviews.cachedAgeMs, undefined);
});

test("a slow optional section times out into its fallback and is aborted", async () => {
  let aborted = false;
  const page = createPageComposer({
    sections: [
      { name: "rooms", core: true, load: async () => "rooms live" },
      {
        name: "map",
        timeoutMs: 10,
        load: (signal) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              aborted = true;
            });
            setTimeout(() => resolve("live map"), 60);
          }),
        fallback: "static address block",
      },
    ],
  });
  const result = await page.render();
  assert.equal(result.sections.map.value, "static address block");
  assert.equal(result.sections.map.reason, "timeout");
  assert.equal(aborted, true);
  assert.equal(result.sections.rooms.status, "ok");
});

test("pressure sheds optional sections in order without calling them", async () => {
  let suggestionCalls = 0;
  let reviewCalls = 0;
  const page = createPageComposer({
    sections: [
      { name: "rooms", core: true, load: async () => "rooms live" },
      {
        name: "suggestions",
        shedAtPressure: PRESSURE.ELEVATED,
        load: async () => {
          suggestionCalls += 1;
          return "suggestions live";
        },
        fallback: "plain list",
      },
      {
        name: "reviews",
        shedAtPressure: PRESSURE.SEVERE,
        load: async () => {
          reviewCalls += 1;
          return "reviews live";
        },
        fallback: "reviews paused",
      },
    ],
  });
  page.setPressure(PRESSURE.ELEVATED);
  let result = await page.render();
  assert.equal(result.sections.suggestions.reason, "shed");
  assert.equal(result.sections.reviews.status, "ok");
  assert.equal(suggestionCalls, 0);
  assert.equal(reviewCalls, 1);

  page.setPressure(PRESSURE.SEVERE);
  result = await page.render();
  assert.deepEqual(result.degraded, ["suggestions", "reviews"]);
  assert.equal(result.sections.rooms.value, "rooms live");
  assert.equal(reviewCalls, 1);

  page.setPressure(PRESSURE.NORMAL);
  result = await page.render();
  assert.equal(result.complete, true);
});

test("the manual switch disables an optional section and refuses the core", async () => {
  let calls = 0;
  const page = createPageComposer({
    sections: [
      { name: "rooms", core: true, load: async () => "rooms live" },
      {
        name: "suggestions",
        load: async () => {
          calls += 1;
          return "suggestions live";
        },
        fallback: "plain list",
      },
    ],
  });
  page.setEnabled("suggestions", false);
  const result = await page.render();
  assert.equal(result.sections.suggestions.reason, "disabled");
  assert.equal(calls, 0);
  assert.equal(page.isEnabled("suggestions"), false);
  assert.throws(() => page.setEnabled("rooms", false), TypeError);
  assert.throws(() => page.setEnabled("nope", false), TypeError);
  page.setEnabled("suggestions", true);
  assert.equal((await page.render()).complete, true);
});

test("a core failure fails the whole render and names the section", async () => {
  const page = createPageComposer({
    sections: [
      {
        name: "rooms",
        core: true,
        load: async () => {
          throw new Error("room inventory unavailable");
        },
      },
      { name: "suggestions", load: async () => "suggestions live" },
    ],
  });
  await assert.rejects(
    () => page.render(),
    (error) => {
      assert.ok(error instanceof CoreSectionError);
      assert.equal(error.sectionName, "rooms");
      assert.match(error.message, /room inventory unavailable/);
      return true;
    },
  );
});

test("a fallback function receives the reason, error, and cached value", async () => {
  const clock = { ms: 0 };
  let up = true;
  const seen = [];
  const page = createPageComposer({
    now: () => clock.ms,
    sections: [
      { name: "rooms", core: true, load: async () => "rooms live" },
      {
        name: "reviews",
        load: async () => {
          if (!up) throw new Error("down");
          return "reviews live";
        },
        fallback: (context) => {
          seen.push(context);
          return `cached: ${context.cachedValue}`;
        },
      },
    ],
  });
  await page.render();
  up = false;
  clock.ms = 60_000;
  const result = await page.render();
  assert.equal(result.sections.reviews.value, "cached: reviews live");
  assert.equal(seen[0].reason, "error");
  assert.equal(seen[0].cachedAgeMs, 60_000);
  assert.match(seen[0].error.message, /down/);
});

test("stats count renders, successes, and degradations by reason", async () => {
  const clock = { ms: 0 };
  const page = makePage(clock);
  await page.render();
  page.setPressure(PRESSURE.ELEVATED);
  await page.render();
  const stats = page.stats();
  assert.equal(stats.rooms.renders, 2);
  assert.equal(stats.rooms.successes, 2);
  assert.deepEqual(stats.suggestions.degradedByReason, { shed: 1 });
  assert.equal(stats.suggestions.lastDegradedAtMs, 0);
  stats.suggestions.degradedByReason.shed = 99;
  assert.equal(page.stats().suggestions.degradedByReason.shed, 1);
});

test("graceful degradation rejects contradictory or incomplete ranking", async () => {
  assert.throws(() => createPageComposer({ sections: [] }), TypeError);
  assert.throws(
    () =>
      createPageComposer({
        sections: [{ name: "only", load: async () => 1 }],
      }),
    TypeError,
  );
  assert.throws(
    () =>
      createPageComposer({
        sections: [
          { name: "rooms", core: true, load: async () => 1, fallback: "x" },
        ],
      }),
    TypeError,
  );
  assert.throws(
    () =>
      createPageComposer({
        sections: [
          {
            name: "rooms",
            core: true,
            load: async () => 1,
            shedAtPressure: PRESSURE.SEVERE,
          },
        ],
      }),
    TypeError,
  );
  assert.throws(
    () =>
      createPageComposer({
        sections: [
          { name: "rooms", core: true, load: async () => 1 },
          { name: "rooms", load: async () => 2 },
        ],
      }),
    TypeError,
  );
  assert.throws(
    () =>
      createPageComposer({
        sections: [
          { name: "rooms", core: true, load: async () => 1 },
          { name: "map", load: async () => 2, timeoutMs: 0 },
        ],
      }),
    TypeError,
  );
  const page = makePage({ ms: 0 });
  assert.throws(() => page.setPressure(99), TypeError);
  assert.throws(() => page.setEnabled("suggestions", "off"), TypeError);
});

import {
  createFeatureFlags,
  bucketFor,
  FLAG_KIND,
  FALLBACK,
} from "../examples/feature-flags-kill-switches/feature-flags.js";

function makeFlags(clock = { ms: 0 }, overrides = {}) {
  return createFeatureFlags({
    now: () => clock.ms,
    definitions: [
      {
        name: "live-recommendations",
        owner: "booking-team",
        kind: FLAG_KIND.OPS,
        enabled: true,
        safeDefault: false,
        allowedActors: ["on-call"],
      },
      {
        name: "fraud-checks",
        owner: "payments-team",
        kind: FLAG_KIND.OPS,
        enabled: true,
        safeDefault: true,
        allowedActors: ["payments-lead"],
      },
      {
        name: "new-checkout",
        owner: "booking-team",
        kind: FLAG_KIND.RELEASE,
        enabled: true,
        safeDefault: false,
        rolloutPercent: 25,
        expiresAtMs: 14 * 24 * 60 * 60 * 1000,
        allowedActors: ["on-call"],
      },
    ],
    ...overrides,
  });
}

test("kill switch turns a feature off for the next request, no deploy", () => {
  const flags = makeFlags();
  assert.equal(flags.isEnabled("live-recommendations"), true);
  flags.setEnabled("live-recommendations", false, {
    actor: "on-call",
    reason: "overloading the database",
  });
  assert.equal(flags.isEnabled("live-recommendations"), false);
  // Other features are untouched by the flip.
  assert.equal(flags.isEnabled("fraud-checks"), true);
});

test("only named actors may flip, and every flip needs a reason", () => {
  const flags = makeFlags();
  assert.throws(
    () =>
      flags.setEnabled("fraud-checks", false, {
        actor: "intern",
        reason: "testing",
      }),
    /may not flip/,
  );
  assert.throws(
    () =>
      flags.setEnabled("live-recommendations", false, {
        actor: "on-call",
        reason: "  ",
      }),
    TypeError,
  );
  assert.equal(flags.auditLog().length, 0);
});

test("every flip lands in the audit log with actor, reason, and values", () => {
  const clock = { ms: 1000 };
  const flags = makeFlags(clock);
  flags.setEnabled("live-recommendations", false, {
    actor: "on-call",
    reason: "incident",
  });
  clock.ms = 2000;
  flags.setEnabled("live-recommendations", true, {
    actor: "on-call",
    reason: "fixed",
  });
  assert.deepEqual(flags.auditLog(), [
    {
      flag: "live-recommendations",
      actor: "on-call",
      reason: "incident",
      previous: true,
      enabled: false,
      atMs: 1000,
    },
    {
      flag: "live-recommendations",
      actor: "on-call",
      reason: "fixed",
      previous: false,
      enabled: true,
      atMs: 2000,
    },
  ]);
});

test("an unreachable flag source falls back to each flag's safe default", async () => {
  const alerts = [];
  const flags = makeFlags(
    { ms: 0 },
    { onUnavailable: (error) => alerts.push(error.message) },
  );
  const result = await flags.refresh(async () => {
    throw new Error("config service timeout");
  });
  assert.equal(result.ok, false);
  assert.deepEqual(alerts, ["config service timeout"]);
  // Optional feature fails off, protection fails on.
  assert.deepEqual(flags.evaluate("live-recommendations"), {
    name: "live-recommendations",
    enabled: false,
    source: "safe-default",
    reason: "flag is off",
  });
  assert.equal(flags.evaluate("fraud-checks").enabled, true);
  assert.equal(flags.evaluate("fraud-checks").source, "safe-default");
  // A successful refresh restores current values.
  await flags.refresh(async () => ({}));
  assert.equal(flags.evaluate("live-recommendations").source, "current");
  assert.equal(flags.isEnabled("live-recommendations"), true);
});

test("last-known fallback keeps serving the last fetched value", async () => {
  const flags = createFeatureFlags({
    definitions: [
      {
        name: "search-ranking",
        owner: "search-team",
        kind: FLAG_KIND.OPS,
        enabled: false,
        safeDefault: false,
        fallback: FALLBACK.LAST_KNOWN,
        allowedActors: ["on-call"],
      },
    ],
  });
  await flags.refresh(async () => ({ "search-ranking": { enabled: true } }));
  await flags.refresh(async () => {
    throw new Error("down");
  });
  const result = flags.evaluate("search-ranking");
  assert.equal(result.enabled, true);
  assert.equal(result.source, "last-known");
});

test("rollout bucketing is stable and raising the percent only adds subjects", async () => {
  const flags = makeFlags();
  const subjects = Array.from({ length: 200 }, (_, i) => `guest-${i}`);
  const inAt25 = subjects.filter((s) => flags.isEnabled("new-checkout", s));
  // Same subject, same answer, every time.
  for (const subject of subjects) {
    assert.equal(
      flags.isEnabled("new-checkout", subject),
      inAt25.includes(subject),
    );
    assert.equal(bucketFor("new-checkout", subject), bucketFor("new-checkout", subject));
  }
  await flags.refresh(async () => ({
    "new-checkout": { enabled: true, rolloutPercent: 50 },
  }));
  const inAt50 = subjects.filter((s) => flags.isEnabled("new-checkout", s));
  assert.ok(inAt25.every((s) => inAt50.includes(s)));
  assert.ok(inAt50.length > inAt25.length);
  // The kill switch overrides the rollout for everyone at once.
  flags.setEnabled("new-checkout", false, {
    actor: "on-call",
    reason: "checkout errors",
  });
  assert.equal(subjects.some((s) => flags.isEnabled("new-checkout", s)), false);
});

test("expired temporary flags are reported for removal, oldest first", () => {
  const clock = { ms: 20 * 24 * 60 * 60 * 1000 };
  const flags = makeFlags(clock);
  const expired = flags.expiredFlags();
  assert.equal(expired.length, 1);
  assert.equal(expired[0].name, "new-checkout");
  assert.equal(expired[0].owner, "booking-team");
  assert.equal(expired[0].overdueMs, 6 * 24 * 60 * 60 * 1000);
});

test("unknown flags and incomplete definitions fail loud", () => {
  const flags = makeFlags();
  assert.throws(() => flags.isEnabled("live-recomendations"), TypeError);
  assert.throws(
    () =>
      flags.setEnabled("nope", false, { actor: "on-call", reason: "x" }),
    TypeError,
  );
  const base = {
    name: "x",
    owner: "team",
    kind: FLAG_KIND.OPS,
    enabled: true,
    safeDefault: false,
    allowedActors: ["on-call"],
  };
  assert.throws(
    () => createFeatureFlags({ definitions: [{ ...base, owner: "" }] }),
    TypeError,
  );
  assert.throws(
    () => createFeatureFlags({ definitions: [{ ...base, safeDefault: undefined }] }),
    TypeError,
  );
  assert.throws(
    () =>
      createFeatureFlags({
        definitions: [{ ...base, kind: FLAG_KIND.RELEASE }],
      }),
    TypeError,
  );
  assert.throws(
    () => createFeatureFlags({ definitions: [base, base] }),
    TypeError,
  );
  assert.throws(
    () => createFeatureFlags({ definitions: [{ ...base, rolloutPercent: 101 }] }),
    TypeError,
  );
});

import {
  createAuditLog,
  verifyEntries,
  OUTCOME,
} from "../examples/audit-logs/audit-log.js";

function makeAuditLog(clock = { ms: 0 }) {
  const audit = createAuditLog({ now: () => clock.ms });
  audit.record({
    actor: "manager-dana",
    action: "refund.approve",
    target: "reservation:R-1042",
    outcome: OUTCOME.SUCCESS,
    source: "admin-console",
    before: { refundUsd: 0 },
    after: { refundUsd: 180 },
    reason: "hot water outage",
  });
  clock.ms += 60 * 60 * 1000;
  audit.record({
    actor: "clerk-sam",
    action: "rate.update",
    target: "rate-plan:weekend-king",
    outcome: OUTCOME.DENIED,
    before: { nightlyUsd: 240 },
    after: { nightlyUsd: 310 },
  });
  return audit;
}

test("audit entries answer who, what, target, outcome, before and after", () => {
  const audit = makeAuditLog();
  const [refund] = audit.query({ action: "refund.approve" });
  assert.equal(refund.actor, "manager-dana");
  assert.equal(refund.target, "reservation:R-1042");
  assert.equal(refund.outcome, "success");
  assert.equal(refund.before.refundUsd, 0);
  assert.equal(refund.after.refundUsd, 180);
  assert.equal(refund.sequence, 1);
  // Refused attempts are recorded and queryable on their own.
  const denied = audit.query({ outcome: OUTCOME.DENIED });
  assert.equal(denied.length, 1);
  assert.equal(denied[0].actor, "clerk-sam");
  assert.deepEqual(audit.verify(), { ok: true, entriesChecked: 2 });
});

test("editing an old entry breaks the chain at that entry", () => {
  const audit = makeAuditLog();
  const tampered = audit.entries();
  tampered[0].after.refundUsd = 18;
  const result = verifyEntries(tampered);
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt, 1);
  // Removing an entry is caught too: the sequence no longer lines up.
  const shortened = audit.entries().slice(1);
  assert.equal(verifyEntries(shortened).ok, false);
  // The stored log itself is untouched by edits to handed-out copies.
  assert.equal(audit.entries()[0].after.refundUsd, 180);
  assert.equal(audit.verify().ok, true);
});

test("secrets are masked before storage, at any depth", () => {
  const audit = createAuditLog({ sensitiveFields: ["loyaltyPin"] });
  audit.record({
    actor: "guest-ana",
    action: "account.password-reset",
    target: "account:guest-ana",
    outcome: OUTCOME.SUCCESS,
    after: {
      password: "hunter2",
      payment: { cardNumber: "4242", brand: "visa" },
      loyaltyPin: "1234",
    },
  });
  const [entry] = audit.entries();
  assert.equal(entry.after.password, "[redacted]");
  assert.equal(entry.after.payment.cardNumber, "[redacted]");
  assert.equal(entry.after.payment.brand, "visa");
  assert.equal(entry.after.loyaltyPin, "[redacted]");
  assert.equal(JSON.stringify(entry).includes("hunter2"), false);
});

test("incomplete audit entries fail loud", () => {
  const audit = createAuditLog();
  const base = {
    actor: "manager-dana",
    action: "refund.approve",
    target: "reservation:R-1042",
    outcome: OUTCOME.SUCCESS,
  };
  assert.throws(() => audit.record({ ...base, actor: " " }), TypeError);
  assert.throws(() => audit.record({ ...base, action: "" }), TypeError);
  assert.throws(() => audit.record({ ...base, target: undefined }), TypeError);
  assert.throws(() => audit.record({ ...base, outcome: "ok" }), TypeError);
  assert.equal(audit.entries().length, 0);
});

test("expired entries are reported for disposal, not deleted", () => {
  const clock = { ms: 0 };
  const audit = makeAuditLog(clock);
  const dayMs = 24 * 60 * 60 * 1000;
  clock.ms += 400 * dayMs;
  assert.equal(audit.expiredEntries(365 * dayMs).length, 2);
  assert.equal(audit.entries().length, 2);
  assert.equal(audit.verify().ok, true);
});
