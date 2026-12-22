import { createIdempotentExecutor } from "./idempotency.js";

const execute = createIdempotentExecutor();
let charges = 0;
const charge = async () => ({ chargeId: ++charges, amountCents: 5000 });

console.log(await execute("order-123-payment", charge));
console.log(await execute("order-123-payment", charge)); // retry, same result
console.log("Actual charges made:", charges);
