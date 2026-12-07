import { Driver, PGLITE_MAX_BIND_PARAMETERS, TransactionControls } from './Driver.js';
import EventEmitter from '../helpers/MyEventEmitter.js';
import { nextMacrotask } from '../helpers/macrotask.js';
import { PGlite, type Transaction, types } from '@electric-sql/pglite';
import { fuzzystrmatch } from '@electric-sql/pglite/contrib/fuzzystrmatch';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';

export type ConnectionDetails = {
	type: 'pglite',
	database?: string,
	databasePath?: string, // leave empty to use in-memory database
	file?: any,
};

export class PgLiteDriver extends EventEmitter implements Driver {
	private pglite: PGlite;
	readonly maxBindParameters = PGLITE_MAX_BIND_PARAMETERS;

	constructor(connectionDetails: ConnectionDetails) {
		super();
		this.pglite = new PGlite({
			loadDataDir: connectionDetails.file,
			extensions: {
				fuzzystrmatch,
				pg_trgm,
			},
			parsers: {
				[types.NUMERIC]: (value) => parseFloat(value),
			},
			serializers: {
				[types.NUMERIC]: (value) => value.toString(),
			},
		});
		this.pglite._checkReady();
	}

	async startTransaction(options?: { readOnly?: boolean }): Promise<TransactionControls> {
		const self = this;

		// Wait for a later macrotask before the transaction starts. This gives these guarantees:
		//  - Synchronous code, promise chains and process.nextTick callbacks that are pending now finish first,
		//    so a connection that they release is free before this transaction can ask for one
		//  - A loop that only starts transactions cannot keep the event loop busy, timers and I/O callbacks get a turn
		//  - Transactions start, and so run their executors, in the order in which they are started
		await nextMacrotask();

		// PGlite has one connection and runs one transaction at a time. Start the PGlite transaction on the first query
		// instead of now, so a transaction that never queries does not make other transactions wait.
		// Transactions get the connection in the order of their first queries.
		// Queries that start before the PGlite transaction is open share this one promise.
		type OpenTransaction = { tx: Transaction, finish: (commit: boolean) => Promise<void> };
		let openPromise: Promise<OpenTransaction> | null = null;
		let finished = false;
		const open = () => {
			openPromise ??= new Promise<OpenTransaction>((resolve, reject) => {
				const pgliteTransaction = this.pglite.transaction<void>((tx) => {
					return new Promise((commitTransaction, rollbackTransaction) => {
						resolve({
							tx,
							async finish(commit: boolean) {
								if (commit) {
									commitTransaction();
								} else {
									rollbackTransaction();
								}
								await Promise.allSettled([ pgliteTransaction ]);
							},
						});
					});
				}).catch(e => reject(e));
			});
			return openPromise;
		};

		// The open PGlite transaction, or null if there is none. This also waits for a PGlite transaction that is
		// still waiting for its turn, so `rollback` can end it.
		const openTransaction = async () => {
			if (openPromise == null) return null;
			try {
				return await openPromise;
			} catch {
				return null;
			}
		};

		return {
			async query(query: string, params: any[]) {
				// Without this check, a query after the end of the transaction would open a PGlite transaction that never ends
				if (finished) throw new Error('Cannot run a query in a transaction that has already been committed or rolled back');
				const { tx } = await open();
				try {
					const result = params.length == 0 ? await tx.exec(query) : await tx.query(query, params);
					if (Array.isArray(result)) {
						return { rows: [].concat(...result.map(r => r.rows) as any) };
					} else {
						return { rows: result.rows };
					}
				} catch (e) {
					self.emit('error', {
						message: 'Detected query error',
						error: e,
						query,
					});
					throw e;
				}
			},
			async commit() {
				finished = true;
				if (openPromise == null) return;
				// A PGlite transaction that failed to open rejects here, like a failed commit
				await (await openPromise).finish(true);
			},
			async rollback() {
				finished = true;
				await (await openTransaction())?.finish(false);
			},
		};
	}
}
