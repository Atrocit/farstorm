import { describe, expect, it, vi } from 'vitest';
import { Farstorm, sql } from '../../src/main.js';
import { defineEntity, defineField, defineIdField } from '../../src/entities/BaseEntity';

describe('Postgres: parallel branches in a transaction', () => {
	async function setup() {
		const db = new Farstorm({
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
			'ParallelAccount': defineEntity({
				fields: {
					id: defineIdField(),
					balance: defineField('number', false),
				},
			}),
		});
		db.on('error', vi.fn());

		await db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`drop table if exists "parallel_account";`);
			await nativeQuery(sql`create table "parallel_account" (id bigserial primary key, balance bigint not null);`);
			await nativeQuery(sql`insert into "parallel_account" (balance) values (1), (2), (3);`);
		});

		return {
			db,
			balances: () => db.inTransaction(async ({ nativeQuery }) => {
				const rows = await nativeQuery(sql`select id, balance from "parallel_account" order by id;`);
				return rows.map(row => row.balance);
			}),
			cleanup: () => db.inTransaction(async ({ nativeQuery }) => {
				await nativeQuery(sql`drop table "parallel_account";`);
			}),
		};
	}

	it('does not commit writes of other branches after one branch fails', async () => {
		const { db, balances, cleanup } = await setup();

		const lateWrites: Promise<unknown>[] = [];
		await expect(db.inTransaction(async orm => {
			// Account 999 does not exist, so its branch rejects while the other branches still run
			await Promise.all([ '999', '1', '2' ].map(id => {
				const branch = (async () => {
					const account = await orm.findOne('ParallelAccount', id);
					await orm.saveOne('ParallelAccount', { ...account, balance: account.balance + 1000 });
				})();
				lateWrites.push(branch.catch(e => e));
				return branch;
			}));
		})).rejects.toThrow('ORM-1200');

		// The writes that the other branches start after the failure must reject, not run outside the transaction
		const branchResults = await Promise.all(lateWrites);
		expect(branchResults[1]).toMatchObject({ message: expect.stringContaining('ORM-1000') });
		expect(branchResults[2]).toMatchObject({ message: expect.stringContaining('ORM-1000') });

		expect(await balances()).toEqual([ 1, 2, 3 ]);
		await cleanup();
	});
});
