import { afterEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { Farstorm, sql } from '../../src/main.js';

describe('Postgres: connection acquisition', () => {
	// The test files share one process, and a pool keeps an idle connection open. Close each pool, so that
	// these tests do not use up the connection limit of the database for the test files that follow.
	const pools: Pool[] = [];
	afterEach(async () => {
		await Promise.all(pools.splice(0).map(pool => pool.end()));
	});

	async function setup(poolSize: number) {
		const db = new Farstorm({
			type: 'postgresql',
			host: process.env['DB_HOST'] ?? 'localhost',
			port: Number(process.env['DB_PORT'] ?? '5432'),
			username: process.env['DB_USERNAME'] ?? '',
			password: process.env['DB_PASSWORD'] ?? '',
			database: process.env['DB_NAME'] ?? '',
			appName: 'farstormTests',
			ssl: false,
			poolSize,
		}, {});
		const pool = (db as unknown as { driver: { pool: Pool } }).driver.pool;
		pools.push(pool);

		await db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`drop table if exists connection_test;`);
			await nativeQuery(sql`create table connection_test (id bigint primary key);`);
		});

		const cleanUp = async () => {
			await db.inTransaction(async ({ nativeQuery }) => {
				await nativeQuery(sql`drop table connection_test;`);
			});
		};

		return { db, pool, cleanUp };
	}

	// Resolves when the client of the next transaction sees that its connection ended. This listens for `end` and not
	// for `error`, because an `error` listener here would hide an `error` event that the driver does not handle.
	function nextClientEnded(pool: Pool) {
		return new Promise<void>((resolve) => {
			pool.once('acquire', client => client.once('end', resolve));
		});
	}

	// Closes a connection from the side of the database, through a second connection
	async function terminateConnection(db: Farstorm<{}>, pid: number) {
		await db.inTransaction(({ nativeQuery }) => nativeQuery(sql`select pg_terminate_backend(${pid});`));
	}

	// All connections are back in the pool, and no transaction waits for one
	function expectAllConnectionsReleased(pool: Pool) {
		expect(pool.waitingCount).toBe(0);
		expect(pool.idleCount).toBe(pool.totalCount);
	}

	it('lets a transaction that has not queried yet wait for another transaction on a pool of one connection', async () => {
		const { db, pool, cleanUp } = await setup(1);

		const rows = await db.inTransaction(async ({ nativeQuery }) => {
			// This transaction holds no connection yet, so the other transaction can use it
			await db.inTransaction(({ nativeQuery: otherNativeQuery }) => otherNativeQuery(sql`insert into connection_test (id) values (1);`));
			return nativeQuery(sql`select id from connection_test;`);
		});

		expect(rows.map(row => Number(row.id))).toEqual([ 1 ]);
		expectAllConnectionsReleased(pool);
		await cleanUp();
	});

	it('recovers from a pool exhausted by open transactions and their after-commit listeners', async () => {
		const poolSize = 2;
		const { db, pool, cleanUp } = await setup(poolSize);
		let maxConnections = 0;
		const trackConnections = () => {
			maxConnections = Math.max(maxConnections, pool.totalCount);
		};
		let listenersDone = 0;
		let allListenersDoneResolve: () => void = () => {};
		const allListenersDone = new Promise<void>((resolve) => {
			allListenersDoneResolve = resolve;
		});
		const listenerDone = () => {
			listenersDone++;
			if (listenersDone == 20) allListenersDoneResolve();
		};

		await Promise.all(Array.from({ length: 10 }, (_, index) => db.inTransaction(async ({ nativeQuery }) => {
			// Work outside the database before the first query
			await new Promise((resolve) => {
				setTimeout(resolve, 10 - index);
			});
			await nativeQuery(sql`insert into connection_test (id) values (${index});`);
			trackConnections();
			// Hold the connection while other transactions wait for one
			await new Promise((resolve) => {
				setTimeout(resolve, 5);
			});
			await nativeQuery(sql`select count(*) from connection_test;`);
		}, {
			afterCommitListeners: [
				async (_changes, { nativeQuery }) => {
					await nativeQuery(sql`insert into connection_test (id) values (${100 + index});`);
					trackConnections();
					listenerDone();
				},
				// A listener that does not query
				async () => {
					listenerDone();
				},
			],
		})));
		await allListenersDone;

		const rows = await db.inTransaction(({ nativeQuery }) => nativeQuery(sql`select id from connection_test order by id;`));
		expect(rows.map(row => Number(row.id))).toEqual([
			...Array.from({ length: 10 }, (_, index) => index),
			...Array.from({ length: 10 }, (_, index) => 100 + index),
		]);
		expect(maxConnections).toBeLessThanOrEqual(poolSize);
		expectAllConnectionsReleased(pool);
		await cleanUp();
	});

	it('rolls back and releases the connection when a query fails', async () => {
		const { db, pool, cleanUp } = await setup(1);
		db.on('error', () => {});

		await expect(db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`insert into connection_test (id) values (1);`);
			await nativeQuery(sql`select * from table_that_does_not_exist;`);
		})).rejects.toThrow();
		expectAllConnectionsReleased(pool);

		// The pool of one connection still works, and the insert was rolled back
		const rows = await db.inTransaction(({ nativeQuery }) => nativeQuery(sql`select id from connection_test;`));
		expect(rows).toEqual([]);
		await cleanUp();
	});

	it('rejects the transaction and keeps the pool intact when the connection is lost between two queries', async () => {
		const { db, pool, cleanUp } = await setup(2);
		db.on('error', () => {});
		const connectionEnded = nextClientEnded(pool);

		await expect(db.inTransaction(async ({ nativeQuery }) => {
			const [ { pid } ] = await nativeQuery(sql`select pg_backend_pid() as pid;`);
			await terminateConnection(db, pid);
			await connectionEnded;
			await nativeQuery(sql`select 1;`);
		})).rejects.toThrow('terminating connection due to administrator command');
		expectAllConnectionsReleased(pool);

		const rows = await db.inTransaction(({ nativeQuery }) => nativeQuery(sql`select 1 as value;`));
		expect(rows).toEqual([ { value: 1 } ]);
		await cleanUp();
	});

	it('rejects the transaction and keeps the pool intact when the connection is lost during a query', async () => {
		const { db, pool, cleanUp } = await setup(2);
		db.on('error', () => {});

		await expect(db.inTransaction(async ({ nativeQuery }) => {
			const [ { pid } ] = await nativeQuery(sql`select pg_backend_pid() as pid;`);
			// Wait for the two, so the second connection is back in the pool before this transaction ends
			const [ longQuery ] = await Promise.allSettled([
				nativeQuery(sql`select pg_sleep(60);`),
				terminateConnection(db, pid),
			]);
			if (longQuery.status == 'rejected') throw longQuery.reason;
		})).rejects.toThrow('terminating connection due to administrator command');
		expectAllConnectionsReleased(pool);

		const rows = await db.inTransaction(({ nativeQuery }) => nativeQuery(sql`select 1 as value;`));
		expect(rows).toEqual([ { value: 1 } ]);
		await cleanUp();
	});
});
