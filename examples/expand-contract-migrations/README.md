# Expand and Contract Migrations

Renaming a database column sounds like a five minute job. Change the
column, deploy the code, done. Then the deploy takes ten minutes, old and
new code run side by side, and for those ten minutes half your servers are
writing to a column that no longer exists. The migration was not wrong.
The timing was.

Expand and contract fixes the timing. Instead of changing a schema in one
step, you change it in small steps that old and new code can both live
with, so the database and the application are never forced to change at
the exact same moment. In a real system, they never do.

## The steps

1. **Expand.** Add the new column, table, or index, but remove nothing.
   Old code keeps working because nothing it depends on has moved. If the
   deploy goes wrong here, roll the code back and the extra column just
   sits there, harmless.
2. **Dual write.** New code writes to both the old place and the new
   place, so either reader sees the truth while both versions run.
3. **Backfill.** Copy existing data into the new shape in small batches,
   not one giant update that locks the table. Dual writes keep new rows
   correct while the backfill runs, and re-running a batch is harmless.
4. **Verify.** Count the rows and compare the values. Prove the new shape
   matches the old one before anyone trusts it.
5. **Switch reads.** New code reads from the new column while still
   writing to both. If something looks wrong, flip the reads back and
   nothing is lost, because the old column never stopped being updated.
   This is the step most teams skip, and it is the step that makes the
   whole change reversible.
6. **Contract.** Once every server runs the new code and the old column
   has been quiet for a while, stop writing to it, then drop it in its
   own small migration. Dropping is the one step you cannot undo, so it
   happens when you are sure, not when you are hopeful.

The same pattern handles renames, type changes, and splitting one table
into two. Indexes deserve the same respect: build them concurrently where
your database supports it, so the table keeps serving traffic while the
index builds. Slow and safe beats fast and down.

## This example

`expand-contract.js` models the sequence as an explicit state machine
over an in-memory table renaming `name` to `full_name`. The machine
refuses to skip ahead: you cannot verify before backfilling, switch reads
before verifying, or contract before reads have switched. It also models
the escape hatch, switching reads back, which is safe only because dual
writes never stopped.

## Run it

```bash
node examples/expand-contract-migrations/demo.js
node --test
```

The demo prints the table shape at every phase, including a dual-written
update and insert mid-migration and a one-row-at-a-time backfill. The
tests cover the full happy path, out-of-order steps being rejected, dual
writes keeping both columns in agreement, batched backfill progress, and
flipping reads back without losing data.

More from Czerny Systems: https://www.czernysystems.com
