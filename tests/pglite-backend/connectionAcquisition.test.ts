import { describe, expect, it } from 'vitest';
import { Farstorm, sql } from '../../src/main.js';

// PGlite has one connection, so each transaction that queries waits for all other transactions that queried before it
describe('PGLite: connection acquisition', () => {
	async function setup() {
		const db = new Farstorm({ type: 'pglite' }, {});
		await db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`create table connection_test (id bigint primary key);`);
		});
		return db;
	}

	it('lets a transaction that has not queried yet wait for another transaction', async () => {
		const db = await setup();

		const rows = await db.inTransaction(async ({ nativeQuery }) => {
			// This transaction holds no connection yet, so the other transaction can use it
			await db.inTransaction(({ nativeQuery: otherNativeQuery }) => otherNativeQuery(sql`insert into connection_test (id) values (1);`));
			return nativeQuery(sql`select id from connection_test;`);
		});

		expect(rows.map(row => Number(row.id))).toEqual([ 1 ]);
	});

	it('runs many concurrent transactions and their after-commit listeners to the end', async () => {
		const db = await setup();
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
			await new Promise((resolve) => {
				setTimeout(resolve, 1);
			});
			await nativeQuery(sql`select count(*) from connection_test;`);
		}, {
			afterCommitListeners: [
				async (_changes, { nativeQuery }) => {
					await nativeQuery(sql`insert into connection_test (id) values (${100 + index});`);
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
	});
});
