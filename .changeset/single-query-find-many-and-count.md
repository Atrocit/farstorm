---
"farstorm": patch
---

Get the page and the total of `findManyAndCount` in one query, instead of a page query and a separate `count` query. A CTE counts the matching rows, and each row of the page gets the total. This removes one round trip to the database, and the page and the total now come from the same snapshot. The total is `count(*)` minus the count of rows with a null `id`. This gives the same number as before, but PostgreSQL can count with an index-only scan, and the null `id` count is a quick lookup when `id` has an index. The parameters of the `where` clause are sent once, the same as for `findMany`. `findManyAndCount` still runs the two queries when the `lock` option is set, and it runs the `count` query when the page is empty. `transactionStatistics` now shows one query for a `findManyAndCount` call that finds rows, not two.
