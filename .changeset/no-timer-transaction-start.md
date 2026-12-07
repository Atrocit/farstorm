---
"farstorm": patch
---

Start transactions and dispatch after-commit listeners with `setImmediate` instead of `setTimeout(…, 0)`, which removes a delay of 1 ms from each transaction in Node.js. A callback that your code schedules with `setTimeout(callback, 0)` immediately before it starts a transaction can now run after that transaction requests its connection.
