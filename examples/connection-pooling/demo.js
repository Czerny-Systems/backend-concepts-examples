import { createPool } from "./pool.js";
let nextId = 0;
const pool = createPool(2, () => ({ id: ++nextId }));
const a = await pool.acquire();
const b = await pool.acquire();
console.log("borrowed connections", a.id, b.id, "idle:", pool.idleCount());
pool.release(a);
console.log("released one, idle:", pool.idleCount());
