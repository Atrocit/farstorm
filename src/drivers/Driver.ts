import EventEmitter from '../helpers/MyEventEmitter.js';

// PostgreSQL accepts at most this many bind parameters in one statement, because the wire protocol sends the count as an unsigned 16-bit integer
export const POSTGRESQL_MAX_BIND_PARAMETERS = 65535;

// PGlite fails on statements with more than this many bind parameters (seen with PGlite 0.3), so its limit is lower than PostgreSQL's
export const PGLITE_MAX_BIND_PARAMETERS = 32767;

export interface Driver extends EventEmitter {
	// The largest number of bind parameters that one statement can have with this driver
	readonly maxBindParameters: number;
	// Starts a transaction. A driver acquires its connection on the first query, not here,
	// so a transaction that never queries takes no connection.
	startTransaction(options?: { readOnly?: boolean }): Promise<TransactionControls>;
}

export interface TransactionControls {
	// The first query acquires the connection and begins the transaction. A failure to do so rejects this query.
	query(query: string, params: any[]): Promise<{ rows: any[] }>;
	// Does nothing if the transaction ran no query. Rejects if the connection or `begin` failed.
	commit(): Promise<void>;
	// Does nothing if the transaction ran no query. Waits for a connection that is still being acquired, and releases it.
	rollback(): Promise<void>;
}
