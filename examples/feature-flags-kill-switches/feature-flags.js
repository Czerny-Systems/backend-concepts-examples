// Purpose: feature flags used as kill switches. Deployed code stays
// in place while a runtime setting decides whether requests may use
// a feature, so a bad feature can be turned off in seconds instead
// of waiting for a rollback or a hotfix deploy.
//
// The design choices this example makes on purpose, before any
// incident can make them for you:
//   - Every flag has an owner, a kind, and a named safe default.
//   - The safe default is per flag. There is no universal answer:
//     recommendations fail off, fraud checks fail on.
//   - Flipping a production flag is a production change. Only named
//     actors may flip, every flip needs a reason, and every flip
//     lands in an audit log.
//   - Temporary release flags carry an expiry date. A flag past its
//     expiry is reported for removal instead of quietly becoming a
//     second product hiding inside the first.
//   - An unknown flag name throws. A typo must fail loud in testing,
//     never silently read as "off" in production.

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

// The flag kinds Pete Hodgson separates in "Feature Toggles (aka
// Feature Flags)" on martinfowler.com. Only "ops" flags are kill
// switches; the others have different lifetimes and defaults.
export const FLAG_KIND = Object.freeze({
  RELEASE: "release", // hides unfinished work, short lived
  EXPERIMENT: "experiment", // splits users for a test
  PERMISSION: "permission", // decides who may use something
  OPS: "ops", // lets operators disable a feature under real traffic
});

// What evaluation does when the flag source cannot be reached.
export const FALLBACK = Object.freeze({
  SAFE_DEFAULT: "safe-default", // use the flag's chosen safe value
  LAST_KNOWN: "last-known", // keep serving the last fetched value
});

// FNV-1a constants, used for stable rollout bucketing below.
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const BUCKET_COUNT = 100; // rollout percentages are whole percents

// ------------------------------------------------------------------
// Core logic
// ------------------------------------------------------------------

// Stable bucket in [0, 100) for a subject under one flag. The same
// subject always lands in the same bucket for the same flag, so
// raising a rollout percentage only ever adds subjects, it never
// moves someone who was already in back out.
export function bucketFor(flagName, subjectId) {
  const text = `${flagName}:${subjectId}`;
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash % BUCKET_COUNT;
}

function validateDefinition(definition) {
  if (!definition || typeof definition.name !== "string" || !definition.name) {
    throw new TypeError("every flag needs a non-empty name");
  }
  if (typeof definition.owner !== "string" || !definition.owner) {
    throw new TypeError(`flag "${definition.name}" needs an owner`);
  }
  if (!Object.values(FLAG_KIND).includes(definition.kind)) {
    throw new TypeError(
      `flag "${definition.name}" kind must be one of ${Object.values(FLAG_KIND).join(", ")}`,
    );
  }
  if (typeof definition.enabled !== "boolean") {
    throw new TypeError(`flag "${definition.name}" enabled must be a boolean`);
  }
  if (typeof definition.safeDefault !== "boolean") {
    throw new TypeError(
      `flag "${definition.name}" needs a boolean safeDefault: ` +
        "decide now what happens if the flag source is unreachable",
    );
  }
  const fallback = definition.fallback ?? FALLBACK.SAFE_DEFAULT;
  if (!Object.values(FALLBACK).includes(fallback)) {
    throw new TypeError(`flag "${definition.name}" has an unknown fallback`);
  }
  const rolloutPercent = definition.rolloutPercent ?? BUCKET_COUNT;
  if (
    !Number.isInteger(rolloutPercent) ||
    rolloutPercent < 0 ||
    rolloutPercent > BUCKET_COUNT
  ) {
    throw new TypeError(
      `flag "${definition.name}" rolloutPercent must be a whole percent`,
    );
  }
  if (
    definition.kind === FLAG_KIND.RELEASE &&
    typeof definition.expiresAtMs !== "number"
  ) {
    throw new TypeError(
      `release flag "${definition.name}" needs an expiresAtMs: ` +
        "temporary flags get an expiry date or they never leave",
    );
  }
  if (
    !Array.isArray(definition.allowedActors) ||
    definition.allowedActors.length === 0
  ) {
    throw new TypeError(
      `flag "${definition.name}" needs at least one allowed actor`,
    );
  }
  return { ...definition, fallback, rolloutPercent };
}

