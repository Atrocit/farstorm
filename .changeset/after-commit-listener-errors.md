---
"farstorm": patch
---

Roll back the transaction of a transactional afterCommit listener that fails, instead of committing the work it did before the error. An afterCommit listener error, or an error in the listener's transaction, no longer causes an unhandled rejection or an uncaught exception. This is also true when the `Farstorm` instance has no `error` listener, and when a non-transactional listener throws synchronously.
