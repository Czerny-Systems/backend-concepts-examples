// Purpose: cursor pagination. Offset paging drifts when rows are inserted;
// a cursor anchored to the last seen id stays stable.

// ----- Core Logic -----
export function pageAfter(items, cursorId, pageSize) {
  const start = cursorId === null ? 0 : items.findIndex((i) => i.id === cursorId) + 1;
  const page = items.slice(start, start + pageSize);
  const nextCursor = page.length === pageSize ? page[page.length - 1].id : null;
  return { page, nextCursor };
}
