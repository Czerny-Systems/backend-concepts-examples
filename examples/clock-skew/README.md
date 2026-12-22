# Clock Skew

No two machines agree on the exact time. If you order events by wall clock
timestamps, a reply can appear to happen before the message it answers.

Logical clocks solve ordering without trusting wall time: each event gets a
counter value, and receiving a message advances your counter past the sender's.

Run: `node examples/clock-skew/demo.js`

More from Czerny Systems: https://www.czernysystems.com
