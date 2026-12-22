// Purpose: transactional outbox. State change and its event are written in
// one atomic step, then a relay publishes events. Nothing is lost between
// "saved" and "announced".

// ----- Core Logic -----
export function createStore() {
  const orders = [];
  const outbox = [];
  return {
    placeOrder(order) {
      orders.push(order);
      outbox.push({ type: "OrderPlaced", orderId: order.id, published: false });
    },
    relay(publish) {
      for (const event of outbox.filter((e) => !e.published)) {
        publish(event);
        event.published = true;
      }
    },
    pending: () => outbox.filter((e) => !e.published).length,
  };
}
