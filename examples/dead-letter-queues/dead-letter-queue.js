// Purpose: dead letter queues. Every queue eventually meets a message it
// cannot process: a malformed payload, a reference to a deleted record, a
// bug only that one message triggers. Retried forever, that poison message
// clogs the queue and starves the healthy messages behind it. This example
// implements the standard answer: a max receive count, after which the
// broker moves the message, intact, to a separate dead letter queue where
// a human can inspect it, fix the cause, and replay it in small batches.

// ----- Core Logic -----
// Creates an in-memory queue with a dead letter queue beside it.
//
// maxReceiveCount is the redrive policy: how many failed attempts a
// message gets before it is dead-lettered instead of delivered again.
// now is injectable so tests and the demo control time instead of
// depending on the wall clock. Real brokers also redeliver after a
// visibility timeout; here a failure requeues at the back of the line,
// which keeps healthy messages flowing past a poison one while its
// attempt count climbs.
export function createQueue({ maxReceiveCount = 5, now = Date.now } = {}) {
  if (!Number.isInteger(maxReceiveCount) || maxReceiveCount < 1) {
    throw new TypeError("maxReceiveCount must be a positive integer");
  }

  // Messages waiting for delivery: { id, payload, attempts, firstFailedAtMs, lastError }
  const pending = [];
  // Messages that exhausted their attempts, preserved for inspection:
  // the original payload, the last error, the attempt count, and the
  // timestamps of the first failure and the dead-lettering.
  const deadLetters = [];
  let nextId = 1;
  const counts = {
    enqueued: 0,
    processed: 0,
    failedAttempts: 0,
    deadLettered: 0,
    replayed: 0,
  };

  // Delivers one message to the handler. Returns true when the handler
  // succeeded. On failure the attempt is recorded and the message either
  // goes back in line or, once the receive count is reached, moves to
  // the dead letter queue with its evidence intact.
  async function deliver(message, handler, { requeue = true } = {}) {
    try {
      await handler(message.payload, {
        id: message.id,
        attempt: message.attempts + 1,
      });
      counts.processed += 1;
      return true;
    } catch (error) {
      counts.failedAttempts += 1;
      message.attempts += 1;
      message.lastError = error instanceof Error ? error.message : String(error);
      if (message.firstFailedAtMs === null) {
        message.firstFailedAtMs = now();
      }
      if (message.attempts >= maxReceiveCount) {
        counts.deadLettered += 1;
        deadLetters.push({ ...message, deadLetteredAtMs: now() });
      } else if (requeue) {
        // Back of the line, not the front: one bad message must not
        // block every healthy message queued behind it.
        pending.push(message);
      }
      return false;
    }
  }

  return {
    // Adds a payload to the queue and returns its message id. The id is
    // what an idempotent handler deduplicates on during replay.
    enqueue(payload) {
      const id = `msg-${nextId}`;
      nextId += 1;
      pending.push({
        id,
        payload,
        attempts: 0,
        firstFailedAtMs: null,
        lastError: null,
      });
      counts.enqueued += 1;
      return id;
    },

    // Drains the queue through the handler. Failures are redelivered
    // until they succeed or reach maxReceiveCount and are
    // dead-lettered, so this always terminates.
    async process(handler) {
      while (pending.length > 0) {
        const message = pending.shift();
        await deliver(message, handler);
      }
    },

    // A read-only snapshot of the dead letter queue, oldest first.
    // Payloads are copied so inspection cannot mutate the evidence.
    dlqEntries() {
      return deadLetters.map((entry) => ({
        id: entry.id,
        payload: structuredClone(entry.payload),
        attempts: entry.attempts,
        lastError: entry.lastError,
        firstFailedAtMs: entry.firstFailedAtMs,
        deadLetteredAtMs: entry.deadLetteredAtMs,
      }));
    },

    // Redrives up to limit dead letters back through the handler, the
    // way a broker replays a DLQ after the bug is fixed. Small batches
    // on purpose: if the fix is wrong, only the batch fails again and
    // returns to the DLQ with its new error, instead of the whole
    // backlog stampeding a still-broken consumer. Handlers must be
    // idempotent, because a replayed message may repeat work that
    // partially succeeded the first time.
    async replay(handler, { limit = 1 } = {}) {
      if (!Number.isInteger(limit) || limit < 1) {
        throw new TypeError("limit must be a positive integer");
      }
      let succeeded = 0;
      let returned = 0;
      for (let i = 0; i < limit && deadLetters.length > 0; i += 1) {
        const entry = deadLetters.shift();
        counts.replayed += 1;
        // A fresh attempt budget for the replay, but the failure
        // history stays on the message if it dead-letters again.
        const message = { ...entry, attempts: 0 };
        delete message.deadLetteredAtMs;
        let ok = false;
        while (!ok && message.attempts < maxReceiveCount) {
          ok = await deliver(message, handler, { requeue: false });
        }
        if (ok) {
          succeeded += 1;
        } else {
          // deliver() already returned it to the DLQ on its last attempt.
          returned += 1;
        }
      }
      return { succeeded, returned, remaining: deadLetters.length };
    },

    // Depth and age are the two numbers worth alerting on: a DLQ nobody
    // watches is just a trash can with better branding. One message
    // sitting there already means real work did not happen.
    stats() {
      const oldest = deadLetters[0];
      return {
        ...counts,
        queueDepth: pending.length,
        dlqDepth: deadLetters.length,
        oldestDlqAgeMs: oldest ? now() - oldest.deadLetteredAtMs : null,
      };
    },
  };
}
