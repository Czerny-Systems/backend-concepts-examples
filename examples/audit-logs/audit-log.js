// Purpose: an append-only, hash-chained audit log. When something
// important changes in production, the first question is rarely what
// the value is now. It is who changed it, what it was before, and
// when. An audit log is the protected record that answers that:
// who did what, to which record, when, from where, and whether it
// succeeded, including attempts that were refused.
//
// The design choices this example makes on purpose:
//   - Entries are append only. There is no update and no delete,
//     and callers only ever receive copies, so the application role
//     cannot rewrite history through this API.
//   - Each entry carries a SHA-256 hash of its own contents plus
//     the hash of the entry before it. Editing an old entry changes
//     its hash and breaks every link after it, so tampering becomes
//     visible when the chain is verified. That does not make
//     tampering impossible; it makes it detectable, which is why a
//     real system also copies entries somewhere the application
//     cannot rewrite and anchors the chain outside its own reach.
//   - Secrets never enter the log. Fields named like passwords,
//     tokens, or card numbers are masked before hashing and
//     storage, at any depth. Record that a password was reset,
//     never the password.
//   - Refused and failed attempts are recorded with the same care
//     as successes. A denied attempt to change a price or grant
//     access can be the event an investigation needs.
//   - Retention is reported, not silently enforced. Entries past a
//     retention window are listed for a disposal process to handle
//     under its own permission, because deleting evidence should
//     never be a side effect of writing new evidence.

import { createHash } from "node:crypto";

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

// The outcomes an audited action can end in. "denied" is separate
// from "failure": the system worked, and it said no.
export const OUTCOME = Object.freeze({
  SUCCESS: "success",
  FAILURE: "failure",
  DENIED: "denied",
});

// Field names whose values are masked wherever they appear in a
// before/after snapshot. Matching is case-insensitive and checks
// whether the name contains one of these fragments, so
// "passwordHash" and "card_number" are caught too. Callers may add
// their own names through the sensitiveFields option.
const DEFAULT_SENSITIVE_FRAGMENTS = Object.freeze([
  "password",
  "token",
  "secret",
  "card",
  "cvv",
  "ssn",
  "api_key",
  "apikey",
]);

const MASK = "[redacted]";

// The hash every chain starts from, so the first entry is chained
// to a known value instead of to nothing.
const GENESIS_HASH = "0".repeat(64); // SHA-256 hex length

// ------------------------------------------------------------------
// Core logic
// ------------------------------------------------------------------

// Deterministic JSON: object keys sorted at every depth, so the
// same entry contents always hash to the same fingerprint no
// matter what order the caller built the object in.
function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  const parts = keys.map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`,
  );
  return `{${parts.join(",")}}`;
}

function isSensitiveKey(key, fragments) {
  const lowered = key.toLowerCase();
  return fragments.some((fragment) => lowered.includes(fragment));
}

// Deep-copy a before/after snapshot with sensitive values masked.
// The copy matters twice: the caller cannot mutate the stored
// entry afterwards, and the secret never reaches storage or hash.
function redactSnapshot(value, fragments) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSnapshot(item, fragments));
  }
  const copy = {};
  for (const [key, item] of Object.entries(value)) {
    copy[key] = isSensitiveKey(key, fragments)
      ? MASK
      : redactSnapshot(item, fragments);
  }
  return copy;
}

// The fingerprint of one entry: SHA-256 over the canonical form of
// everything the entry claims, chained to the previous entry.
function hashEntry(entry) {
  const { hash, ...contents } = entry;
  return createHash("sha256").update(canonicalJson(contents)).digest("hex");
}

// Verify a list of entries as a chain: sequence numbers start at 1
// with no gaps, each entry points at the hash before it, and each
// stored hash still matches its contents. Returns the first break
// found instead of a bare false, because an investigator needs to
// know where the record stops being trustworthy.
export function verifyEntries(entries) {
  let previousHash = GENESIS_HASH;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.sequence !== index + 1) {
      return {
        ok: false,
        brokenAt: entry.sequence,
        reason: `expected sequence ${index + 1}, found ${entry.sequence}`,
      };
    }
    if (entry.previousHash !== previousHash) {
      return {
        ok: false,
        brokenAt: entry.sequence,
        reason: "previousHash does not match the entry before it",
      };
    }
    if (hashEntry(entry) !== entry.hash) {
      return {
        ok: false,
        brokenAt: entry.sequence,
        reason: "entry contents no longer match their hash",
      };
    }
    previousHash = entry.hash;
  }
  return { ok: true, entriesChecked: entries.length };
}

function requireText(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`audit entry needs a non-empty ${field}`);
  }
  return value;
}

// Create an audit log. Options:
//   now: clock function returning milliseconds (injectable so
//     demos and tests control time; defaults to Date.now).
//   sensitiveFields: extra field-name fragments to mask.
export function createAuditLog({ now = Date.now, sensitiveFields = [] } = {}) {
  const fragments = [
    ...DEFAULT_SENSITIVE_FRAGMENTS,
    ...sensitiveFields.map((field) => String(field).toLowerCase()),
  ];
  const stored = [];

  // Append one entry. In a real system this write belongs in the
  // same database transaction as the change it describes, so the
  // change and its history commit together or not at all.
  function record({ actor, action, target, outcome, source, before, after, reason } = {}) {
    requireText(actor, "actor (who did it)");
    requireText(action, "action (what they tried to do)");
    requireText(target, "target (which record it touched)");
    if (!Object.values(OUTCOME).includes(outcome)) {
      throw new TypeError(
        `outcome must be one of ${Object.values(OUTCOME).join(", ")}`,
      );
    }
    const entry = {
      sequence: stored.length + 1,
      atMs: now(),
      actor,
      action,
      target,
      outcome,
      source: source ?? null,
      reason: reason ?? null,
      before: before === undefined ? null : redactSnapshot(before, fragments),
      after: after === undefined ? null : redactSnapshot(after, fragments),
      previousHash: stored.length ? stored[stored.length - 1].hash : GENESIS_HASH,
    };
    entry.hash = hashEntry(entry);
    stored.push(Object.freeze(entry));
    return { ...entry };
  }

  // Copies only. Handing out the stored objects would let a caller
  // edit history in place, which is the one thing this log exists
  // to prevent.
  function entries() {
    return stored.map((entry) => structuredClone(entry));
  }

  // Answer the investigator's questions directly: who, what action,
  // which target, which outcome. Any filter left out matches all.
  function query({ actor, action, target, outcome } = {}) {
    return entries().filter(
      (entry) =>
        (actor === undefined || entry.actor === actor) &&
        (action === undefined || entry.action === action) &&
        (target === undefined || entry.target === target) &&
        (outcome === undefined || entry.outcome === outcome),
    );
  }

  function verify() {
    return verifyEntries(stored);
  }

  // Entries older than the retention window, oldest first. This
  // reports; it does not delete. Disposal is its own process with
  // its own permission and its own record.
  function expiredEntries(retentionMs) {
    if (!Number.isFinite(retentionMs) || retentionMs < 0) {
      throw new TypeError("retentionMs must be a non-negative number");
    }
    const cutoff = now() - retentionMs;
    return entries().filter((entry) => entry.atMs < cutoff);
  }

  return Object.freeze({ record, entries, query, verify, expiredEntries });
}
