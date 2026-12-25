# The Cache Stampede

Your cache is doing exactly what you asked it to do, and that is the
problem. A popular value sits in cache for an hour, serving thousands
of requests a minute without touching the database. Then the hour
ends. The value expires. And every one of those requests misses the
cache at the same moment and goes to rebuild it.

That is the cache stampede, sometimes called a thundering herd. One
expired key turns into a thousand identical database queries, all
asking for the same expensive answer. The database, which was enjoying
a quiet hour, suddenly gets the full traffic of your busiest page with
no warning. If the rebuild is slow, requests pile up, timeouts start,
and the stampede feeds itself, because timed out requests often retry
and join the herd.

The cruel part is that the cache made the system fragile by making it
fast. Nobody noticed how expensive that query was, because nobody had
run it under real load in weeks. The expiry is the first honest load
test it gets, and it happens in production, at peak, on a timer you
set yourself.

## The defences

1. **Request coalescing.** Let one request rebuild while the others
   share its result. The first miss registers its rebuild; every later
   miss finds that rebuild in flight and waits on the same promise
   instead of starting its own. A thousand queries become one, which
   is what the cache was for in the first place.
2. **Stale-while-revalidate.** When a value expires, keep serving the
   old copy for a short window while one background refresh replaces
   it. Users see data that is seconds old instead of an error page.
   For most product pages, prices, and feeds, that trade is not even
   close.
3. **Randomised expiry.** If a deploy warms a thousand keys at once,
   identical TTLs mean they all expire at once an hour later, and you
   have scheduled your own stampede. Spreading each key's real TTL
   over a random window turns one cliff into a slope.

Finally, know which keys are dangerous. The homepage, the top
product, the pricing page. The more popular the value and the more
expensive the rebuild, the more protection it needs. A rare key
expiring is a cache miss. A famous key expiring is an incident with a
countdown.

## This example

`cache-stampede.js` is a small in-memory cache with all three
defences, plus a switch to turn coalescing off so the stampede itself
can be measured. The demo fires a thousand concurrent requests at the
same missing key with a rebuild that takes 50 milliseconds. Without
coalescing, all thousand rebuilds run. With it, exactly one does and
the other 999 share its result. It then shows a stale value being
served immediately while one background refresh runs, and a thousand
keys warmed in the same instant with a one hour TTL and ten percent
jitter spreading their expiries over minutes instead of landing on a
single second. Those numbers are the simulation's own output, with
its inputs stated in the demo, not production measurements. A seeded
random source and an injectable clock keep the demo and the tests
reproducible; real code should use `Math.random` and `Date.now`,
which are the defaults here.

## Run it

```bash
node examples/cache-stampede/demo.js
node --test
```

The tests cover a thousand concurrent misses collapsing into one
load, fresh hits never loading, stale values serving while exactly
one refresh runs, a failed rebuild rejecting every waiter without
caching the failure, the stale window ending in a real rebuild, TTL
jitter spreading expiry times inside its bounds, and invalid
configuration being rejected.

A cache does not remove the work. It concentrates the work into the
moment the value expires. Design for that moment, and the stampede
never forms.

More from Czerny Systems: https://www.czernysystems.com
