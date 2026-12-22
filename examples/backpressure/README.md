# Backpressure

When producers outrun consumers, an unbounded queue just delays the crash and eats memory. A bounded queue applies backpressure: it says no, early and clearly, so the producer slows down and the system stays alive.

Run: `node examples/backpressure/demo.js`

More from Czerny Systems: https://www.czernysystems.com
