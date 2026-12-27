// Purpose: fencing tokens for distributed locks. A lease alone cannot
// stop a worker that pauses past its lease expiry, wakes up still
// believing it owns the lock, and writes over the new owner's work.
// The fix is a token that only increases, issued by the lock service on
// every grant and checked by the protected resource on every write.
// The resource remembers the highest token it has seen and rejects any
// write carrying a lower one, so a stale owner's writes are refused at
// the exact moment they would have landed.
//
// Two pieces live here: a small lease-based lock service that hands out
// strictly increasing tokens, and a fenced resource that enforces them.
// An unfenced variant of the resource is included so the demo and tests
// can show the failure fencing prevents. In a real system the token
// must come from one authority that never repeats or goes backward,
// even across restarts, such as a database sequence or a lock service
// that issues increasing numbers as part of granting the lease. A
// timestamp from each worker's own clock does not work, because clocks
// disagree and a fast clock would let a stale owner look newer.

// ---------------------------------------------------------------------
// Lock service
// ---------------------------------------------------------------------

// Creates a lease-based lock service. Options:
//   leaseMs      how long a grant stays valid before another worker may
//                take over (default 30_000)
//   initialToken the last token issued before this service started, so
//                a restarted service can resume above every token it
//                handed out before (default 0, so the first grant is 1)
//   now          clock function returning milliseconds, injectable so
//                demos and tests can control time (default Date.now)
export function createLockService({
  leaseMs = 30_000,
  initialToken = 0,
  now = Date.now,
} = {}) {
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
    throw new TypeError("leaseMs must be a positive number");
  }
  if (!Number.isInteger(initialToken) || initialToken < 0) {
    throw new TypeError("initialToken must be a non-negative integer");
  }
  if (typeof now !== "function") {
    throw new TypeError("now must be a function");
  }

  let lastIssuedToken = initialToken;
  let currentLease = null; // { owner, token, expiresAtMs } or null
  let grants = 0;
  let denied = 0;

  function isHeld() {
    return currentLease !== null && now() < currentLease.expiresAtMs;
  }

  return {
    // Grants the lock if it is free or its lease has expired. Every
    // grant carries a token one higher than any token issued before,
    // including grants that follow a clean release, because an old
    // owner may still be holding its token somewhere. Returns the
    // lease, or null when another worker's lease is still valid.
    acquire(owner) {
      if (typeof owner !== "string" || owner.length === 0) {
        throw new TypeError("owner must be a non-empty string");
      }
      if (isHeld()) {
        denied += 1;
        return null;
      }
      lastIssuedToken += 1;
      grants += 1;
      currentLease = {
        owner,
        token: lastIssuedToken,
        expiresAtMs: now() + leaseMs,
      };
      return { ...currentLease };
    },

    // Extends the lease for the current holder. A lease that has
    // already expired cannot be renewed, even if nobody else has taken
    // the lock yet: the holder must acquire again and accept a new,
    // higher token, because a takeover may already be in flight.
    renew(lease) {
      if (
        !isHeld() ||
        lease === null ||
        typeof lease !== "object" ||
        lease.owner !== currentLease.owner ||
        lease.token !== currentLease.token
      ) {
        return null;
      }
      currentLease = { ...currentLease, expiresAtMs: now() + leaseMs };
      return { ...currentLease };
    },

    // Releases the lock, but only for the worker that actually holds
    // it. A stale owner waking up late must not release the new
    // owner's lease, so owner and token both have to match.
    release(lease) {
      if (
        currentLease === null ||
        lease === null ||
        typeof lease !== "object" ||
        lease.owner !== currentLease.owner ||
        lease.token !== currentLease.token
      ) {
        return false;
      }
      currentLease = null;
      return true;
    },

    // A snapshot for demos, tests, and monitoring. The current lease
    // is reported even after expiry, with held saying whether it is
    // still valid, because an expired-but-not-yet-taken lease is
    // exactly the dangerous state fencing exists for.
    stats() {
      return {
        grants,
        denied,
        lastIssuedToken,
        held: isHeld(),
        currentOwner: currentLease?.owner ?? null,
        currentToken: currentLease?.token ?? null,
      };
    },
  };
}

// ---------------------------------------------------------------------
// Protected resource
// ---------------------------------------------------------------------

// Creates the resource the lock protects, for example a row or a file
// whose contents only the lock owner may change. Options:
//   fencing  when true (the default), every write must carry its
//            owner's token and any token lower than the highest one
//            already seen is rejected. When false, writes are accepted
//            unconditionally, which is the unsafe behaviour a plain
//            lease leaves you with.
export function createFencedResource({ fencing = true } = {}) {
  if (typeof fencing !== "boolean") {
    throw new TypeError("fencing must be a boolean");
  }

  let value = null;
  let highestTokenSeen = 0;
  let lastWriter = null;
  let acceptedWrites = 0;
  let rejectedWrites = 0;

  return {
    // Attempts a write on behalf of an owner carrying a fencing token.
    // The current owner may write as many times as it likes with its
    // token, so a token equal to the highest seen is accepted. Only a
    // strictly lower token is stale, and stale writes change nothing.
    write({ owner, token, value: nextValue } = {}) {
      if (typeof owner !== "string" || owner.length === 0) {
        throw new TypeError("owner must be a non-empty string");
      }
      if (!Number.isInteger(token) || token <= 0) {
        throw new TypeError("token must be a positive integer");
      }
      if (fencing && token < highestTokenSeen) {
        rejectedWrites += 1;
        return {
          accepted: false,
          reason: `stale token ${token}, resource has already seen token ${highestTokenSeen}`,
          highestTokenSeen,
        };
      }
      value = nextValue;
      lastWriter = owner;
      highestTokenSeen = Math.max(highestTokenSeen, token);
      acceptedWrites += 1;
      return { accepted: true, highestTokenSeen };
    },

    // What the resource currently holds, plus the fencing state that
    // decides which future writes will be refused.
    read() {
      return { value, lastWriter, highestTokenSeen };
    },

    stats() {
      return { fencing, acceptedWrites, rejectedWrites, highestTokenSeen };
    },
  };
}
