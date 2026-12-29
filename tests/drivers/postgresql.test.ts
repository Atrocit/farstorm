import { afterEach, describe, expect, it, vi } from 'vitest';
import { PostgresqlDriver } from '../../src/drivers/postgresql.js';
import { Farstorm, sql } from '../../src/main.js';
import { drainMicrotasks, mockPooledClient } from '../testHelpers.js';

const connectionDetails = {
	type: 'postgresql' as const,
	host: 'localhost',
	port: 5432,
	username: 'test',
	password: 'test',
	database: 'test',
	ssl: false,
	poolSize: 2,
};

// Replaces the driver's pool with one that hands out a mocked client
function mockPool(driver: PostgresqlDriver, query = vi.fn().mockResolvedValue({ rows: [] })) {
	const release = vi.fn();
	const client = mockPooledClient(query, release);
	const connect = vi.fn().mockResolvedValue(client);
	Object.assign(driver, { pool: { connect } });
	return { query, release, connect, client };
}

describe('PostgreSQL driver', () => {
	it('configures SSL without certificate verification when SSL is enabled', () => {
		const driver = new PostgresqlDriver({ ...connectionDetails, ssl: true });
		const pool = (driver as unknown as { pool: { options: { ssl: unknown } } }).pool;

		expect(pool.options.ssl).toEqual({ rejectUnauthorized: false });
	});

	it('acquires the connection with retries and starts a read-only transaction on the first query', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		const query = vi.fn().mockResolvedValue({ rows: [] });
		const release = vi.fn();
		const connect = vi.fn()
			.mockRejectedValueOnce(new Error('connection unavailable'))
			.mockResolvedValue(mockPooledClient(query, release));
		Object.assign(driver, { pool: { connect } });

		const transaction = await driver.startTransaction({ readOnly: true });

		expect(connect).not.toHaveBeenCalled();
		expect(query).not.toHaveBeenCalled();

		await transaction.query('select 1', []);
		expect(connect).toHaveBeenCalledTimes(2);
		expect(query.mock.calls).toEqual([
			[ 'begin; set transaction read only;' ],
			[ 'select 1', [] ],
		]);

		await transaction.rollback();
		expect(query).toHaveBeenLastCalledWith('rollback');
		expect(release).toHaveBeenCalledOnce();
	});

	it('takes no connection and sends no SQL when a transaction runs no query', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		const { query, release, connect } = mockPool(driver);

		const transaction = await driver.startTransaction();
		await transaction.commit();

		expect(connect).not.toHaveBeenCalled();
		expect(query).not.toHaveBeenCalled();
		expect(release).not.toHaveBeenCalled();
	});

	it('takes no connection and sends no SQL when a transaction that ran no query rolls back', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		const { query, release, connect } = mockPool(driver);

		const transaction = await driver.startTransaction();
		await transaction.rollback();

		expect(connect).not.toHaveBeenCalled();
		expect(query).not.toHaveBeenCalled();
		expect(release).not.toHaveBeenCalled();
	});

	it('takes no connection for an inTransaction call that runs no query', async () => {
		const db = new Farstorm(connectionDetails, {});
		const { query, connect } = mockPool((db as unknown as { driver: PostgresqlDriver }).driver);

		await expect(db.inTransaction(async () => 'result')).resolves.toBe('result');

		expect(connect).not.toHaveBeenCalled();
		expect(query).not.toHaveBeenCalled();
	});

	it('sends begin before the first query and commit at the end', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		const { query, release } = mockPool(driver);

		const transaction = await driver.startTransaction();
		await transaction.query('select 1', []);
		await transaction.query('select 2', []);
		await transaction.commit();

		expect(query.mock.calls).toEqual([
			[ 'begin;' ],
			[ 'select 1', [] ],
			[ 'select 2', [] ],
			[ 'commit' ],
		]);
		expect(release).toHaveBeenCalledOnce();
	});

	it('shares one connection and one begin between concurrent first queries', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		let finishBegin: () => void = () => {};
		const query = vi.fn((sqlQuery: string) => {
			if (sqlQuery == 'begin;') return new Promise((resolve) => {
				finishBegin = () => resolve({ rows: [] });
			});
			return Promise.resolve({ rows: [ { sqlQuery } ] });
		});
		const { connect, release } = mockPool(driver, query);
		let giveConnection: () => void = () => {};
		connect.mockImplementation(() => new Promise((resolve) => {
			giveConnection = () => resolve(mockPooledClient(query, release));
		}));

		const transaction = await driver.startTransaction();
		const first = transaction.query('select 1', []);
		const second = transaction.query('select 2', []);
		await drainMicrotasks();
		expect(connect).toHaveBeenCalledOnce();
		expect(query).not.toHaveBeenCalled();

		giveConnection();
		await new Promise((resolve) => {
			setTimeout(resolve, 0);
		});
		expect(connect).toHaveBeenCalledOnce();
		expect(query.mock.calls).toEqual([ [ 'begin;' ] ]);

		finishBegin();
		await expect(first).resolves.toEqual({ rows: [ { sqlQuery: 'select 1' } ] });
		await expect(second).resolves.toEqual({ rows: [ { sqlQuery: 'select 2' } ] });
		expect(query.mock.calls).toEqual([
			[ 'begin;' ],
			[ 'select 1', [] ],
			[ 'select 2', [] ],
		]);
	});

	it('rejects the first query when begin fails, and only releases the client on rollback', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		const beginError = new Error('begin failed');
		const query = vi.fn().mockRejectedValueOnce(beginError).mockResolvedValue({ rows: [] });
		const { release } = mockPool(driver, query);
		const errorListener = vi.fn();
		driver.on('error', errorListener);

		const transaction = await driver.startTransaction();
		const first = transaction.query('select 1', []);
		const second = transaction.query('select 2', []);

		// Attach both rejection handlers at once, so neither rejection is ever unhandled
		await Promise.all([
			expect(first).rejects.toBe(beginError),
			expect(second).rejects.toBe(beginError),
		]);
		expect(query.mock.calls).toEqual([ [ 'begin;' ] ]);
		expect(errorListener).toHaveBeenCalledOnce();
		expect(errorListener).toHaveBeenCalledWith(expect.objectContaining({ error: beginError, query: 'begin;' }));

		// Committing after a failed begin rejects and leaves releasing the client to the rollback
		await expect(transaction.commit()).rejects.toBe(beginError);
		expect(release).not.toHaveBeenCalled();

		await transaction.rollback();
		expect(query.mock.calls).toEqual([ [ 'begin;' ] ]);
		expect(release).toHaveBeenCalledOnce();
	});

	it('runs a query that waits for begin when the commit starts, before the commit', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		let finishBegin: () => void = () => {};
		const query = vi.fn((sqlQuery: string) => {
			if (sqlQuery == 'begin;') return new Promise((resolve) => {
				finishBegin = () => resolve({ rows: [] });
			});
			return Promise.resolve({ rows: [] });
		});
		const { release } = mockPool(driver, query);

		const transaction = await driver.startTransaction();
		const waitingQuery = transaction.query('update x set y = 1', []);
		const commit = transaction.commit();
		await drainMicrotasks();
		finishBegin();

		await waitingQuery;
		await commit;
		expect(query.mock.calls).toEqual([
			[ 'begin;' ],
			[ 'update x set y = 1', [] ],
			[ 'commit' ],
		]);
		expect(release).toHaveBeenCalledOnce();
	});

	it('releases the client after a failed begin inside inTransaction', async () => {
		const db = new Farstorm(connectionDetails, {});
		const beginError = new Error('begin failed');
		const query = vi.fn().mockRejectedValueOnce(beginError).mockResolvedValue({ rows: [] });
		const { release } = mockPool((db as unknown as { driver: PostgresqlDriver }).driver, query);
		db.on('error', () => {});

		await expect(db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`select 1`);
		})).rejects.toBe(beginError);

		expect(query.mock.calls).toEqual([ [ 'begin;' ] ]);
		expect(release).toHaveBeenCalledOnce();
	});

	it('keeps the transaction error and closes the connection when the rollback fails', async () => {
		const db = new Farstorm(connectionDetails, {});
		const queryError = new Error('query failed');
		const rollbackError = new Error('rollback failed');
		const query = vi.fn((sqlQuery: string) => {
			if (sqlQuery == 'select 1') return Promise.reject(queryError);
			if (sqlQuery == 'rollback') return Promise.reject(rollbackError);
			return Promise.resolve({ rows: [] });
		});
		const { release } = mockPool((db as unknown as { driver: PostgresqlDriver }).driver, query);
		db.on('error', () => {});

		await expect(db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`select 1`);
		})).rejects.toBe(queryError);

		// The pool closes a connection that is released with an error
		expect(release).toHaveBeenCalledOnce();
		expect(release).toHaveBeenCalledWith(rollbackError);
	});

	it('rejects the commit and closes the connection when the connection is lost after the last query', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		const { query, release, client } = mockPool(driver);
		const connectionError = new Error('Connection terminated unexpectedly');

		const transaction = await driver.startTransaction();
		await transaction.query('select 1', []);
		// Without an `error` listener on the client, this emit throws. For a real client, that stops the process.
		client.emit('error', connectionError);

		await expect(transaction.commit()).rejects.toBe(connectionError);
		await transaction.rollback();

		// A lost connection gets no `commit` and no `rollback`
		expect(query.mock.calls).toEqual([ [ 'begin;' ], [ 'select 1', [] ] ]);
		expect(release).toHaveBeenCalledOnce();
		expect(release).toHaveBeenCalledWith(connectionError);
		expect(client.listenerCount('error')).toBe(0);
	});

	it('takes no connection and sends no SQL for after-commit listeners that return without querying', async () => {
		const db = new Farstorm(connectionDetails, {});
		const { query, release, connect } = mockPool((db as unknown as { driver: PostgresqlDriver }).driver);

		// Each listener transaction ends right after its listener returns. Spy on inTransaction to wait for that
		// instead of polling, so the test does not depend on timing.
		const listenerTransactions: Promise<unknown>[] = [];
		const inTransaction = db.inTransaction.bind(db);
		const listenerTransactionsStarted = new Promise<void>((resolve) => {
			vi.spyOn(db, 'inTransaction').mockImplementation((executor, config) => {
				const transaction = inTransaction(executor, config);
				listenerTransactions.push(transaction);
				if (listenerTransactions.length == 3) resolve();
				return transaction;
			});
		});
		const listener1 = vi.fn().mockResolvedValue(undefined);
		const listener2 = vi.fn().mockResolvedValue(undefined);

		await db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`select 1`);
		}, { afterCommitListeners: [ listener1, listener2 ] });

		await listenerTransactionsStarted;
		await Promise.all(listenerTransactions);
		expect(listener1).toHaveBeenCalledOnce();
		expect(listener2).toHaveBeenCalledOnce();
		expect(connect).toHaveBeenCalledOnce();
		expect(release).toHaveBeenCalledOnce();
		expect(query.mock.calls).toEqual([
			[ 'begin;' ],
			[ 'select 1', [] ],
			[ 'commit' ],
		]);
	});
	it('rolls back by waiting for a connection that a query still waits for, and then releases it', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		const { query, release, connect } = mockPool(driver);
		let giveConnection: () => void = () => {};
		connect.mockImplementation(() => new Promise((resolve) => {
			giveConnection = () => resolve(mockPooledClient(query, release));
		}));

		const transaction = await driver.startTransaction();
		const pendingQuery = transaction.query('select 1', []);
		let rolledBack = false;
		const rollback = transaction.rollback().then(() => {
			rolledBack = true;
		});
		await drainMicrotasks();
		expect(rolledBack).toBe(false);
		expect(release).not.toHaveBeenCalled();

		giveConnection();
		await rollback;
		await pendingQuery;
		expect(query.mock.calls).toEqual([
			[ 'begin;' ],
			[ 'select 1', [] ],
			[ 'rollback' ],
		]);
		expect(release).toHaveBeenCalledOnce();
	});

	it('rejects a query after the transaction ended, without taking a connection', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		const { connect } = mockPool(driver);

		const committed = await driver.startTransaction();
		await committed.commit();
		await expect(committed.query('select 1', [])).rejects.toThrow('already been committed or rolled back');

		const rolledBack = await driver.startTransaction();
		await rolledBack.rollback();
		await expect(rolledBack.query('select 1', [])).rejects.toThrow('already been committed or rolled back');

		expect(connect).not.toHaveBeenCalled();
	});

	describe('when no connection can be acquired', () => {
		afterEach(() => {
			// Remove the 30-second timer of the connection timeout, which would otherwise end the test process
			vi.clearAllTimers();
			vi.useRealTimers();
		});

		// Gives a Farstorm instance whose pool never gives a connection. The fake timers skip the waits between the retries.
		function setup() {
			vi.useFakeTimers({ toFake: [ 'setTimeout', 'clearTimeout' ] });
			const db = new Farstorm(connectionDetails, {});
			const connectionError = new Error('connection refused');
			const { query, release, connect } = mockPool((db as unknown as { driver: PostgresqlDriver }).driver);
			connect.mockRejectedValue(connectionError);
			const errorListener = vi.fn();
			db.on('error', errorListener);
			return { db, connectionError, query, release, connect, errorListener };
		}

		// Runs the transaction and lets the timers of all retries expire, but not the 30-second connection timeout
		async function run<T>(transaction: Promise<T>) {
			const settled = transaction.then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			);
			await vi.advanceTimersByTimeAsync(10_000);
			return settled;
		}

		it('runs the executor, rejects the first query, and ends the transaction without SQL', async () => {
			const { db, connectionError, query, release, connect, errorListener } = setup();
			const executorStarted = vi.fn();

			const result = await run(db.inTransaction(async ({ nativeQuery }) => {
				executorStarted();
				await nativeQuery(sql`select 1`);
			}));

			expect(result).toEqual({ error: connectionError });
			expect(executorStarted).toHaveBeenCalledOnce();
			expect(connect).toHaveBeenCalledTimes(10);
			expect(query).not.toHaveBeenCalled();
			expect(release).not.toHaveBeenCalled();
			expect(errorListener).toHaveBeenCalledWith(expect.objectContaining({ message: 'Error in transaction', error: connectionError }));
		});

		it('rejects the transaction even when the executor catches the query error', async () => {
			const { db, connectionError, query, release, connect } = setup();

			const result = await run(db.inTransaction(async ({ nativeQuery }) => {
				await nativeQuery(sql`select 1`).catch(() => undefined);
				await nativeQuery(sql`select 2`).catch(() => undefined);
				return 'result';
			}));

			// The second query and the commit get the error of the first acquisition, without trying again
			expect(result).toEqual({ error: connectionError });
			expect(connect).toHaveBeenCalledTimes(10);
			expect(query).not.toHaveBeenCalled();
			expect(release).not.toHaveBeenCalled();
		});
	});
});
