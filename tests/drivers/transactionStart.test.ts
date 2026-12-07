import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { PgLiteDriver } from '../../src/drivers/pglite.js';
import { PostgresqlDriver } from '../../src/drivers/postgresql.js';
import type { Driver } from '../../src/drivers/Driver.js';
import { Farstorm } from '../../src/main.js';
import { drainMicrotasks } from '../testHelpers.js';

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
	const connect = vi.fn().mockResolvedValue({ query, release });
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

	it('requests no connection before the pending promise chains and nextTick callbacks finish', async () => {
		const { driver, requestConnection } = create();

		const started = driver.startTransaction();
		expect(requestConnection).not.toHaveBeenCalled();

		await drainMicrotasks();
		expect(requestConnection).not.toHaveBeenCalled();

		const transaction = await started;
		expect(requestConnection).toHaveBeenCalledOnce();
		await transaction.commit();
	});

	it('requests the connection after callbacks that were scheduled earlier with setImmediate', async () => {
		const { driver, requestConnection } = create();
		const earlierCallback = vi.fn();

		setImmediate(earlierCallback);
		const transaction = await driver.startTransaction();

		expect(earlierCallback).toHaveBeenCalledOnce();
		expect(earlierCallback.mock.invocationCallOrder[0]).toBeLessThan(requestConnection.mock.invocationCallOrder[0]);
		await transaction.commit();
	});

	it('gives transactions their connection in the order in which they start', async () => {
		const { driver, requestConnection } = create();
		const order: number[] = [];

		await Promise.all([ 0, 1, 2 ].map(async (index) => {
			const transaction = await driver.startTransaction();
			order.push(index);
			await transaction.commit();
		}));

		expect(order).toEqual([ 0, 1, 2 ]);
		expect(requestConnection).toHaveBeenCalledTimes(3);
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
		await (await driver.startTransaction()).commit();
		const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

		const transaction = await driver.startTransaction();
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

	it('start before a transaction that starts immediately after the commit requests its connection', async () => {
		const { db, connect, query, release } = setup();
		const events: string[] = [];
		connect.mockImplementation(async () => {
			events.push('connection request');
			return { query, release };
		});

		let transactionalListenerDone: () => void = () => {};
		const allDone = new Promise<void>((resolve) => {
			transactionalListenerDone = resolve;
		});

		await db.inTransaction(async () => {}, {
			afterCommitListeners: [ async () => {
				events.push('transactional listener');
				transactionalListenerDone();
			} ],
			afterCommitListenersNonTransactional: [ async () => {
				events.push('non-transactional listener');
			} ],
		});
		events.length = 0;

		await db.inTransaction(async () => {
			events.push('next transaction');
		});
		await allDone;

		expect(events).toEqual([
			// The listeners are dispatched first
			'non-transactional listener',
			// Then the next transaction gets its connection, before the transaction of the listener
			'connection request',
			'next transaction',
			'connection request',
			'transactional listener',
		]);
	});
});
