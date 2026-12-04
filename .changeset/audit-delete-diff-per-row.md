---
"farstorm": patch
---

Record the correct audit diff for each row of a multi-row `deleteMany` or `deleteByIds`. Before, each `DELETE` audit row got the same diff, with the values of only one of the deleted rows.
