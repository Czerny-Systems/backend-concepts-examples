# Feature Flags as Kill Switches

When a new feature starts hurting production, the fastest fix is
often not a new release. A rollback takes time, and a hotfix must
be built and deployed while users still hit the bad path. If the
feature was built behind a switch, you can turn it off first and
investigate second.

That switch is a feature flag used as a kill switch. The code for
the feature is already deployed. A runtime setting decides whether
requests may use it. Flip the setting, and the next requests take
the safe path. No new build has to travel through the pipeline
before the bleeding stops.

Not every flag deserves that job. Pete Hodgson, in
[Feature Toggles (aka Feature Flags)](https://www.martinfowler.com/articles/feature-toggles.html)
on Martin Fowler's site, separates flags by purpose. Release flags
hide unfinished work for a short time. Experiment flags split users
for a test, and permission flags decide who may use something. Ops
flags exist so operators can disable or degrade a feature quickly
under real traffic. Those are the kill switches.

## How it works

1. **Name the flag for what it controls, and give it an owner.**
   This example refuses a flag with no owner, because a switch
   nobody owns is a switch nobody dares to flip.
2. **Build and test the off path before release.** Turning off
   live recommendations should leave booking working, with a plain
   list where the recommendations were. The off path is real code,
   exercised by the tests, not a blank screen discovered during an
   incident.
3. **Choose the default before the outage chooses for you.** Ask
   what happens if the flag source cannot be reached. In the demo,
   recommendations fail off because they are optional, and fraud
   checks fail on because disabling them quietly would be the
   dangerous outcome. There is no universal default, only the
   choice made on purpose per flag. A flag may instead keep serving
   its last known value, when that is the safer answer.
4. **Roll out gradually, and let the switch override the rollout.**
   A release flag at 25 percent buckets each guest deterministically,
   so the same guest always gets the same answer and raising the
   percentage only ever adds guests. Flipping the flag off stops it
   for everyone at once, rollout or not.
5. **Protect the switch itself.** Changing a production flag is a
   production change. Only named actors may flip one, every flip
   needs a reason, and every flip lands in an audit log with the
   old value, the new value, and the time. The speed is the point.
   The audit trail is how that speed does not become a mystery.
6. **Expire temporary flags.** A release flag that stays for a year
   becomes a second product hiding inside the first, and every flag
   adds paths to test. Here, release flags must carry an expiry
   date, and expired flags are reported for removal, oldest first.
   Keep permanent kill switches only where the risk is permanent,
   and exercise them so you know they still work.
7. **Fail loud on typos.** Evaluating an unknown flag name throws.
   A misspelled flag that silently reads as "off" can disable a
   protection nobody meant to touch.

A kill switch is not a substitute for fixing the bug, and it cannot
undo data the bad feature already wrote. What it buys is time:
users stop hitting the bad path while the team fixes the cause
without a deploy clock ticking.

## Run it

```bash
node examples/feature-flags-kill-switches/demo.js
node --test
```

The demo is an illustrative simulation with its inputs stated in
the code: a hotel site, a recommendations feature overloading the
database, a flag source outage, and a clock advanced by hand so
flag expiry is visible. Its output is the simulation's own, not a
production measurement.

## About

Built by Jerathel Czerny, founder of Czerny Systems. More backend
concepts, explained plainly, at https://www.czernysystems.com
