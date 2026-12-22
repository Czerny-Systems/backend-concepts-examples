# Connection Pooling

Every database connection costs time and memory on both ends. A pool opens a fixed number once and reuses them, so a traffic spike queues briefly instead of overwhelming the database with thousands of fresh connections.

Run: `node examples/connection-pooling/demo.js`

More from Czerny Systems: https://www.czernysystems.com
