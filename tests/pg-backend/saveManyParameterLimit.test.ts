import { describe, expect, it } from 'vitest';
import { Farstorm, defineEntity, defineField, defineIdField, sql } from '../../src/main.js';

// PostgreSQL accepts at most 65,535 bind parameters in one statement
const MAX_BIND_PARAMETERS = 65535;

describe('Postgres: saveMany above the bind parameter limit', () => {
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
			BulkItem: defineEntity({
				fields: {
					id: defineIdField(),
					name: defineField('string', false),
					note: defineField('string', true),
				},
			}),
			BulkTag: defineEntity({
				fields: {
					id: defineIdField(),
					name: defineField('string', false),
				},
			}),
		} as const);

		await db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`drop table if exists "bulk_item", "bulk_tag" cascade`);
			await nativeQuery(sql`create table "bulk_item" (id bigserial primary key, name character varying not null, note character varying)`);
			await nativeQuery(sql`create table "bulk_tag" (id bigserial primary key, name character varying not null)`);
		});

		return {
			db,
			cleanup: async () => {
				await db.inTransaction(async ({ nativeQuery }) => {
					await nativeQuery(sql`drop table if exists "bulk_item", "bulk_tag" cascade`);
				});
			},
		};
	}

	function insertStatements(queries: { query: string, params: any[] }[], table: string) {
		return queries.filter(q => q.query.includes(`insert into "${table}"`));
	}

	it('inserts a batch with more parameters than PostgreSQL accepts in one statement', async () => {
		const { db, cleanup } = await setup();
		const input = Array.from({ length: 40000 }, (_, i) => ({ name: 'n' + i, note: 'x' }));

		const actual = await db.inTransaction(async ({ saveMany, nativeQuery, transactionStatistics }) => {
			const saved = await saveMany('BulkItem', input);
			const countRows = await nativeQuery(sql`select count(*) as count from "bulk_item"`);
			return {
				saved,
				stored: Number(countRows[0].count),
				statements: insertStatements(transactionStatistics.queries, 'bulk_item'),
			};
		});

		expect(actual.stored).toBe(40000);
		expect(actual.saved.map(item => item.name)).toEqual(input.map(item => item.name));
		// Two columns, so 32,767 rows for each statement
		expect(actual.statements.map(statement => statement.params.length)).toEqual([ 65534, 14466 ]);

		await cleanup();
	});

	it('uses one statement up to the limit and splits after it', async () => {
		const { db, cleanup } = await setup();

		const statementCounts = await db.inTransaction(async ({ saveMany, transactionStatistics }) => {
			// One writable column, so each row uses exactly one parameter
			await saveMany('BulkTag', Array.from({ length: MAX_BIND_PARAMETERS }, (_, i) => ({ name: 'a' + i })));
			const atLimit = insertStatements(transactionStatistics.queries, 'bulk_tag').length;

			await saveMany('BulkTag', Array.from({ length: MAX_BIND_PARAMETERS + 1 }, (_, i) => ({ name: 'b' + i })));
			const aboveLimit = insertStatements(transactionStatistics.queries, 'bulk_tag').length - atLimit;

			return { atLimit, aboveLimit };
		});

		expect(statementCounts).toEqual({ atLimit: 1, aboveLimit: 2 });

		await cleanup();
	});
});
