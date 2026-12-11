---
"farstorm": patch
---

Handle a PostgreSQL connection that is lost while a transaction holds it. Before, the `error` event of that connection had no listener and stopped the Node.js process. The transaction now rejects with the connection error, and the process continues. A failed `rollback` no longer keeps the connection out of the pool and no longer replaces the error of the transaction. The pool closes that connection.
