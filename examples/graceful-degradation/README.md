# Graceful Degradation

When part of a system fails, the whole product does not have to
fail with it. Yet that is what often happens. A recommendation
service slows down, and the checkout page waits for it. A search
index falls behind, and nobody can sign in. The feature that broke
was optional. The outage it caused was not.

Graceful degradation is deciding in advance what your product can
live without. You rank the work before the incident. The core
path, the thing the user came to do, gets protected first.
Everything else is allowed to get slower, simpler, or quieter for
a while.

Think of a hotel booking page. Rooms, prices, and payment are the
core. Personalized suggestions, live maps, and review photos are
nice to have. If the suggestion service is down, the page should
still book the room. Show a plain list, or show nothing in that
corner. A missing suggestion is a small loss. A failed booking is
the business.

## How it works

1. **Rank the sections.** Every part of a page or response is
   either core or optional, and that is decided on a calm day, in
   code, not improvised during an incident. A core section has no
   fallback, because there is no honest degraded version of the
   thing the user came to do. If it fails, the whole render fails
   and says which section did it.
2. **Give every optional section a fallback.** Cached data with an
   honest label, a simpler version of the section, or a plain note
   that one part is unavailable while the rest keeps working. A
   fallback chosen in advance is a design. A blank corner discovered
   in production is an accident.
3. **Bound the optional calls.** A timeout on an optional call
   should open the fallback, not hold the page hostage. The loader
   also receives an abort signal when its time runs out, so it can
   stop work nobody is waiting for.
4. **Shed in a chosen order.** As pressure rises, optional sections
   are skipped before they are even called, cheapest and least
   valuable first. Not starting optional work is what leaves room
   for the core requests. A manual switch does the same thing by
   hand during an incident, and core sections refuse that switch,
   because turning one off is taking the product down.
5. **Tell the truth while it happens.** Every degraded section is
   labelled with its reason, and cached content carries its age.
   Stale prices presented as live prices are worse than a note that
   says prices were updated a few minutes ago. A short, plain
   message teaches the user the product is coping. Silence teaches
   them it is broken.
6. **Report every degradation.** Each one fires a hook for metrics
   and alerts. A section that degrades quietly for a week is an
   outage nobody scheduled a fix for.

Degraded modes are extra code paths, and they rot if never
exercised. Test them the way this example's tests do: turn the
optional service off, raise the pressure, flip the switch, and
watch what the page does. The first real incident should not be
the first time the fallback runs.

Never degrade correctness. A stale review list with its age shown
is graceful. A stale price charged as if it were live is not.
Degradation trades freshness and richness, never truth.

This pattern works as a team with its neighbours in this
repository. A circuit breaker stops calling one failing dependency
for a while. A timeout bounds one call. Graceful degradation is
the product level plan that decides what the user sees while those
mechanisms do their work, and which parts of the product are
allowed to bend so the core does not break.

## This example

`graceful-degradation.js` exports `createPageComposer`,
`CoreSectionError`, and the `PRESSURE` levels. A composer takes
ranked sections, each with a `load` function and, for optional
sections, an optional `fallback` (a value, or a function receiving
the reason, the error, and the last good value with its age), a
`timeoutMs`, and a `shedAtPressure` level. Without a fallback, the
last good value is served and labelled with its cached age, or
`null` when there is none yet.

`render()` resolves with every section's status, the list of
degraded sections, and whether the page is complete. A core
failure rejects with `CoreSectionError` naming the section.
`setPressure()` sheds optional sections in their declared order,
`setEnabled()` is the manual switch, and `stats()` reports renders,
successes, and degradations by reason per section.

The configuration refuses contradictions instead of guessing: a
core section cannot declare a fallback or a shed level, a page
with no core section is rejected, and duplicate section names are
an error. Ranking only works if the ranking is unambiguous.

## Run it

```bash
node examples/graceful-degradation/demo.js
node --test
```

The demo is an illustrative simulation. Its inputs are stated in
the file: a map loader that answers after 80 ms against a 25 ms
timeout, and an injected clock advanced by five simulated minutes
so the cached reviews carry a visible age. The counts it prints
are the simulation's own output, not production measurements.

## About

Built by Jerathel Czerny, founder of Czerny Systems. More backend
concepts, and the work behind them, at https://www.czernysystems.com
