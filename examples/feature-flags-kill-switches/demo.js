// Purpose: act out a hotel site incident where a new feature hurts
// production and a kill switch stops the bleeding without a deploy,
// while booking, the thing guests came to do, never goes down.
//
// Everything below is an illustrative simulation with its inputs
// stated where they are used. The output is this simulation's own,
// not a production measurement.

import { createFeatureFlags, FLAG_KIND } from "./feature-flags.js";

// Simulation clock, advanced by hand so expiry is visible.
const DAY_MS = 24 * 60 * 60 * 1000;
const clock = { ms: 0 };
const alerts = [];

const flags = createFeatureFlags({
  now: () => clock.ms,
  onUnavailable: (error) => alerts.push(`flag source unavailable: ${error.message}`),
  definitions: [
    {
      // The kill switch. Live recommendations are nice to have, so
      // if the flag source is unreachable they fail off and the
      // page shows a plain list instead.
      name: "live-recommendations",
      owner: "booking-team",
      kind: FLAG_KIND.OPS,
      enabled: true,
      safeDefault: false,
      allowedActors: ["on-call", "booking-team-lead"],
    },
    {
      // The opposite safe default. Fraud checks protect payments,
      // so losing the flag source must never quietly disable them.
      name: "fraud-checks",
      owner: "payments-team",
      kind: FLAG_KIND.OPS,
      enabled: true,
      safeDefault: true,
      allowedActors: ["payments-team-lead"],
    },
    {
      // A release flag mid rollout: a quarter of guests see the
      // new checkout, the rest keep the proven one. Temporary, so
      // it carries an expiry date 14 simulated days out.
      name: "new-checkout",
      owner: "booking-team",
      kind: FLAG_KIND.RELEASE,
      enabled: true,
      safeDefault: false,
      rolloutPercent: 25,
      expiresAtMs: 14 * DAY_MS,
      allowedActors: ["on-call", "booking-team-lead"],
    },
    {
      // An old release flag nobody removed. Its expiry has already
      // passed, which the service reports instead of hiding.
      name: "spring-promo-banner",
      owner: "marketing",
      kind: FLAG_KIND.RELEASE,
      enabled: false,
      safeDefault: false,
      expiresAtMs: -30 * DAY_MS,
      allowedActors: ["marketing-lead"],
    },
  ],
});

// One guest request, branching on the flags. Booking itself is not
// behind any flag: turning features off must never turn booking off.
function serveGuest(guestId) {
  const recommendations = flags.isEnabled("live-recommendations")
    ? "live recommendations"
    : "plain list of popular rooms";
  const checkout = flags.isEnabled("new-checkout", guestId)
    ? "new checkout"
    : "proven checkout";
  const fraud = flags.isEnabled("fraud-checks") ? "fraud checks on" : "fraud checks OFF";
  return `  ${guestId}: rooms bookable, ${recommendations}, ${checkout}, ${fraud}`;
}

console.log("Healthy day, new checkout rolling out at 25%:");
for (const guest of ["guest-ana", "guest-ben", "guest-cyd", "guest-dee"]) {
  console.log(serveGuest(guest));
}

// The incident: live recommendations start overloading the database
// (stated simulation input, not a measured claim). The on-call
// flips the kill switch. No deploy, no rollback: the next requests
// take the safe path while the team investigates.
console.log("\nRecommendations overload the database. On-call flips the kill switch:");
flags.setEnabled("live-recommendations", false, {
  actor: "on-call",
  reason: "recommendations overloading the database, disabling while we investigate",
});
for (const guest of ["guest-ana", "guest-ben"]) {
  console.log(serveGuest(guest));
}

// The switch itself is protected. A random actor cannot flip a
// production flag, and nobody flips one without a reason.
console.log("\nGuard rails on the switch itself:");
try {
  flags.setEnabled("fraud-checks", false, { actor: "intern", reason: "testing" });
} catch (error) {
  console.log(`  rejected: ${error.message}`);
}
try {
  flags.setEnabled("live-recommendations", true, { actor: "on-call", reason: " " });
} catch (error) {
  console.log(`  rejected: ${error.message}`);
}

// The flag source itself goes down. Each flag falls back to the
// safe default chosen for it in advance: recommendations stay off,
// fraud checks stay on, the new checkout pauses for everyone.
console.log("\nFlag source unreachable, per-flag safe defaults take over:");
await flags.refresh(async () => {
  throw new Error("config service timeout");
});
for (const name of ["live-recommendations", "fraud-checks"]) {
  const result = flags.evaluate(name);
  console.log(`  ${name}: enabled=${result.enabled} (source: ${result.source})`);
}
console.log(serveGuest("guest-ana"));
console.log(`  alert fired: ${alerts[alerts.length - 1]}`);

// The source recovers and the fix ships. Recommendations come back
// with a reason on the record, same as they left.
console.log("\nSource recovered, fix shipped, recommendations re-enabled:");
await flags.refresh(async () => ({ "live-recommendations": { enabled: false } }));
flags.setEnabled("live-recommendations", true, {
  actor: "booking-team-lead",
  reason: "query fixed and load tested, re-enabling",
});
console.log(serveGuest("guest-ana"));

// Discipline after the emergency: expired temporary flags are
// reported for removal, and the audit log says who flipped what,
// when, and why.
clock.ms += 20 * DAY_MS;
console.log("\nTwenty simulated days later, expired flags awaiting removal:");
for (const expired of flags.expiredFlags()) {
  console.log(
    `  ${expired.name} (owner: ${expired.owner}, overdue by ${expired.overdueMs / DAY_MS} days)`,
  );
}
console.log("\nAudit log:");
for (const entry of flags.auditLog()) {
  console.log(
    `  day ${entry.atMs / DAY_MS}: ${entry.actor} set ${entry.flag} ` +
      `${entry.previous} -> ${entry.enabled} (${entry.reason})`,
  );
}
