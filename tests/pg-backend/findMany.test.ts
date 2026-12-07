import { describe, it, test, expect } from 'vitest';
import { Farstorm, sql } from '../../src/main.js';
import { defineEntity, defineField, defineIdField } from '../../src/entities/BaseEntity';
import { hideRelations } from '../testHelpers';

describe('Postgres: findMany', () => {
	// One instance for all tests: Farstorm cannot close its connection pool, and the pool keeps a connection open.
	// A new instance per test would use up the connections of the test database.
	function createDb() {
		return new Farstorm({
			type: 'postgresql',
			host: process.env['DB_HOST'] ?? 'localhost',
			port: Number(process.env['DB_PORT'] ?? '5432'),
			username: process.env['DB_USERNAME'] ?? '',
			password: process.env['DB_PASSWORD'] ?? '',
			database: process.env['DB_NAME'] ?? '',
			appName: 'farstormTests',
			ssl: false,
			poolSize: 2,
		}, {
			'Event': defineEntity({
				fields: {
					id: defineIdField(),
					name: defineField('string', false),
					createdAt: defineField('Date', false),
				},
				manyToOne: {
					organizer: { entity: 'User', nullable: false },
				},
			}),
			'User': defineEntity({
				fields: {
					id: defineIdField(),
					fullName: defineField('string', false),
					username: defineField('string', false),
				},
				oneToMany: {
					organizes: { entity: 'Event', inverse: 'organizer' },
				},
			}),
		});
	}
	let sharedDb: ReturnType<typeof createDb> | undefined;

	async function setup() {
		sharedDb ??= createDb();
		const db = sharedDb;

		await db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`begin;`);
			await nativeQuery(sql`drop table if exists "event", "user" cascade;`);

			await nativeQuery(sql`create table "user" (id bigserial primary key, full_name character varying not null, username character varying not null)`);
			await nativeQuery(sql`create table "event" (id bigserial primary key, name character varying not null, created_at timestamptz not null, organizer_id bigint not null references "user")`);
			await nativeQuery(sql`insert into "user" (full_name, username) values ('John Doe', 'john');`);
			await nativeQuery(sql`insert into "user" (full_name, username) values ('Bob Doe', 'bob');`);
			await nativeQuery(sql`insert into "event" (name, created_at, organizer_id) values ('Event 1', '2024-01-01T00:00:00Z', 1);`);
			await nativeQuery(sql`insert into "event" (name, created_at, organizer_id) values ('Event 2', '2024-01-01T00:00:00Z', 1);`);
			await nativeQuery(sql`insert into "event" (name, created_at, organizer_id) values ('Event 3', '2024-01-01T00:00:00Z', 1);`);
			await nativeQuery(sql`insert into "event" (name, created_at, organizer_id) values ('Event 4', '2024-01-01T00:00:00Z', 2);`);
		});

		return {
			db,
			cleanup: async () => {
				await db.inTransaction(async ({ nativeQuery }) => {
					await nativeQuery(sql`drop table if exists "event", "user" cascade;`);
					await nativeQuery(sql`rollback;`);
				});
			},
		};
	}

	it('findMany()', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findMany }) => {
			const events = await findMany('Event', {});
			expect(events.map(hideRelations)).toContainEqual({ id: '1', name: 'Event 1', createdAt: new Date('2024-01-01T00:00:00Z') });
			expect(events.map(hideRelations)).toContainEqual({ id: '2', name: 'Event 2', createdAt: new Date('2024-01-01T00:00:00Z') });
			expect(events.map(hideRelations)).toContainEqual({ id: '3', name: 'Event 3', createdAt: new Date('2024-01-01T00:00:00Z') });
			expect(events.map(hideRelations)).toContainEqual({ id: '4', name: 'Event 4', createdAt: new Date('2024-01-01T00:00:00Z') });
		});
		await cleanup();
	});

	it('findMany() with where clause', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findMany }) => {
			const events = await findMany('Event', { where: sql`organizer_id = 1` });
			expect(events.map(hideRelations)).toContainEqual({ id: '1', name: 'Event 1', createdAt: new Date('2024-01-01T00:00:00Z') });
			expect(events.map(hideRelations)).toContainEqual({ id: '2', name: 'Event 2', createdAt: new Date('2024-01-01T00:00:00Z') });
			expect(events.map(hideRelations)).toContainEqual({ id: '3', name: 'Event 3', createdAt: new Date('2024-01-01T00:00:00Z') });
			expect(events.map(hideRelations)).not.toContainEqual({ id: '4', name: 'Event 4', createdAt: new Date('2024-01-01T00:00:00Z') });
		});
		await cleanup();
	});

	it('findMany() with order by clause', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findMany }) => {
			const events = await findMany('Event', { orderBy: sql`id desc` });
			expect(events.map(hideRelations)).toEqual([
				{ id: '4', name: 'Event 4', createdAt: new Date('2024-01-01T00:00:00Z') },
				{ id: '3', name: 'Event 3', createdAt: new Date('2024-01-01T00:00:00Z') },
				{ id: '2', name: 'Event 2', createdAt: new Date('2024-01-01T00:00:00Z') },
				{ id: '1', name: 'Event 1', createdAt: new Date('2024-01-01T00:00:00Z') },
			]);
		});
	});

	it('findMany() with limit and offset', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findMany }) => {
			const events = await findMany('Event', { orderBy: sql`id asc`, offset: 1, limit: 2 });
			expect(events.map(hideRelations)).toEqual([
				{ id: '2', name: 'Event 2', createdAt: new Date('2024-01-01T00:00:00Z') },
				{ id: '3', name: 'Event 3', createdAt: new Date('2024-01-01T00:00:00Z') },
			]);
		});
	});

	it('findMany() with a weaker row lock', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findMany }) => {
			const events = await findMany('Event', {
				where: sql`id = 1`,
				lock: { mode: 'keyShare' },
			});
			expect(events.map(hideRelations)).toEqual([
				{ id: '1', name: 'Event 1', createdAt: new Date('2024-01-01T00:00:00Z') },
			]);
		});
		await cleanup();
	});

	it('findMany() skips rows locked by another transaction', async () => {
		const { db, cleanup } = await setup();
		let markLockAcquired!: () => void;
		let releaseLock!: () => void;
		const lockAcquired = new Promise<void>(resolve => { markLockAcquired = resolve; });
		const holdLock = new Promise<void>(resolve => { releaseLock = resolve; });
		const lockingTransaction = db.inTransaction(async ({ findOne }) => {
			await findOne('Event', '1', { lock: { mode: 'update' } });
			markLockAcquired();
			await holdLock;
		});
		await lockAcquired;

		try {
			await db.inTransaction(async ({ findMany }) => {
				const events = await findMany('Event', {
					orderBy: sql`id asc`,
					lock: { mode: 'update', wait: 'skipLocked' },
				});
				expect(events.map(hideRelations)).toEqual([
					{ id: '2', name: 'Event 2', createdAt: new Date('2024-01-01T00:00:00Z') },
					{ id: '3', name: 'Event 3', createdAt: new Date('2024-01-01T00:00:00Z') },
					{ id: '4', name: 'Event 4', createdAt: new Date('2024-01-01T00:00:00Z') },
				]);
			});
		} finally {
			releaseLock();
			await lockingTransaction;
			await cleanup();
		}
	});

	it('count() should count all entities or only matching entities', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ count }) => {
			expect(await count('Event')).toBe(4);
			expect(await count('Event', { where: sql`organizer_id = 1` })).toBe(3);
		});
		await cleanup();
	});

	it('findManyAndCount() should paginate results but count all matches', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findManyAndCount }) => {
			const result = await findManyAndCount('Event', {
				where: sql`organizer_id = 1`,
				orderBy: sql`id asc`,
				offset: 1,
				limit: 1,
			});

			expect(result.results.map(hideRelations)).toEqual([
				{ id: '2', name: 'Event 2', createdAt: new Date('2024-01-01T00:00:00Z') },
			]);
			expect(result.total).toBe(3);
		});
		await cleanup();
	});

	it('findManyAndCount() gets the page and the total in one query', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findManyAndCount, transactionStatistics }) => {
			const queriesBefore = transactionStatistics.queries.length;
			const result = await findManyAndCount('Event', {
				where: sql`organizer_id = ${1}`,
				orderBy: sql`id asc`,
				offset: 0,
				limit: 2,
			});

			expect(transactionStatistics.queries.length - queriesBefore).toBe(1);
			expect(result.total).toBe(3);
			expect(typeof result.total).toBe('number');
			expect(result.results.map(hideRelations)).toEqual([
				{ id: '1', name: 'Event 1', createdAt: new Date('2024-01-01T00:00:00Z') },
				{ id: '2', name: 'Event 2', createdAt: new Date('2024-01-01T00:00:00Z') },
			]);
			for (const event of result.results) expect(Object.keys(event)).not.toContain('__farstorm_total');
		});
		await cleanup();
	});

	it('findManyAndCount() without options gives all rows and the total', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findManyAndCount }) => {
			const result = await findManyAndCount('Event');
			expect(result.total).toBe(4);
			expect(result.results.map(e => e.id).sort()).toEqual([ '1', '2', '3', '4' ]);
		});
		await cleanup();
	});

	it('findManyAndCount() gives the total when the offset is past the last row', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findManyAndCount, transactionStatistics }) => {
			const queriesBefore = transactionStatistics.queries.length;
			const result = await findManyAndCount('Event', {
				where: sql`organizer_id = 1`,
				orderBy: sql`id asc`,
				offset: 10,
				limit: 2,
			});

			expect(transactionStatistics.queries.length - queriesBefore).toBe(2);
			expect(result).toEqual({ results: [], total: 3 });
		});
		await cleanup();
	});

	it('findManyAndCount() gives the total when the limit is 0', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findManyAndCount }) => {
			const result = await findManyAndCount('Event', { orderBy: sql`id asc`, offset: 0, limit: 0 });
			expect(result).toEqual({ results: [], total: 4 });
		});
		await cleanup();
	});

	it('findManyAndCount() gives a total of 0 in one query when no row matches', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findManyAndCount, transactionStatistics }) => {
			const queriesBefore = transactionStatistics.queries.length;
			const result = await findManyAndCount('Event', { where: sql`organizer_id = 99`, orderBy: sql`id asc`, offset: 0, limit: 10 });

			expect(transactionStatistics.queries.length - queriesBefore).toBe(1);
			expect(result).toEqual({ results: [], total: 0 });
		});
		await cleanup();
	});

	it('findManyAndCount() keeps the old behaviour for clauses that could change the single query', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findManyAndCount }) => {
			// A where clause that ends the statement
			const withSemicolon = await findManyAndCount('Event', { where: sql`organizer_id = ${1};` });
			expect(withSemicolon.results.map(e => e.id).sort()).toEqual([ '1', '2', '3' ]);
			expect(withSemicolon.total).toBe(3);

			// A where clause with its own limit
			const withLimit = await findManyAndCount('Event', { where: sql`organizer_id = 1 limit 2` });
			expect(withLimit.results).toHaveLength(2);
			expect(withLimit.total).toBe(3);

			// An order by clause with its own limit or offset
			const orderByLimit = await findManyAndCount('Event', { orderBy: sql`id asc limit 0` });
			expect(orderByLimit).toEqual({ results: [], total: 4 });
			const orderByOffset = await findManyAndCount('Event', { orderBy: sql`id asc offset 100` });
			expect(orderByOffset).toEqual({ results: [], total: 4 });

			// A where clause with a clause of its own after it
			const withWindow = await findManyAndCount('Event', { where: sql`organizer_id = 1 window w as ()`, orderBy: sql`id asc`, offset: 0, limit: 2 });
			expect(withWindow.results.map(e => e.id)).toEqual([ '1', '2' ]);
			expect(withWindow.total).toBe(3);

			// An order by clause that removes all rows
			const orderBySetReturning = await findManyAndCount('Event', { orderBy: sql`id, generate_series(1, 0)`, offset: 0, limit: 2 });
			expect(orderBySetReturning).toEqual({ results: [], total: 4 });
		});
		await cleanup();
	});

	it('findManyAndCount() sends the parameters of the where clause once', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findManyAndCount, transactionStatistics }) => {
			const result = await findManyAndCount('Event', {
				where: sql`organizer_id = ${1} and name <> ${'Event 1'}`,
				orderBy: sql`id asc`,
				offset: 1,
				limit: 5,
			});

			expect(result.results.map(e => e.id)).toEqual([ '3' ]);
			expect(result.total).toBe(2);
			expect(transactionStatistics.queries.at(-1)?.params).toEqual([ 1, 'Event 1', 1, 5 ]);
		});
		await cleanup();
	});

	it('findManyAndCount() accepts a where clause with as many parameters as findMany', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findManyAndCount }) => {
			// Three copies of these parameters would be more than the 65535 that PostgreSQL accepts
			const ids = Array.from({ length: 25000 }, (_, i) => String(i + 1));
			const where = { sql: `id in (${ids.map((_, i) => '$' + (i + 1)).join(', ')})`, params: ids };
			const result = await findManyAndCount('Event', { where, orderBy: sql`id asc`, offset: 0, limit: 2 });

			expect(result.results.map(e => e.id)).toEqual([ '1', '2' ]);
			expect(result.total).toBe(4);
		});
		await cleanup();
	});

	it('findManyAndCount() with a row lock uses two queries', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findManyAndCount, transactionStatistics }) => {
			const queriesBefore = transactionStatistics.queries.length;
			const result = await findManyAndCount('Event', {
				where: sql`organizer_id = 1`,
				orderBy: sql`id asc`,
				offset: 1,
				limit: 1,
				lock: { mode: 'update' },
			});

			expect(transactionStatistics.queries.length - queriesBefore).toBe(2);
			expect(result.results.map(e => e.id)).toEqual([ '2' ]);
			expect(result.total).toBe(3);
		});
		await cleanup();
	});

	it('findManyAndCount() gives entities that can be saved', async () => {
		const { db, cleanup } = await setup();
		await db.inTransaction(async ({ findManyAndCount, saveOne, nativeQuery }) => {
			const { results } = await findManyAndCount('Event', { orderBy: sql`id asc`, offset: 0, limit: 1 });
			const event = results[0];
			event.name = 'Renamed event';
			await saveOne('Event', event);

			const rows = await nativeQuery(sql`select * from "event" where id = 1`);
			expect(rows[0].name).toBe('Renamed event');
		});
		await cleanup();
	});
});
