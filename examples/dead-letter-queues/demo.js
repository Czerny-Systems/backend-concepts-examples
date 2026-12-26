// Purpose: show a poison message meeting a dead letter queue. Five
// email jobs enter the queue. One is malformed and can never succeed.
// One fails twice on a flaky downstream, then succeeds. With a max
// receive count of three, the healthy jobs all complete, the flaky job
// recovers inside its budget, and the poison message lands in the DLQ
// intact, with its error, instead of clogging the queue forever. Then
// the bug is fixed and the dead letter is replayed through an
// idempotent handler. All numbers below are this simulation's own
// output, with its inputs stated.

import { createQueue } from "./dead-letter-queue.js";

const MAX_RECEIVE_COUNT = 3;

// A controllable clock so the DLQ age in the output is exact.
let clockMs = 0;
const queue = createQueue({
  maxReceiveCount: MAX_RECEIVE_COUNT,
  now: () => clockMs,
});

const jobs = [
  { to: "ada@example.com", subject: "Welcome" },
  { subject: "Missing recipient" }, // the poison message
  { to: "grace@example.com", subject: "Receipt", flakyFailures: 2 },
  { to: "linus@example.com", subject: "Password reset" },
  { to: "margaret@example.com", subject: "Invoice" },
];
for (const job of jobs) queue.enqueue(job);

// The buggy consumer: it throws on the malformed job every time, and
// the flaky job fails until its simulated downstream recovers.
const sent = [];
async function buggyHandler(payload, { id }) {
  clockMs += 1_000; // each attempt takes a simulated second
  if (!payload.to) {
    throw new Error("payload.to is required");
  }
  if (payload.flakyFailures > 0) {
    payload.flakyFailures -= 1;
    throw new Error("downstream SMTP timeout");
  }
  sent.push(`${id} to ${payload.to}`);
}

await queue.process(buggyHandler);
console.log(`${jobs.length} jobs, max receive count ${MAX_RECEIVE_COUNT}:`);
for (const line of sent) console.log(`  sent ${line}`);
console.log(`  stats: ${JSON.stringify(queue.stats())}`);

const [dead] = queue.dlqEntries();
console.log("dead letter queue holds the poison message, evidence intact:");
console.log(`  ${dead.id} payload=${JSON.stringify(dead.payload)}`);
console.log(`  attempts=${dead.attempts} lastError="${dead.lastError}"`);

clockMs += 60_000; // a minute passes before anyone looks
console.log(`oldest dead letter age after a simulated minute: ${queue.stats().oldestDlqAgeMs} ms (alert on this, and on depth)`);

// The fix ships: a missing recipient now routes to a fallback inbox
// instead of throwing. Replay in a small batch, through an idempotent
// handler that deduplicates on message id, because a replayed message
// may repeat work that partially succeeded.
const processedIds = new Set();
async function fixedHandler(payload, { id }) {
  if (processedIds.has(id)) {
    console.log(`  ${id} already processed, skipping duplicate delivery`);
    return;
  }
  processedIds.add(id);
  sent.push(`${id} to ${payload.to ?? "fallback@example.com"}`);
}

const replay = await queue.replay(fixedHandler, { limit: 1 });
console.log(`replay after the fix: ${JSON.stringify(replay)}`);
console.log(`  sent ${sent[sent.length - 1]}`);

// Delivering the same message again is harmless: the id guard absorbs it.
await fixedHandler(dead.payload, { id: dead.id, attempt: 1 });
console.log(`final stats: ${JSON.stringify(queue.stats())}`);
console.log("Failed messages are evidence. Give them a place to wait, a limit on retries, and an alarm when they arrive.");
