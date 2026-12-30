// Purpose: compose one page or response from ranked sections, so a
// failing optional section degrades honestly instead of taking the
// core work down with it. Core sections must succeed or the whole
// render fails. Optional sections carry a fallback decided in
// advance, can be switched off by hand, and can be shed in a chosen
// order as pressure rises. Every degraded section is labelled with
// the reason, so stale or missing content is never passed off as
// live content.

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

// Pressure is a small ordered scale the caller sets from its own
// signals (queue depth, error rate, a manual switch). Sections shed
// at a named level instead of a magic number appearing in logic.
export const PRESSURE = Object.freeze({
  NORMAL: 0,
  ELEVATED: 1,
  SEVERE: 2,
});

const VALID_PRESSURE_LEVELS = new Set(Object.values(PRESSURE));

// ------------------------------------------------------------------
// Types / errors
// ------------------------------------------------------------------

// Raised when a core section fails. There is no fallback for the
// thing the user came to do, so the render fails honestly and names
// the section that broke it.
export class CoreSectionError extends Error {
  constructor(sectionName, cause) {
    super(`core section "${sectionName}" failed: ${cause.message}`);
    this.name = "CoreSectionError";
    this.sectionName = sectionName;
    this.cause = cause;
  }
}

// Internal marker so a timeout is reported as its own reason rather
// than as a generic error from the dependency.
class SectionTimeoutError extends Error {
  constructor(sectionName, timeoutMs) {
    super(`section "${sectionName}" did not answer within ${timeoutMs} ms`);
    this.name = "SectionTimeoutError";
  }
}

// ------------------------------------------------------------------
// Validation helpers
// ------------------------------------------------------------------

