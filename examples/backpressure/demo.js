import { createBoundedQueue } from "./bounded-queue.js";
const queue = createBoundedQueue(3);
for (let i = 1; i <= 5; i++) console.log("offer", i, queue.offer(i) ? "accepted" : "rejected, slow down");
console.log("consumer takes", queue.take());
console.log("offer 6", queue.offer(6) ? "accepted" : "rejected");
