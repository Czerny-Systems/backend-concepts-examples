import { pageAfter } from "./cursor-pagination.js";

const items = Array.from({ length: 10 }, (_, i) => ({ id: i + 1 }));
let cursor = null;
do {
  const { page, nextCursor } = pageAfter(items, cursor, 3);
  console.log("page:", page.map((i) => i.id).join(", "));
  cursor = nextCursor;
} while (cursor !== null);