function requireSection(section, index) {
  if (section === null || typeof section !== "object") {
    throw new TypeError(`sections[${index}] must be an object`);
  }
  const { name, core, load, fallback, timeoutMs, shedAtPressure } = section;
  if (typeof name !== "string" || name.trim() === "") {
    throw new TypeError(`sections[${index}].name must be a non-empty string`);
  }
  if (typeof load !== "function") {
    throw new TypeError(`section "${name}" needs a load function`);
  }
  if (core !== undefined && typeof core !== "boolean") {
    throw new TypeError(`section "${name}".core must be a boolean`);
  }
  if (
    timeoutMs !== undefined &&
    (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
  ) {
    throw new TypeError(`section "${name}".timeoutMs must be positive`);
  }
  if (
    shedAtPressure !== undefined &&
    !VALID_PRESSURE_LEVELS.has(shedAtPressure)
  ) {
    throw new TypeError(
      `section "${name}".shedAtPressure must be a PRESSURE level`,
    );
  }
  if (core === true && shedAtPressure !== undefined) {
    // A core section that can be shed is not core. Refuse the
    // contradiction instead of silently picking one meaning.
    throw new TypeError(
      `core section "${name}" cannot declare shedAtPressure`,
    );
  }
  if (core === true && fallback !== undefined) {
    throw new TypeError(`core section "${name}" cannot declare a fallback`);
  }
  return {
    name,
    core: core === true,
    load,
    fallback,
    timeoutMs,
    shedAtPressure,
  };
}

// ------------------------------------------------------------------
// Core logic
// ------------------------------------------------------------------

/**
 * Create a composer for one page or response.
 *
 * Each section is `{ name, core, load, fallback, timeoutMs,
 * shedAtPressure }`:
 * - `load(signal)` returns the live value. The AbortSignal fires
 *   when the section's timeout passes, so a cooperative loader can
 *   stop work nobody is waiting for.
 * - `fallback` is the optional section's pre-decided degraded value,
 *   or a function receiving `{ reason, error, cachedValue,
 *   cachedAgeMs }`. Without a fallback, the last good value is
 *   served and labelled, or `null` when there is none yet.
 * - `shedAtPressure` is the PRESSURE level at which the section is
 *   skipped without calling `load` at all.
 *
 * `now` is injectable so cached ages are testable. `onDegraded`
 * receives every degradation, which is where metrics and alerts go:
 * a degraded section nobody hears about is a silent outage in one
 * corner of the page.
 */
export function createPageComposer({
  sections,
  now = Date.now,
  onDegraded = undefined,
} = {}) {
  if (!Array.isArray(sections) || sections.length === 0) {
    throw new TypeError("sections must be a non-empty array");
  }
  if (typeof now !== "function") {
    throw new TypeError("now must be a function");
  }
  if (onDegraded !== undefined && typeof onDegraded !== "function") {
    throw new TypeError("onDegraded must be a function");
  }

  const definitions = sections.map(requireSection);
  const seenNames = new Set();
  for (const definition of definitions) {
    if (seenNames.has(definition.name)) {
      throw new TypeError(`duplicate section name "${definition.name}"`);
    }
    seenNames.add(definition.name);
  }
  if (!definitions.some((definition) => definition.core)) {
    // With no core, every failure degrades and the page can quietly
    // become empty. Ranking means naming what must not bend.
    throw new TypeError("at least one section must be core");
  }

  // Per-section runtime state: the manual switch, the last good
  // value for an honest cached fallback, and counters for stats().
  const state = new Map(
    definitions.map((definition) => [
      definition.name,
      {
        definition,
        enabled: true,
        cachedValue: undefined,
        cachedAtMs: undefined,
        renders: 0,
        successes: 0,
        degradedByReason: {},
        lastDegradedAtMs: undefined,
      },
    ]),
  );

  let pressure = PRESSURE.NORMAL;

  function sectionState(name) {
    const entry = state.get(name);
    if (!entry) {
      throw new TypeError(`unknown section "${name}"`);
    }
    return entry;
  }

  // Run one loader under its timeout. A loader that ignores the
  // abort signal may still finish later; its late result is dropped
  // here, because the page has already answered without it.
  async function loadWithTimeout(definition) {
    if (definition.timeoutMs === undefined) {
      return definition.load(new AbortController().signal);
    }
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new SectionTimeoutError(definition.name, definition.timeoutMs));
      }, definition.timeoutMs);
    });
    try {
      return await Promise.race([definition.load(controller.signal), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Build the degraded result for an optional section and record it.
  // The reason and the cached age travel with the value, so the
  // caller can label it instead of pretending nothing happened.
  function degrade(entry, reason, error) {
    const { definition } = entry;
    const cachedAgeMs =
      entry.cachedAtMs === undefined ? undefined : now() - entry.cachedAtMs;
    let value;
    if (typeof definition.fallback === "function") {
      value = definition.fallback({
        reason,
        error,
        cachedValue: entry.cachedValue,
        cachedAgeMs,
      });
    } else if (definition.fallback !== undefined) {
      value = definition.fallback;
    } else {
      value = entry.cachedValue === undefined ? null : entry.cachedValue;
    }
    entry.degradedByReason[reason] =
      (entry.degradedByReason[reason] ?? 0) + 1;
    entry.lastDegradedAtMs = now();
    const result = {
      status: "degraded",
      value,
      reason,
      ...(error ? { errorMessage: error.message } : {}),
      ...(cachedAgeMs !== undefined && definition.fallback === undefined
        ? { cachedAgeMs }
        : {}),
    };
    if (onDegraded) {
      onDegraded({ name: definition.name, reason, error });
    }
    return result;
  }

  async function renderSection(entry) {
    const { definition } = entry;
    entry.renders += 1;

    if (!definition.core && !entry.enabled) {
      return degrade(entry, "disabled", undefined);
    }
    if (
      !definition.core &&
      definition.shedAtPressure !== undefined &&
      pressure >= definition.shedAtPressure
    ) {
      // Shed before calling: under pressure, not starting optional
      // work is what leaves room for the core requests.
      return degrade(entry, "shed", undefined);
    }

    try {
      const value = await loadWithTimeout(definition);
      entry.successes += 1;
      entry.cachedValue = value;
      entry.cachedAtMs = now();
      return { status: "ok", value };
    } catch (error) {
      if (definition.core) {
        throw new CoreSectionError(definition.name, error);
      }
      const reason =
        error instanceof SectionTimeoutError ? "timeout" : "error";
      return degrade(entry, reason, error);
    }
  }

  return {
    /**
     * Render every section. Optional failures degrade in place;
     * a core failure rejects the whole render. The result names
     * every degraded section so the caller can say so plainly.
     */
    async render() {
      const entries = definitions.map((definition) =>
        state.get(definition.name),
      );
      const results = await Promise.all(entries.map(renderSection));
      const sectionsOut = {};
      const degraded = [];
      entries.forEach((entry, index) => {
        sectionsOut[entry.definition.name] = results[index];
        if (results[index].status === "degraded") {
          degraded.push(entry.definition.name);
        }
      });
      return {
        complete: degraded.length === 0,
        degraded,
        pressure,
        sections: sectionsOut,
      };
    },

    // The manual switch, for the incident where a human decides an
    // optional feature goes dark now. Core sections refuse: turning
    // one off is taking the product down, and that should be said
    // out loud somewhere else, not slipped through a toggle.
    setEnabled(name, enabled) {
      const entry = sectionState(name);
      if (typeof enabled !== "boolean") {
        throw new TypeError("enabled must be a boolean");
      }
      if (entry.definition.core) {
        throw new TypeError(`core section "${name}" cannot be disabled`);
      }
      entry.enabled = enabled;
    },

    isEnabled(name) {
      return sectionState(name).enabled;
    },

    // Set the pressure level from the caller's own signals. Raising
    // it sheds optional sections in the order they declared; core
    // sections are never shed.
    setPressure(level) {
      if (!VALID_PRESSURE_LEVELS.has(level)) {
        throw new TypeError("pressure must be a PRESSURE level");
      }
      pressure = level;
    },

    pressure() {
      return pressure;
    },

    // Counters per section, copied so callers cannot mutate the
    // composer's own record.
    stats() {
      const out = {};
      for (const [name, entry] of state) {
        out[name] = {
          core: entry.definition.core,
          enabled: entry.enabled,
          renders: entry.renders,
          successes: entry.successes,
          degradedByReason: { ...entry.degradedByReason },
          lastDegradedAtMs: entry.lastDegradedAtMs,
        };
      }
      return out;
    },
  };
}
