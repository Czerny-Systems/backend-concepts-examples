// Purpose: walk a column rename through expand, dual write, batched
// backfill, verify, read switch, and contract, showing the table shape at
// each phase and why old code keeps working throughout.

import { createMigration } from "./expand-contract.js";

// A users table whose "name" column is being renamed to "full_name".
const migration = createMigration({
  oldColumn: "name",
  newColumn: "full_name",
  rows: [
    { id: 1, name: "Ada Lovelace" },
    { id: 2, name: "Grace Hopper" },
    { id: 3, name: "Edsger Dijkstra" },
  ],
});
const show = (label) =>
  console.log(label.padEnd(28), migration.phase().padEnd(15), JSON.stringify(migration.rows()));

show("before anything:");
// Expand adds full_name as null. Old servers reading name see no change.
migration.expand();
show("after expand:");
// New code dual writes; a rename during the migration lands in both places.
migration.write(2, "Grace Murray Hopper");
migration.insert(4, "Barbara Liskov");
show("after dual writes:");
// Backfill copies the remaining old rows in small batches, not one lock.
let filled;
do {
  filled = migration.backfillBatch(1);
  show(`backfill batch (${filled} row):`);
} while (filled > 0);
// Verify proves both columns agree before reads trust the new one.
console.log("verify mismatches:", migration.verify());
migration.switchReads();
console.log("read id 2 from new column:", migration.read(2));
// If something looked wrong, reads could flip back with nothing lost.
migration.switchReadsBack();
console.log("read id 2 after flipping back:", migration.read(2));
migration.switchReads();
// Contract drops the old column last, once it has been quiet and verified.
migration.contract();
show("after contract:");
console.log("Renamed with old and new code both working the whole way through.");
