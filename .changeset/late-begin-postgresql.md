---
"farstorm": patch
---

Send `begin` on a PostgreSQL transaction's first query instead of when the transaction starts. A transaction that runs no query, such as an after-commit listener that returns early, no longer sends `begin` and `commit` to the database. It still acquires a connection from the pool when it starts.
