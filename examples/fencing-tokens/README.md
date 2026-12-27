# Fencing Tokens

A distributed lock feels solved. One worker acquires it, does the work,
and releases it. If that worker dies, the lock expires so another can
take over. Simple, until the first worker is not dead, only slow.

Picture it. Worker A takes the lock with a thirty second lease. Then it
pauses. A long garbage collection, a stalled network call, a busy
machine. The lease expires while A is frozen. Worker B takes the lock,
quite correctly, and starts writing. Then A wakes up. A still believes
it owns the lock, because nobody told it otherwise, and it writes too.
Two owners, one resource, and the lock did exactly what it was designed
to do.

## How it works

This is the gap a fencing token closes.

1. **Every grant gets a number.** Each time the lock is granted, the
   lock service hands out a token that only increases. The first grant
   gets token 41, the next gets 42, then 43. The number never repeats
   and never goes backward, not even after a clean release, because an
   old owner may still be holding its token somewhere.
2. **The token travels with every write.** The worker passes its token
   along with each write to the protected resource, instead of asking
   the lock service for permission first.
3. **The resource judges on arrival.** The resource remembers the
   highest token it has seen and rejects any write carrying a lower
   one. The current owner can write as often as it likes with its own
   token. Only a strictly older token is refused.

Now replay the failure. A holds token 41 and pauses past its lease. B
takes the lock with token 42 and writes. The resource records 42. A
wakes up and tries to write with token 41. The resource refuses,
because 41 is older than the newest owner it has already heard from. A
learns it lost the lock at the exact moment it matters, which is before
its stale write lands.

Notice what makes this work. The check happens at the resource, not in
the worker. Asking A to verify it still holds the lock before writing
does not help, because A can pause between the check and the write. The
token travels with the write itself, so the resource can judge every
attempt on arrival. That is the difference between hoping a stale owner
behaves and making its writes harmless.

The token has to come from one authority that never repeats or goes
backward, even across restarts. A database sequence works. So does a
lock service that issues increasing numbers as part of granting the
lease. What does not work is a timestamp from each worker's clock,
because clocks disagree, and a fast clock would let a stale owner look
newer than the real one.

Fencing also has a limit worth knowing. It protects resources that
check the token. Storage you control can store the highest token beside
the data and compare on every write. An outside service that accepts
writes without asking for a token cannot be fenced this way, so those
calls need their own safeguards, like idempotency keys and careful
ordering.

## This example

`fencing-tokens.js` holds the two pieces. `createLockService` is a
small lease-based lock that issues a strictly increasing token on every
grant, denies acquisition while a lease is valid, refuses renewal of an
expired lease, and only lets the current holder release. Its
`initialToken` option models a restarted service resuming above every
token it issued before. `createFencedResource` is the protected
resource: with fencing on, it stores the highest token seen and rejects
stale writes without changing anything. With fencing off, it accepts
every write, which is the unsafe behaviour a plain lease leaves you
with.

The demo replays one timeline twice, once against each kind of
resource. Worker A takes a thirty second lease and pauses. Worker B is
denied while the lease is valid, takes over with the next token after
it expires, and writes. Then A wakes and writes with its older token,
and also tries to release a lease that is no longer its own. Without
fencing, A's stale write lands on top of B's. With fencing, it is
refused and B's value stands. The token counter starts at 40, a
simulation input, so the grants come out as tokens 41 and 42. Those
numbers are the simulation's own output, with its inputs stated in the
demo, not production measurements. An injectable clock keeps the demo
and the tests reproducible; real code should use `Date.now`, which is
the default here.

## Run it

```bash
node examples/fencing-tokens/demo.js
node --test
```

The tests cover tokens increasing on every grant, including after a
clean release, acquisition being denied while a lease is valid and
granted after expiry, a stale write being rejected while the current
owner's repeated writes are accepted, the same timeline corrupting an
unfenced resource, a stale owner being unable to release or renew the
new owner's lease, renewal extending a valid lease, a restarted lock
service resuming above its old tokens, and invalid configuration being
rejected.

The rule to remember is short. A lease says who should write. A fencing
token lets the resource refuse everyone else. If a lock guards anything
that matters, give every owner a number, and let the newest number win.

More from Czerny Systems: https://www.czernysystems.com
