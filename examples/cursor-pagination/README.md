# Cursor Pagination

Offset pagination counts from the top every time, so one inserted row shifts
every page and users see duplicates or miss items. Cursor pagination anchors
each page to the last item seen, which keeps pages stable while data changes.

Run: `node examples/cursor-pagination/demo.js`

More from Czerny Systems: https://www.czernysystems.com
