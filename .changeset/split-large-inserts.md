---
"farstorm": patch
---

`saveMany` splits an insert into more than one statement when the batch has more bind parameters than the database accepts. Before, such a batch failed.
