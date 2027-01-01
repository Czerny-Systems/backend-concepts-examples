// Purpose: act out a hotel dispute where a refund and a room rate
// both changed, and the audit log, not memory, answers who did it,
// what the values were before, and which attempt was refused. Then
// someone edits an old entry, and the hash chain shows it.
//
// Everything below is an illustrative simulation with its inputs
// stated where they are used. The output is this simulation's own,
// not a production measurement.

import { createAuditLog, verifyEntries, OUTCOME } from "./audit-log.js";

// Simulation clock, advanced by hand so the timeline is visible.
const HOUR_MS = 60 * 60 * 1000;
const clock = { ms: 0 };
const audit = createAuditLog({ now: () => clock.ms });

// Morning: the front desk manager approves a refund for a guest
// whose room lost hot water. Before and after values ride along,
// so the amount is provable later, not just the fact of a refund.
audit.record({
  actor: "manager-dana",
  action: "refund.approve",
  target: "reservation:R-1042",
  outcome: OUTCOME.SUCCESS,
  source: "admin-console",
  before: { refundUsd: 0, status: "paid" },
  after: { refundUsd: 180, status: "partially-refunded" },
  reason: "hot water outage, one night credited",
});

// An hour later a clerk tries to raise the weekend rate. Clerks
// cannot set rates, so the system refuses, and the refusal itself
// is recorded. A denied attempt can matter as much as a success.
clock.ms += HOUR_MS;
audit.record({
  actor: "clerk-sam",
  action: "rate.update",
  target: "rate-plan:weekend-king",
  outcome: OUTCOME.DENIED,
  source: "admin-console",
  before: { nightlyUsd: 240 },
  after: { nightlyUsd: 310 },
  reason: "clerk role cannot set rates",
});

// The manager makes the same rate change properly, with a reason.
clock.ms += HOUR_MS;
audit.record({
  actor: "manager-dana",
  action: "rate.update",
  target: "rate-plan:weekend-king",
  outcome: OUTCOME.SUCCESS,
  source: "admin-console",
  before: { nightlyUsd: 240 },
  after: { nightlyUsd: 265 },
  reason: "holiday weekend demand",
});

// A guest resets a password. The event is recorded; the password
// is not. The snapshot below deliberately carries a password field
// to show the log masking it before storage.
clock.ms += HOUR_MS;
audit.record({
  actor: "guest-ana",
  action: "account.password-reset",
  target: "account:guest-ana",
  outcome: OUTCOME.SUCCESS,
  source: "self-service",
  after: { password: "correct horse battery staple" },
});

console.log("The audit trail, as recorded:");
for (const entry of audit.entries()) {
  console.log(
    `  #${entry.sequence} hour ${entry.atMs / HOUR_MS}: ${entry.actor} ` +
      `${entry.action} on ${entry.target} -> ${entry.outcome}` +
      (entry.reason ? ` (${entry.reason})` : ""),
  );
}
console.log(
  `  password snapshot stored as: ${JSON.stringify(audit.entries()[3].after)}`,
);

// The dispute: finance asks who approved the refund on R-1042 and
// for how much. That is a query now, not a meeting.
console.log("\nWho approved a refund on reservation R-1042?");
for (const entry of audit.query({ action: "refund.approve", target: "reservation:R-1042" })) {
  console.log(
    `  ${entry.actor} approved $${entry.after.refundUsd} ` +
      `(was $${entry.before.refundUsd}) at hour ${entry.atMs / HOUR_MS}: ${entry.reason}`,
  );
}

console.log("\nRefused attempts on the weekend rate:");
for (const entry of audit.query({ target: "rate-plan:weekend-king", outcome: OUTCOME.DENIED })) {
  console.log(`  ${entry.actor} tried $${entry.before.nightlyUsd} -> $${entry.after.nightlyUsd}, denied`);
}

// Tamper test: take a copy of the entries, quietly shrink the
// refund in the first entry, and verify the chain. The stored log
// is untouched (callers only get copies), but even the edited copy
// cannot pass verification, because entry 1 no longer matches its
// hash and entry 2 still points at the original.
const tampered = audit.entries();
tampered[0].after.refundUsd = 18;
console.log("\nChain verification:");
console.log(`  stored log: ${JSON.stringify(audit.verify())}`);
console.log(`  edited copy: ${JSON.stringify(verifyEntries(tampered))}`);

// Retention is a decision made before the log grows. Entries past
// the window are reported for a separate disposal process; writing
// new entries never deletes old evidence as a side effect.
clock.ms += 400 * 24 * HOUR_MS; // 400 simulated days later
const retentionMs = 365 * 24 * HOUR_MS; // illustrative one-year window
console.log(
  `\nEntries past the illustrative one-year retention window: ` +
    `${audit.expiredEntries(retentionMs).length} of ${audit.entries().length} ` +
    `(reported for disposal, not deleted here)`,
);
