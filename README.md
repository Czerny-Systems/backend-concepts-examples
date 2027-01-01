# Backend Concepts Examples

Runnable code examples for the daily backend engineering articles published by
[Czerny Systems](https://www.czernysystems.com). Each example is small, tested,
and dependency free, so you can read the idea in minutes and run it with nothing
but Node.js.

## Examples

| Concept | What it shows | Run |
| --- | --- | --- |
| [Idempotency](examples/idempotency/) | Safe retries with idempotency keys, so a repeated request never charges twice | `node examples/idempotency/demo.js` |
| [Transactional Outbox](examples/transactional-outbox/) | Writing state and events atomically, then relaying events reliably | `node examples/transactional-outbox/demo.js` |
| [Backpressure](examples/backpressure/) | A bounded queue that slows producers instead of falling over | `node examples/backpressure/demo.js` |
| [Connection Pooling](examples/connection-pooling/) | Reusing a fixed pool of expensive connections under load | `node examples/connection-pooling/demo.js` |
| [Cursor Pagination](examples/cursor-pagination/) | Stable paging through changing data without offsets drifting | `node examples/cursor-pagination/demo.js` |
| [Clock Skew](examples/clock-skew/) | Why wall clocks disagree, and how logical timestamps keep order | `node examples/clock-skew/demo.js` |
| [Expand and Contract Migrations](examples/expand-contract-migrations/) | Renaming a column in safe steps old and new code both survive | `node examples/expand-contract-migrations/demo.js` |
| [Retry Jitter](examples/retry-jitter/) | Spreading retries out so clients stop storming a recovering service in step | `node examples/retry-jitter/demo.js` |
| [Cache Stampede](examples/cache-stampede/) | One expired key, a thousand rebuilds, and the defences that stop the herd | `node examples/cache-stampede/demo.js` |
| [Dead Letter Queues](examples/dead-letter-queues/) | Poison messages set aside intact after a retry limit, then replayed after the fix | `node examples/dead-letter-queues/demo.js` |
| [Fencing Tokens](examples/fencing-tokens/) | A stale lock owner wakes up and writes, and the resource refuses its older token | `node examples/fencing-tokens/demo.js` |
| [Timeouts and Time Budgets](examples/timeouts-time-budgets/) | One shared budget every hop and retry spends from, so late work stops instead of piling up | `node examples/timeouts-time-budgets/demo.js` |
| [Circuit Breakers](examples/circuit-breakers/) | Stop calling a failing dependency, fail fast with a fallback, then test recovery with trial requests | `node examples/circuit-breakers/demo.js` |
| [Graceful Degradation](examples/graceful-degradation/) | Protect the core, let the extras bend: ranked sections, honest fallbacks, shedding under pressure | `node examples/graceful-degradation/demo.js` |
| [Feature Flags as Kill Switches](examples/feature-flags-kill-switches/) | Turn a bad feature off without a deploy: per-flag safe defaults, guarded flips, audit log, expiring release flags | `node examples/feature-flags-kill-switches/demo.js` |
| [Audit Logs](examples/audit-logs/) | Who changed what, from what, to what: append-only hash-chained entries, refused attempts recorded, secrets masked | `node examples/audit-logs/demo.js` |

## Run the tests

```bash
node --test
```

Every example ships with tests. No dependencies to install.

## About

Built by Jerathel Czerny, founder of Czerny Systems, a software engineering
firm in Derry, New Hampshire building custom web applications, mobile apps,
cloud architecture, and API integrations.

- Website: https://www.czernysystems.com
- LinkedIn: https://www.linkedin.com/company/czerny-systems
- GitHub: https://github.com/Czerny-Systems

New examples land with each daily article. Star the repo to follow along.
