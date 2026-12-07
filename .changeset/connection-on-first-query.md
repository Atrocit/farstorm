---
"farstorm": minor
---

Acquire a transaction's connection on its first query instead of when the transaction starts. A transaction that runs no query no longer takes a connection, and connection errors now reject the first query.
