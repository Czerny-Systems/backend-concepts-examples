# Transactional Outbox

Saving to a database and publishing a message are two systems. If the process dies between them, the event is lost. The outbox pattern writes the event into the same transaction as the state change, and a relay publishes it afterward, retrying until it succeeds.

Run: `node examples/transactional-outbox/demo.js`

More from Czerny Systems: https://www.czernysystems.com
