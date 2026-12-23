// Purpose: expand and contract migrations. Renaming a column in one step
// breaks every old server still running during a deploy. This example
// models the safe sequence as an explicit state machine over an in-memory
// table: expand (add the new column), dual write, backfill in batches,
// verify, switch reads, then contract (drop the old column). Each step is
// reversible until the last one, and the machine refuses to skip ahead.

// ----- Constants -----
// The migration phases, in the only order that keeps old and new code
// working side by side. Contract is last because dropping is irreversible.
export const PHASES = Object.freeze([
  "initial",
  "expanded",
  "backfilled",
  "verified",
  "reads-switched",
  "contracted",
]);

// ----- Core Logic -----
// Creates a table whose rows start with only the old column, plus the
// migration controls for renaming oldColumn to newColumn. Rows are plain
// objects so the shape change is visible at every phase.
export function createMigration({ oldColumn, newColumn, rows = [] } = {}) {
  // A rename needs two distinct, non-empty column names.
  if (typeof oldColumn !== "string" || oldColumn.length === 0) {
    throw new TypeError("oldColumn must be a non-empty string");
  }
  if (typeof newColumn !== "string" || newColumn.length === 0) {
    throw new TypeError("newColumn must be a non-empty string");
  }
  if (oldColumn === newColumn) {
    throw new TypeError("oldColumn and newColumn must differ");
  }
  // Copy rows so callers cannot mutate the table behind the migration.
  const table = rows.map((row) => ({ ...row }));
  // The current phase; transitions only move one step forward, except
  // switching reads back, which is the planned escape hatch.
  let phase = "initial";
  // Guards a transition: the migration may only run a step from the phase
  // that step expects, so nobody contracts before verifying.
  function requirePhase(expected, step) {
    if (phase !== expected) {
      throw new Error(`cannot ${step} from phase "${phase}"; expected "${expected}"`);
    }
  }
  return {
    // Reads the current phase, for logging and deploy checks.
    phase: () => phase,
    // Returns a snapshot copy of the table for inspection.
    rows: () => table.map((row) => ({ ...row })),
    // Step 1, expand: add the new column as null everywhere. Nothing old
    // code depends on has moved, so old servers keep working untouched.
    expand() {
      requirePhase("initial", "expand");
      for (const row of table) row[newColumn] = null;
      phase = "expanded";
    },
    // Writes a value the way the currently deployed code would. Before
    // expand, only the old column exists. After expand, new code dual
    // writes both columns so either reader sees the truth. After contract,
    // only the new column remains.
    write(id, value) {
      const row = table.find((candidate) => candidate.id === id);
      if (!row) throw new Error(`no row with id ${id}`);
      if (phase !== "contracted") row[oldColumn] = value;
      if (phase !== "initial") row[newColumn] = value;
    },
    // Inserts a row the way current code would, honouring dual writes.
    insert(id, value) {
      if (table.some((row) => row.id === id)) throw new Error(`duplicate id ${id}`);
      const row = { id };
      if (phase !== "contracted") row[oldColumn] = value;
      if (phase !== "initial") row[newColumn] = value;
      table.push(row);
    },
    // Step 2, backfill: copy old values into the new column in small
    // batches instead of one giant update. Returns how many rows this
    // batch filled; call until it returns zero. Rows already dual written
    // are skipped, so re-running a batch is harmless.
    backfillBatch(batchSize) {
      if (phase !== "expanded" && phase !== "backfilled") {
        throw new Error(`cannot backfill from phase "${phase}"`);
      }
      if (!Number.isInteger(batchSize) || batchSize <= 0) {
        throw new TypeError("batchSize must be a positive integer");
      }
      let filled = 0;
      for (const row of table) {
        if (filled >= batchSize) break;
        if (row[newColumn] === null) {
          row[newColumn] = row[oldColumn];
          filled += 1;
        }
      }
      // Backfill is complete only when no nulls remain in the new column.
      if (table.every((row) => row[newColumn] !== null)) phase = "backfilled";
      return filled;
    },
    // Step 3, verify: prove the new column matches the old one for every
    // row before anyone trusts it. Returns the mismatching row ids.
    verify() {
      requirePhase("backfilled", "verify");
      const mismatches = table
        .filter((row) => row[newColumn] !== row[oldColumn])
        .map((row) => row.id);
      if (mismatches.length === 0) phase = "verified";
      return mismatches;
    },
    // Reads a value from whichever column readers currently trust: the old
    // one until reads switch, the new one after. Dual writes mean both
    // agree, which is what makes switching (and switching back) safe.
    read(id) {
      const row = table.find((candidate) => candidate.id === id);
      if (!row) throw new Error(`no row with id ${id}`);
      const trusted = phase === "reads-switched" || phase === "contracted"
        ? newColumn
        : oldColumn;
      return row[trusted];
    },
    // Step 4, switch reads to the new column while dual writes continue.
    switchReads() {
      requirePhase("verified", "switch reads");
      phase = "reads-switched";
    },
    // The escape hatch: if the new column looks wrong after switching,
    // flip reads back. Nothing is lost because the old column never
    // stopped being updated.
    switchReadsBack() {
      requirePhase("reads-switched", "switch reads back");
      phase = "verified";
    },
    // Step 5, contract: drop the old column. This is the one irreversible
    // step, so it only runs after reads have switched and held.
    contract() {
      requirePhase("reads-switched", "contract");
      for (const row of table) delete row[oldColumn];
      phase = "contracted";
    },
  };
}