// Create a flag service over a fixed set of definitions.
//
// definitions: [{ name, owner, kind, enabled, safeDefault,
//   fallback?, rolloutPercent?, expiresAtMs?, allowedActors }]
// now: injected clock returning milliseconds, so expiry and audit
//   timestamps are testable without waiting.
// onUnavailable: called when a refresh fails, so the failure is
//   loud in logs and alerts instead of silent.
export function createFeatureFlags({ definitions, now = Date.now, onUnavailable } = {}) {
  if (!Array.isArray(definitions) || definitions.length === 0) {
    throw new TypeError("at least one flag definition is required");
  }
  const flags = new Map();
  for (const raw of definitions) {
    const definition = validateDefinition(raw);
    if (flags.has(definition.name)) {
      throw new TypeError(`duplicate flag "${definition.name}"`);
    }
    flags.set(definition.name, {
      definition,
      // The value requests currently see. Starts at the deployed
      // default and changes only through setEnabled or refresh.
      currentEnabled: definition.enabled,
      currentRolloutPercent: definition.rolloutPercent,
      lastKnownEnabled: definition.enabled,
      lastKnownRolloutPercent: definition.rolloutPercent,
    });
  }

  let sourceAvailable = true;
  const audit = [];

  function requireFlag(name) {
    const flag = flags.get(name);
    if (!flag) {
      throw new TypeError(
        `unknown flag "${name}": a typo must fail loud, not read as off`,
      );
    }
    return flag;
  }

  // Decide whether a request may use a feature. Returns the answer
  // plus where it came from, so callers and logs can tell a real
  // "off" from a fallback "off".
  function evaluate(name, subjectId) {
    const flag = requireFlag(name);
    const { definition } = flag;

    let enabled;
    let rolloutPercent;
    let source;
    if (sourceAvailable) {
      enabled = flag.currentEnabled;
      rolloutPercent = flag.currentRolloutPercent;
      source = "current";
    } else if (definition.fallback === FALLBACK.LAST_KNOWN) {
      enabled = flag.lastKnownEnabled;
      rolloutPercent = flag.lastKnownRolloutPercent;
      source = "last-known";
    } else {
      enabled = definition.safeDefault;
      rolloutPercent = BUCKET_COUNT;
      source = "safe-default";
    }

    if (!enabled) {
      return { name, enabled: false, source, reason: "flag is off" };
    }
    if (rolloutPercent < BUCKET_COUNT) {
      if (subjectId === undefined) {
        throw new TypeError(
          `flag "${name}" is rolling out at ${rolloutPercent}%: ` +
            "evaluation needs a subjectId to bucket",
        );
      }
      const bucket = bucketFor(name, subjectId);
      const inRollout = bucket < rolloutPercent;
      return {
        name,
        enabled: inRollout,
        source,
        bucket,
        reason: inRollout
          ? `bucket ${bucket} is inside the ${rolloutPercent}% rollout`
          : `bucket ${bucket} is outside the ${rolloutPercent}% rollout`,
      };
    }
    return { name, enabled: true, source, reason: "flag is on" };
  }

  function isEnabled(name, subjectId) {
    return evaluate(name, subjectId).enabled;
  }

  // Flip a flag. This is the kill switch move, so it is guarded
  // like a deploy: a named actor from the flag's allowed list, a
  // stated reason, and an audit entry with the old and new values.
  function setEnabled(name, enabled, { actor, reason } = {}) {
    const flag = requireFlag(name);
    if (typeof enabled !== "boolean") {
      throw new TypeError("enabled must be a boolean");
    }
    if (!flag.definition.allowedActors.includes(actor)) {
      throw new Error(
        `"${actor}" may not flip "${name}": allowed actors are ` +
          flag.definition.allowedActors.join(", "),
      );
    }
    if (typeof reason !== "string" || !reason.trim()) {
      throw new TypeError("flipping a production flag needs a reason");
    }
    const previous = flag.currentEnabled;
    flag.currentEnabled = enabled;
    flag.lastKnownEnabled = enabled;
    const entry = {
      flag: name,
      actor,
      reason: reason.trim(),
      previous,
      enabled,
      atMs: now(),
    };
    audit.push(entry);
    return { ...entry };
  }

  // Pull fresh values from the flag source (a config service, a
  // database row, an admin panel backend). The provider returns a
  // map of flag name to { enabled, rolloutPercent? }. If it throws,
  // the source is marked unavailable and evaluation falls back per
  // flag until a refresh succeeds again. Unknown names from the
  // provider are ignored and reported, never invented locally.
  async function refresh(provider) {
    let values;
    try {
      values = await provider();
    } catch (error) {
      sourceAvailable = false;
      if (onUnavailable) onUnavailable(error);
      return { ok: false, error: error.message };
    }
    const ignored = [];
    for (const [name, value] of Object.entries(values ?? {})) {
      const flag = flags.get(name);
      if (!flag) {
        ignored.push(name);
        continue;
      }
      if (typeof value?.enabled === "boolean") {
        flag.currentEnabled = value.enabled;
        flag.lastKnownEnabled = value.enabled;
      }
      if (
        Number.isInteger(value?.rolloutPercent) &&
        value.rolloutPercent >= 0 &&
        value.rolloutPercent <= BUCKET_COUNT
      ) {
        flag.currentRolloutPercent = value.rolloutPercent;
        flag.lastKnownRolloutPercent = value.rolloutPercent;
      }
    }
    sourceAvailable = true;
    return { ok: true, ignored };
  }

  // Temporary flags past their expiry date, oldest first. These are
  // removal work, not emergencies, but they should be visible
  // before they fossilize.
  function expiredFlags() {
    const atMs = now();
    return [...flags.values()]
      .filter(
        ({ definition }) =>
          typeof definition.expiresAtMs === "number" &&
          definition.expiresAtMs <= atMs,
      )
      .map(({ definition }) => ({
        name: definition.name,
        owner: definition.owner,
        kind: definition.kind,
        expiresAtMs: definition.expiresAtMs,
        overdueMs: atMs - definition.expiresAtMs,
      }))
      .sort((a, b) => a.expiresAtMs - b.expiresAtMs);
  }

  function auditLog() {
    return audit.map((entry) => ({ ...entry }));
  }

  function describe() {
    return [...flags.values()].map(({ definition, currentEnabled }) => ({
      name: definition.name,
      owner: definition.owner,
      kind: definition.kind,
      enabled: currentEnabled,
      safeDefault: definition.safeDefault,
      fallback: definition.fallback,
    }));
  }

  return { evaluate, isEnabled, setEnabled, refresh, expiredFlags, auditLog, describe };
}
