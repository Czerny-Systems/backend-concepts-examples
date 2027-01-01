# Audit Logs

When something important changes in production, the first question
is rarely what the value is now. It is who changed it, what it was
before, and when the change happened. If nobody can answer, the
team is guessing during the exact moment it needs evidence.

That answer belongs in an audit log: a protected record of actions
that matter. Who did what, to which record, when, from where, and
whether it succeeded. It is not the same as an application log.
Application logs help engineers debug. Audit logs help a business
prove what happened.

## How it works

1. **Record who, what, where, when, and the outcome.** The OWASP
   [Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)
   says application logs must record when, where, who, and what
   for each event. For an audit entry, add the target, the
   outcome, and the before and after values when a change matters.
   This example refuses an entry with no actor, action, or target,
   because an entry that cannot answer those questions is not
   evidence.
2. **Record refused attempts too.** A failed or denied attempt to
   change a price or grant access can matter as much as a
   successful one. Here, outcomes are `success`, `failure`, and
   `denied`, so "the system worked and said no" stays distinct
   from "the system broke".
3. **Write the entry with the change.** In a real system, the
   audit write belongs in the same database transaction as the
   change it describes. If the price updates but the audit write
   fails, you have a change with no history. If the entry is
   written but the change rolls back, you have history for
   something that never happened. One transaction keeps them
   honest together.
4. **Make the store append only.** The application can add entries
   but cannot update or delete them, and reading the log gets its
   own permission, separate from editing business records. This
   example exposes no update or delete, and callers only receive
   copies, so history cannot be edited in place through the API.
   Copy entries somewhere the application cannot rewrite, because
   a log kept only beside the data can disappear with the data.
5. **Chain the entries.** Each entry carries a SHA-256 hash of its
   contents and the hash of the entry before it. Change an old
   entry and its fingerprint changes, so the chain no longer
   matches and verification names the first broken entry. That
   does not make tampering impossible. It makes tampering
   visible, which is the point, and it only holds if the chain is
   actually verified and a copy or anchor sits outside the reach
   of whoever could rewrite the whole log.
6. **Keep secrets out.** Passwords, tokens, card numbers, and
   private data do not belong in a log that may be copied,
   retained, and read during an investigation. Record that a
   password was reset, not the password. This example masks
   fields named like passwords, tokens, or card numbers at any
   depth before storage, and callers can add their own sensitive
   field names.
7. **Decide retention before the log grows.** NIST SP 800-92,
   [Guide to Computer Security Log Management](https://csrc.nist.gov/pubs/sp/800/92/final),
   treats generation, storage, access, and disposal as one
   process. An audit log nobody can search is a warehouse with no
   doors. One kept forever with no rule is a liability. Here,
   entries past a retention window are reported for a separate
   disposal process instead of being deleted as a side effect of
   writing new entries.

Audit entries add write cost and storage, and before and after
values can leak sensitive data if they are not masked. Not every
debug event belongs in an audit log. Audit the actions a business
may need to prove, then build the memory before you need it. When
a customer asks who approved that refund, the answer should be a
query, not a meeting.

## Run it

```bash
node examples/audit-logs/demo.js
node --test
```

The demo is an illustrative simulation with its inputs stated in
the code: a hotel refund, a denied rate change, a password reset,
an edited copy of the log, and a clock advanced by hand so
retention is visible. Its output is the simulation's own, not a
production measurement.

## About

Built by Jerathel Czerny, founder of Czerny Systems. More backend
concepts, explained plainly, at https://www.czernysystems.com
