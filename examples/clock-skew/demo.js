import { createLogicalClock } from "./clock-skew.js";

const serverA = createLogicalClock();
const serverB = createLogicalClock();
const sentAt = serverA.tick();
console.log("A sends at logical time", sentAt);
console.log("B receives and orders it at", serverB.observe(sentAt));
