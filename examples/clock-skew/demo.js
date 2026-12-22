// Purpose: show why wall clock order lies under clock skew, and how a
// Lamport logical clock with a node id tie breaker orders the same events
// correctly on every machine.

import { createLogicalClock, compareStamps } from "./clock-skew.js";

// Server B's wall clock runs five minutes behind server A's, a completely
// ordinary amount of skew between two real machines.
const SKEW_MS = 5 * 60 * 1000;
const wallClockA = () => Date.now();
const wallClockB = () => Date.now() - SKEW_MS;

const serverA = createLogicalClock("server-a");
const serverB = createLogicalClock("server-b");

// A sends a message, then B receives it and replies. Causally the order is
// send, receive, reply. By wall clock, B looks like it acted first.
const sentStamp = { counter: serverA.tick(), nodeId: "server-a" };
console.log("A sends   wall:", new Date(wallClockA()).toISOString(), "logical:", sentStamp.counter);
const receivedAt = serverB.observe(sentStamp.counter);
console.log("B receives wall:", new Date(wallClockB()).toISOString(), "logical:", receivedAt);
console.log("Wall clock says B received before A sent. Logical time says otherwise.");

// Concurrent events can share a counter value: two fresh nodes that have
// never exchanged a message both stamp their first event as 1. The node id
// tie breaker still gives every node the same total order for them.
const concurrent = [createLogicalClock("server-b").stamp(), createLogicalClock("server-a").stamp()];
const sorted = [...concurrent].sort(compareStamps);
console.log("Concurrent stamps sorted the same way everywhere:", sorted);
