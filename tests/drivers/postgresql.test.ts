import { describe, expect, it, vi } from 'vitest';
import { PostgresqlDriver } from '../../src/drivers/postgresql.js';
import { Farstorm, sql } from '../../src/main.js';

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
	const connect = vi.fn().mockResolvedValue({ query, release });
	Object.assign(driver, { pool: { connect } });
	return { query, release, connect };
}

describe('PostgreSQL driver', () => {
	it('configures SSL without certificate verification when SSL is enabled', () => {
		const driver = new PostgresqlDriver({ ...connectionDetails, ssl: true });
		const pool = (driver as unknown as { pool: { options: { ssl: unknown } } }).pool;

		expect(pool.options.ssl).toEqual({ rejectUnauthorized: false });
	});

	it('retries connection acquisition and starts a read-only transaction on the first query', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		const query = vi.fn().mockResolvedValue({ rows: [] });
		const release = vi.fn();
		const connect = vi.fn()
			.mockRejectedValueOnce(new Error('connection unavailable'))
			.mockResolvedValue({ query, release });
		Object.assign(driver, { pool: { connect } });

		const transaction = await driver.startTransaction({ readOnly: true });

		expect(connect).toHaveBeenCalledTimes(2);
		expect(query).not.toHaveBeenCalled();

		await transaction.query('select 1', []);
		expect(query.mock.calls).toEqual([
			[ 'begin; set transaction read only;' ],
			[ 'select 1', [] ],
		]);

		await transaction.rollback();
		expect(query).toHaveBeenLastCalledWith('rollback');
		expect(release).toHaveBeenCalledOnce();
	});

	it('sends no begin and no commit when a transaction runs no query', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		const { query, release } = mockPool(driver);

		const transaction = await driver.startTransaction();
		await transaction.commit();

		expect(query).not.toHaveBeenCalled();
		expect(release).toHaveBeenCalledOnce();
	});

	it('sends no begin and no rollback when a transaction that ran no query rolls back', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		const { query, release } = mockPool(driver);

		const transaction = await driver.startTransaction();
		await transaction.rollback();

		expect(query).not.toHaveBeenCalled();
		expect(release).toHaveBeenCalledOnce();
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

	it('shares one begin between concurrent first queries', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		let finishBegin: () => void = () => {};
		const query = vi.fn((sqlQuery: string) => {
			if (sqlQuery == 'begin;') return new Promise((resolve) => {
				finishBegin = () => resolve({ rows: [] });
			});
			return Promise.resolve({ rows: [ { sqlQuery } ] });
		});
		mockPool(driver, query);

		const transaction = await driver.startTransaction();
		const first = transaction.query('select 1', []);
		const second = transaction.query('select 2', []);
		await new Promise(resolve => setTimeout(resolve, 0));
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

	it('rejects a query that starts after the rollback started, and does not send it', async () => {
		const driver = new PostgresqlDriver(connectionDetails);
		const { query, release } = mockPool(driver);

		const transaction = await driver.startTransaction();
		await transaction.query('select 1', []);
		const rollback = transaction.rollback();
		await expect(transaction.query('update x set y = 1', [])).rejects.toThrow('ORM-1000');
		await rollback;

		expect(query.mock.calls).toEqual([
			[ 'begin;' ],
			[ 'select 1', [] ],
			[ 'rollback' ],
		]);
		expect(release).toHaveBeenCalledOnce();
	});

	it('rejects a query that waits for begin when the commit starts', async () => {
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
		finishBegin();

		await expect(waitingQuery).rejects.toThrow('ORM-1000');
		await commit;
		expect(query.mock.calls).toEqual([
			[ 'begin;' ],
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

	it('sends no SQL for after-commit listeners that return without querying', async () => {
		const db = new Farstorm(connectionDetails, {});
		const { query, release, connect } = mockPool((db as unknown as { driver: PostgresqlDriver }).driver);
		const listener1 = vi.fn().mockResolvedValue(undefined);
		const listener2 = vi.fn().mockResolvedValue(undefined);

		// The main transaction and both listener transactions each release their client.
		// Wait for the third release instead of polling, so the test does not depend on timing.
		let releases = 0;
		const allReleased = new Promise<void>((resolve) => {
			release.mockImplementation(() => {
				releases++;
				if (releases == 3) resolve();
			});
		});

		await db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`select 1`);
		}, { afterCommitListeners: [ listener1, listener2 ] });

		await allReleased;
		expect(release).toHaveBeenCalledTimes(3);
		expect(listener1).toHaveBeenCalledOnce();
		expect(listener2).toHaveBeenCalledOnce();
		expect(connect).toHaveBeenCalledTimes(3);
		expect(query.mock.calls).toEqual([
			[ 'begin;' ],
			[ 'select 1', [] ],
			[ 'commit' ],
		]);
	});
});
