---
"farstorm": patch
---

Stop a transaction from accepting queries before its commit or rollback starts. Before, a write from a parallel branch could run after the rollback, outside of the transaction, and be committed. Such a query now rejects with `ORM-1000`.
