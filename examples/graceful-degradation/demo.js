// Purpose: show a hotel booking page that keeps booking rooms while
// its optional sections fail, get switched off, and get shed under
// pressure, and that fails honestly when the core itself breaks.
//
// Everything below is an illustrative simulation with its inputs
// stated where they are used. The counts printed are this
// simulation's own output, not production measurements.

import {
  createPageComposer,
  CoreSectionError,
  PRESSURE,
} from "./graceful-degradation.js";

// Simulation inputs: the map loader answers after 80 ms but is only
// allowed 25 ms, so it times out. The clock is injected and advanced
// by hand so the cached reviews age by a stated amount.
const MAP_TIMEOUT_MS = 25;
const MAP_ANSWER_MS = 80;
const CACHE_AGE_MS = 5 * 60 * 1000;

const clock = { ms: 0 };
const degradations = [];

// Switches the demo flips between renders to act out each scenario.
const health = {
  rooms: true,
  suggestions: true,
  reviews: true,
};

let optionalCallsAttempted = 0;
const page = createPageComposer({
  now: () => clock.ms,
  onDegraded: ({ name, reason }) => degradations.push(`${name} (${reason})`),
  sections: [
    {
      // The core: rooms, prices, and the booking itself. No fallback
      // exists for this, by design.
      name: "rooms",
      core: true,
      load: async () => {
        if (!health.rooms) throw new Error("room inventory unavailable");
        return "3 rooms available, prices live";
      },
    },
    {
      // Nice to have, and the first thing shed when pressure rises.
      name: "suggestions",
      shedAtPressure: PRESSURE.ELEVATED,
      load: async () => {
        optionalCallsAttempted += 1;
        if (!health.suggestions) {
          throw new Error("recommendation service unavailable");
        }
        return "personalized suggestions";
      },
      fallback: "plain list of popular rooms (suggestions unavailable)",
    },
    {
      // Reviews degrade to the last good copy, labelled with its
      // age, instead of vanishing or pretending to be fresh.
      name: "reviews",
      shedAtPressure: PRESSURE.SEVERE,
      load: async () => {
        optionalCallsAttempted += 1;
        if (!health.reviews) throw new Error("review service unavailable");
        return "guest reviews, updated just now";
      },
    },
    {
      // A slow optional call gets a timeout, so it cannot hold the
      // booking page hostage while it thinks.
      name: "map",
      timeoutMs: MAP_TIMEOUT_MS,
      load: async () => {
        optionalCallsAttempted += 1;
        await new Promise((resolve) => setTimeout(resolve, MAP_ANSWER_MS));
        return "live map";
      },
      fallback: "static address block (map unavailable)",
    },
  ],
});

function show(label, result) {
  console.log(label);
  for (const [name, section] of Object.entries(result.sections)) {
    const labelText =
      section.status === "ok"
        ? "ok"
        : `degraded, ${section.reason}` +
          (section.cachedAgeMs !== undefined
            ? `, cached ${section.cachedAgeMs / 1000} seconds ago`
            : "");
    console.log(`  ${name}: ${section.value} [${labelText}]`);
  }
  console.log(
    `  complete: ${result.complete}` +
      (result.degraded.length
        ? `, degraded sections: ${result.degraded.join(", ")}`
        : ""),
  );
}

// 1. Healthy, except the map is slower than its timeout allows. The
// page still renders, with the map honestly replaced.
show("Healthy day, slow map:", await page.render());

// 2. The suggestion and review services go down. Five simulated
// minutes pass, so the cached reviews carry a visible age.
health.suggestions = false;
health.reviews = false;
clock.ms += CACHE_AGE_MS;
show("\nSuggestion and review services down:", await page.render());

// 3. Pressure rises. Suggestions are shed before they are even
// called, then reviews too at severe pressure. Rooms keep working.
health.suggestions = true;
health.reviews = true;
const callsBeforeShedding = optionalCallsAttempted;
page.setPressure(PRESSURE.SEVERE);
show("\nSevere pressure, extras shed:", await page.render());
console.log(
  `  optional calls attempted while shedding: ` +
    `${optionalCallsAttempted - callsBeforeShedding} ` +
    `(only the map, which declares no shed level)`,
);
page.setPressure(PRESSURE.NORMAL);

// 4. A human flips the manual switch during an incident. The
// section goes dark without being called, and comes back the same
// way. Core sections refuse this switch entirely.
page.setEnabled("suggestions", false);
show("\nSuggestions switched off by hand:", await page.render());
page.setEnabled("suggestions", true);
try {
  page.setEnabled("rooms", false);
} catch (error) {
  console.log(`  switching off the core is refused: ${error.message}`);
}

// 5. The core itself breaks. There is no degraded version of
// booking a room that cannot be priced, so the render fails and
// says which section did it.
health.rooms = false;
try {
  await page.render();
  console.log("\nCore failure: rendered anyway, which would be a lie");
} catch (error) {
  const detail =
    error instanceof CoreSectionError
      ? `core section "${error.sectionName}" failed, page not rendered`
      : error.message;
  console.log(`\nCore failure: ${detail}`);
}

console.log(`\nDegradations reported for metrics and alerts:`);
console.log(`  ${degradations.join(", ")}`);
console.log("Section stats:");
for (const [name, stats] of Object.entries(page.stats())) {
  console.log(
    `  ${name}: ${stats.successes}/${stats.renders} ok, ` +
      `degraded ${JSON.stringify(stats.degradedByReason)}`,
  );
}
