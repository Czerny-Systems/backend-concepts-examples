import { createStore } from "./outbox.js";
const store = createStore();
store.placeOrder({ id: 1 });
console.log("pending events:", store.pending());
store.relay((e) => console.log("published", e.type, e.orderId));
console.log("pending events:", store.pending());
