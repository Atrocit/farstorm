import { Pool, type PoolClient, types } from 'pg';
import { Driver, POSTGRESQL_MAX_BIND_PARAMETERS, TransactionControls } from './Driver.js';
import EventEmitter from '../helpers/MyEventEmitter.js';
import { nextMacrotask } from '../helpers/macrotask.js';

export type ConnectionDetails = {
	type: 'postgresql',
	host: string,
	port: number,
	username: string,
	password: string,
	database: string,
	ssl: boolean,
	poolSize: number,
	appName?: string,
};

// Parse bigint in PostgreSQL as number in JS. This will fail for any integer larger than 2^53, but that's a problem for another day
types.setTypeParser(20, (value) => parseInt(value, 10));

// Parse timestamp and timestamptz into a Date object
types.setTypeParser(1114, (value) => new Date(value));
types.setTypeParser(1184, (value) => new Date(value));

// To not lose precision, postgres will return numeric types with precision as string
// This will parse them into numbers
// The drawback is that we might lose precision for some numbers, but that's a problem for another day
types.setTypeParser(1700, (value) => parseFloat(value));

export class PostgresqlDriver extends EventEmitter implements Driver {
	private pool: Pool;
	private successfullyConnected: boolean = false;
	readonly maxBindParameters = POSTGRESQL_MAX_BIND_PARAMETERS;

	constructor(connectionDetails: ConnectionDetails) {
		super();
		this.pool = new Pool({
			user: connectionDetails.username,
			password: connectionDetails.password,
			host: connectionDetails.host,
			database: connectionDetails.database,
			port: connectionDetails.port,
			ssl: connectionDetails.ssl ? { rejectUnauthorized: false } : false,
			application_name: connectionDetails.appName,
			connectionTimeoutMillis: 0,
			idleTimeoutMillis: 500, // should be relatively aggressive
			min: 1,
			max: connectionDetails.poolSize,
			allowExitOnIdle: true,
		});

		this.pool.on('error', (err) => {
			this.emit('error', {
				message: 'Unexpected error on PostgreSQL connection',
				error: err,
			});
		});
	}

	async startTransaction(options?: { readOnly?: boolean }): Promise<TransactionControls> {
		const self = this;

		// Wait for a later macrotask before the transaction starts. This gives these guarantees:
		//  - Synchronous code, promise chains and process.nextTick callbacks that are pending now finish first,
		//    so a connection that they release is free before this transaction can ask for one
		//  - A loop that only starts transactions cannot keep the event loop busy, timers and I/O callbacks get a turn
		//  - Transactions start, and so run their executors, in the order in which they are started
		await nextMacrotask();

		// Acquire the connection and send `begin` right before the first query instead of now, so a transaction
		// that never queries takes no connection from the pool and costs no round trips. A transaction that does
		// work outside the database before its first query does not hold a connection during that work.
		// Queries that start before the connection is acquired and `begin` finishes share this one promise.
		const beginQuery = (options?.readOnly ?? false) ? 'begin; set transaction read only;' : 'begin;';
		let client: PoolClient | null = null;
		let beginPromise: Promise<PoolClient> | null = null;
		let finished = false;

		// The pool listens for errors only on its idle clients. Without this listener, the `error` event of a lost
		// connection that a transaction holds is unhandled, and stops the Node process.
		let connectionError: Error | null = null;
		const onConnectionError = (error: Error) => {
			// A lost connection can emit more than one error. The first one has the cause.
			connectionError ??= error;
		};
		// With an error, the pool closes the connection instead of giving it to another transaction
		const release = (error?: Error) => {
			if (client == null) return;
			client.removeListener('error', onConnectionError);
			client.release(error);
			client = null;
		};

		const begin = () => {
			beginPromise ??= (async () => {
				// A failed acquisition rejects the query; there is no client to release
				client = await self.acquireClient();
				const acquiredClient = client;
				acquiredClient.on('error', onConnectionError);
				try {
					await acquiredClient.query(beginQuery);
				} catch (e) {
					self.emit('error', {
						message: 'Detected query error',
						error: e,
						query: beginQuery,
					});
					throw e;
				}
				return acquiredClient;
			})();
			return beginPromise;
		};

		// True once `begin` succeeded, so `rollback` knows whether there is a transaction to end.
		// This also waits for a connection that is still being acquired, so `rollback` can release it.
		const hasBegun = async () => {
			if (beginPromise == null) return false;
			try {
				await beginPromise;
				return true;
			} catch {
				return false;
			}
		};

		return {
			async query(query: string, params: any[]) {
				// Without this check, a query after the end of the transaction would acquire a connection that nothing releases
				if (finished) throw new Error('Cannot run a query in a transaction that has already been committed or rolled back');
				const transactionClient = await begin();
				try {
					if (connectionError != null) throw connectionError;
					const result = await transactionClient.query(query, params);
					if (Array.isArray(result)) {
						return { rows: [].concat(...result.map(r => r.rows)) };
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
				if (beginPromise == null) return;
				// A failed acquisition or `begin` rejects here, like a failed `commit`. After a failed `begin`, this does not
				// release the client; the rollback that follows releases it.
				const transactionClient = await beginPromise;
				if (connectionError != null) throw connectionError;
				await transactionClient.query('commit');
				release();
			},
			async rollback() {
				finished = true;
				const begun = await hasBegun();
				if (client == null) return;
				// A failed `rollback` must not keep the connection out of the pool. The pool closes the connection,
				// and the database then rolls the transaction back.
				let error = connectionError;
				if (begun && error == null) {
					try {
						await client.query('rollback');
					} catch (e) {
						error = e instanceof Error ? e : new Error(String(e));
					}
				}
				release(error ?? undefined);
			},
		};
	}

	// Acquires a connection from the pool, with retries, and warns or exits when this takes too long
	private async acquireClient(): Promise<PoolClient> {
		// This checks and makes sure to warn/error if we cannot connect to the database in a reasonable time frame
		const connectionTimeout = 30;
		const connectionTimeoutListener = setTimeout(() => {
			if (!this.successfullyConnected) {
				this.emit('error', { message: `Connection timeout while trying to connect to database on initial connection, exiting...` });
				process.exit(1);
			} else {
				this.emit('warning', { message: `Acquiring database connection took more than ${connectionTimeout} seconds, check if the pool size is sufficient for the work load.` });
			}
		}, connectionTimeout * 1000);

		// Request the connection
		const reconnectionAttempts = 10;
		const timeoutFirstRetryMs = 10;
		let lastError: any;
		for (let i = 0; i < reconnectionAttempts; i++) {
			try {
				const client = await this.pool.connect();
				clearTimeout(connectionTimeoutListener);
				this.successfullyConnected = true;
				return client;
			} catch (e: any) {
				lastError = e;
				await new Promise(resolve => setTimeout(resolve, Math.pow(i, 2) * timeoutFirstRetryMs));
			}
		}
		throw lastError;
	}
}
