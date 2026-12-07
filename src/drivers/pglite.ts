import { Driver, PGLITE_MAX_BIND_PARAMETERS, TransactionControls } from './Driver.js';
import EventEmitter from '../helpers/MyEventEmitter.js';
import { nextMacrotask } from '../helpers/macrotask.js';
import { OrmError } from '../errors/OrmError.js';
import { PGlite, types } from '@electric-sql/pglite';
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

		// Wait for a later macrotask before this transaction requests its connection. This gives these guarantees:
		//  - Synchronous code, promise chains and process.nextTick callbacks that are pending now finish first,
		//    so a connection that they release is free before this transaction asks for one
		//  - A loop that only starts transactions cannot keep the event loop busy, timers and I/O callbacks get a turn
		//  - Transactions request their connection in the order in which they start
		await nextMacrotask();

		// Set when the commit or the rollback starts. PGlite itself accepts queries until its `ROLLBACK` finishes,
		// and a query that it gets after `ROLLBACK` runs outside of the transaction.
		let closed = false;

		return new Promise((resolve, reject) => {
			const pgliteTransaction = this.pglite.transaction<void>((tx) => {
				return new Promise((commitTransaction, rollbackTransaction) => {
					resolve({
						async query(query: string, params: any[]) {
							if (closed) throw new OrmError('ORM-1000', { operation: 'query' });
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
							closed = true;
							commitTransaction();
							await Promise.allSettled([ pgliteTransaction ]);
						},
						async rollback() {
							closed = true;
							rollbackTransaction();
							await Promise.allSettled([ pgliteTransaction ]);
						},
					});
				});
			}).catch(e => reject(e));
		});
	}
}
