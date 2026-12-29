import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { PgLiteDriver } from '../../src/drivers/pglite.js';
import { PostgresqlDriver } from '../../src/drivers/postgresql.js';
import type { Driver } from '../../src/drivers/Driver.js';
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
function mockPool(driver: PostgresqlDriver) {
	const query = vi.fn().mockResolvedValue({ rows: [] });
	const release = vi.fn();
	const connect = vi.fn().mockResolvedValue(mockPooledClient(query, release));
	Object.assign(driver, { pool: { connect } });
	return { query, release, connect };
}

// Each driver comes with a mock that records the moment at which a transaction requests its connection
const drivers: { name: string, create: () => { driver: Driver, requestConnection: Mock } }[] = [
	{
		name: 'PostgreSQL',
		create: () => {
			const driver = new PostgresqlDriver(connectionDetails);
			return { driver, requestConnection: mockPool(driver).connect };
		},
	},
	{
		name: 'PGlite',
		create: () => {
			const driver = new PgLiteDriver({ type: 'pglite' });
			// PGlite has one connection, a transaction requests it with pglite.transaction()
			const pglite = (driver as unknown as { pglite: { transaction: (...args: any[]) => any } }).pglite;
			return { driver, requestConnection: vi.spyOn(pglite, 'transaction') as Mock };
		},
	},
];

describe.each(drivers)('$name driver: start of a transaction', ({ create }) => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('starts after the pending promise chains and nextTick callbacks finish', async () => {
		const { driver } = create();
		const startedTransaction = vi.fn();

		const started = driver.startTransaction().then((transaction) => {
			startedTransaction();
			return transaction;
		});
		await drainMicrotasks();
		expect(startedTransaction).not.toHaveBeenCalled();

		const transaction = await started;
		await transaction.commit();
	});

	it('starts after callbacks that were scheduled earlier with setImmediate', async () => {
		const { driver } = create();
		const earlierCallback = vi.fn();

		setImmediate(earlierCallback);
		const transaction = await driver.startTransaction();

		expect(earlierCallback).toHaveBeenCalledOnce();
		await transaction.commit();
	});

	it('requests the connection on the first query, not when the transaction starts', async () => {
		const { driver, requestConnection } = create();

		const transaction = await driver.startTransaction();
		expect(requestConnection).not.toHaveBeenCalled();

		await transaction.query('select 1', []);
		await transaction.query('select 2', []);
		expect(requestConnection).toHaveBeenCalledOnce();
		await transaction.commit();
	});

	it('requests no connection for a transaction that runs no query', async () => {
		const { driver, requestConnection } = create();

		await (await driver.startTransaction()).commit();
		await (await driver.startTransaction()).rollback();

		expect(requestConnection).not.toHaveBeenCalled();
	});

	it('starts transactions in the order in which they are started', async () => {
		const { driver } = create();
		const order: number[] = [];

		await Promise.all([ 0, 1, 2 ].map(async (index) => {
			const transaction = await driver.startTransaction();
			order.push(index);
			await transaction.commit();
		}));

		expect(order).toEqual([ 0, 1, 2 ]);
	});

	it('lets a transaction query while an earlier transaction that has not queried stays open', async () => {
		const { driver, requestConnection } = create();

		const earlier = await driver.startTransaction();
		const later = await driver.startTransaction();
		await later.query('select 1', []);
		await later.commit();
		expect(requestConnection).toHaveBeenCalledOnce();

		await earlier.query('select 1', []);
		await earlier.commit();
		expect(requestConnection).toHaveBeenCalledTimes(2);
	});

	it('lets timers run when transactions start in a loop', async () => {
		const { driver } = create();

		// Start one transaction first, so that the one-time startup work of the driver is not in the loop
		await (await driver.startTransaction()).commit();

		let timerFired = false;
		const timer = setTimeout(() => {
			timerFired = true;
		}, 0);

		// A loop that never gives the event loop a turn would continue until the time limit.
		// The time limit only makes sure that this test fails, instead of hangs, in that case.
		const timeLimit = Date.now() + 2000;
		while (!timerFired && Date.now() < timeLimit) {
			const transaction = await driver.startTransaction();
			await transaction.commit();
		}
		clearTimeout(timer);

		expect(timerFired).toBe(true);
	});

	it('sets no short timer for a transaction', async () => {
		const { driver } = create();
		const first = await driver.startTransaction();
		await first.query('select 1', []);
		await first.commit();
		const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

		const transaction = await driver.startTransaction();
		await transaction.query('select 1', []);
		await transaction.commit();

		// The PostgreSQL driver sets one long timer, which warns when the pool gives no connection in 30 seconds
		const shortTimers = setTimeoutSpy.mock.calls.filter(([ , delay ]) => (delay ?? 0) < 1000);
		expect(shortTimers).toEqual([]);
	});
});

describe('After-commit listeners', () => {
	function setup() {
		const db = new Farstorm(connectionDetails, {});
		const pool = mockPool((db as unknown as { driver: PostgresqlDriver }).driver);
		return { db, ...pool };
	}

	it('start after the code that awaits the transaction continues', async () => {
		const { db } = setup();
		const listener = vi.fn().mockResolvedValue(undefined);
		const listenerStarted = new Promise<void>((resolve) => {
			listener.mockImplementation(async () => resolve());
		});

		await db.inTransaction(async () => {}, { afterCommitListenersNonTransactional: [ listener ] });
		expect(listener).not.toHaveBeenCalled();

		await drainMicrotasks();
		expect(listener).not.toHaveBeenCalled();

		await listenerStarted;
		expect(listener).toHaveBeenCalledOnce();
	});

	it('start before a transaction that starts immediately after the commit runs its executor', async () => {
		const { db, connect, query, release } = setup();
		const events: string[] = [];
		connect.mockImplementation(async () => {
			events.push('connection request');
			return mockPooledClient(query, release);
		});

		let transactionalListenerDone: () => void = () => {};
		const allDone = new Promise<void>((resolve) => {
			transactionalListenerDone = resolve;
		});

		await db.inTransaction(async () => {}, {
			afterCommitListeners: [ async (_changes, { nativeQuery }) => {
				events.push('transactional listener');
				await nativeQuery(sql`select 1`);
				transactionalListenerDone();
			} ],
			afterCommitListenersNonTransactional: [ async () => {
				events.push('non-transactional listener');
			} ],
		});
		expect(events).toEqual([]);

		await db.inTransaction(async ({ nativeQuery }) => {
			events.push('next transaction');
			await nativeQuery(sql`select 1`);
		});
		await allDone;

		expect(events).toEqual([
			// The listeners are dispatched first
			'non-transactional listener',
			// Then the executor of the next transaction runs, before the transaction of the listener.
			// Each transaction requests its connection on its first query.
			'next transaction',
			'connection request',
			'transactional listener',
			'connection request',
		]);
	});
});
