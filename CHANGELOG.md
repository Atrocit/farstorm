# farstorm

## 1.3.0

### Minor Changes

- cc3c662: Acquire a transaction's connection on its first query instead of when the transaction starts. A transaction that runs no query no longer takes a connection, and connection errors now reject the first query.
- 510230f: Export `DbFunctions`, `OrmError`, `SchemaValidationError`, `SqlStatement` and other public types from the package, and add a `code` property to `OrmError`.
- 2fb4c2b: Fetch a relation when it is awaited instead of when its property is read. Spreading an entity, or saving a spread copy, no longer queries its relations. A relation that is first awaited after its transaction ended now rejects with `ORM-1000`, even if the property was read inside the transaction.
- 57eb371: Return the result of `saveMany` in input order. Before, inserted entities came first, then updated entities, then entities that have only an ID and read-only fields.

### Patch Changes

- fc81ccf: Roll back the transaction of a transactional afterCommit listener that fails, instead of committing the work it did before the error. An afterCommit listener error, or an error in the listener's transaction, no longer causes an unhandled rejection or an uncaught exception. This is also true when the `Farstorm` instance has no `error` listener, and when a non-transactional listener throws synchronously.
- 39c2a49: Record the correct audit diff for each row of a multi-row `deleteMany` or `deleteByIds`. Before, each `DELETE` audit row got the same diff, with the values of only one of the deleted rows.
- e3e0aaf: Stop a transaction from accepting queries before its commit or rollback starts. Before, a write from a parallel branch could run after the rollback, outside of the transaction, and be committed. Such a query now rejects with `ORM-1000`.
- b6854ad: Send `begin` on a PostgreSQL transaction's first query instead of when the transaction starts. A transaction that runs no query, such as an after-commit listener that returns early, no longer sends `begin` and `commit` to the database.
- 5926bba: Start transactions and dispatch after-commit listeners with `setImmediate` instead of `setTimeout(…, 0)`, which removes a delay of 1 ms from each transaction in Node.js. A callback that your code schedules with `setTimeout(callback, 0)` immediately before it starts a transaction can now run after that transaction requests its connection.
- 4822d74: Quote the table name in `deleteMany` and `deleteByIds`. Deleting an entity whose table name is a reserved word, such as `user`, no longer fails with a syntax error.
- e456f0e: Use the column default in a `saveMany` insert for a nullable-on-input field that has no value in that row, also when other rows in the batch give a value.
- c476ef6: `findManyAndCount` now gets the page and the total in one query instead of two, with the same results as before.
- 5117e88: `saveMany` splits an insert into more than one statement when the batch has more bind parameters than the database accepts. Before, such a batch failed.

## 1.2.0

### Minor Changes

- 71c5be8: Add PostgreSQL row-lock modes and wait behavior to `findOne` and `findMany`.
- bf655b1: Add a per-entity `auditLogging` setting. Set it to `'DISABLED'` in `defineEntity()` to exclude that entity from audit logging. The setting defaults to `'ENABLED'`.
- 85caf91: Add read-only entity fields and make the known-column write boundary explicit.

### Patch Changes

- a743e40: Keep batch-insert audit diffs associated with the entity that produced each diff.
- bf82c81: Serialize Json field values before SQL formatting so arrays and other JSON values persist correctly.
- 4971de1: Recognize composite relation indexes during schema validation while requiring single-column indexes for one-to-one uniqueness.

## 1.1.2

### Patch Changes

- 8d087f7: Fix validateSchema not correctly dealing with 'NULLABLE' and 'NOT NULL' values

## 1.1.1

### Patch Changes

- 327b6fe: Fix InputType not correctly recognizing 'NULLABLE' as nullable status

## 1.1.0

### Minor Changes

- db8b7c7: Add pg_trgm support when using pglite driver
- 2dcd8a4: Preserve row order when fetching using findByIds()
- 110ad9f: Added warning in schema validation if one-to-one relation has no unique constraint on it
- 986174d: Add explicit way to set nullability by providing 'NULLABLE' and 'NOT NULL' instead of the hard to read true/false on the nullable column

## 1.0.0

- Released the library as it has existed internally for a while as open source
