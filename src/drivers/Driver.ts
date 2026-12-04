import EventEmitter from '../helpers/MyEventEmitter.js';

// PostgreSQL accepts at most this many bind parameters in one statement, because the wire protocol sends the count as an unsigned 16-bit integer
export const POSTGRESQL_MAX_BIND_PARAMETERS = 65535;

// PGlite fails on statements with more than this many bind parameters (seen with PGlite 0.3), so its limit is lower than PostgreSQL's
export const PGLITE_MAX_BIND_PARAMETERS = 32767;

export interface Driver extends EventEmitter {
	// The largest number of bind parameters that one statement can have with this driver
	readonly maxBindParameters: number;
	startTransaction(options?: { readOnly?: boolean }): Promise<TransactionControls>;
}

export interface TransactionControls {
	query(query: string, params: any[]): Promise<{ rows: any[] }>;
	commit(): Promise<void>;
	rollback(): Promise<void>;
}
