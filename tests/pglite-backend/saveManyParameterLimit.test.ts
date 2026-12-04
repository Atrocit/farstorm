import { describe, expect, it } from 'vitest';
import { Farstorm, defineEntity, defineField, defineIdField, sql } from '../../src/main.js';

// PGlite fails on statements with more than 32,767 bind parameters, which is lower than the PostgreSQL limit of 65,535
const MAX_BIND_PARAMETERS = 32767;

const entityDefinitions = {
	Item: defineEntity({
		fields: {
			id: defineIdField(),
			name: defineField('string', false),
			note: defineField('string', true),
		},
	}),
	Tag: defineEntity({
		fields: {
			id: defineIdField(),
			name: defineField('string', false),
		},
	}),
} as const;

async function setup(options: { auditLogging?: boolean } = {}) {
	const db = new Farstorm({ type: 'pglite' }, entityDefinitions);
	await db.inTransaction(async ({ nativeQuery }) => {
		await nativeQuery(sql`create table "item" (id bigserial primary key, name character varying not null, note character varying)`);
		await nativeQuery(sql`create table "tag" (id bigserial primary key, name character varying not null)`);
		await nativeQuery(sql`
			create table "audit_log" (
				id bigserial primary key,
				timestamp timestamp with time zone not null,
				transaction_id bigint not null,
				"table" character varying not null,
				entity_id bigint not null,
				type character varying not null,
				diff jsonb not null,
				metadata jsonb not null
			)
		`);
	});
	if (options.auditLogging) await db.enableAuditLogging();
	return db;
}

function insertStatements(queries: { query: string, params: any[] }[], table: string) {
	return queries.filter(q => q.query.includes(`insert into "${table}"`));
}

describe('PGLite: saveMany above the bind parameter limit', () => {
	it('inserts a batch with more parameters than PostgreSQL accepts in one statement', async () => {
		const db = await setup();
		const input = Array.from({ length: 40000 }, (_, i) => ({ name: 'n' + i, note: 'x' }));

		const actual = await db.inTransaction(async ({ saveMany, nativeQuery, transactionStatistics }) => {
			const saved = await saveMany('Item', input);
			const countRows = await nativeQuery(sql`select count(*) as count from "item"`);
			return {
				saved,
				stored: Number(countRows[0].count),
				statements: insertStatements(transactionStatistics.queries, 'item'),
			};
		});

		expect(actual.stored).toBe(40000);
		expect(actual.saved.map(item => item.name)).toEqual(input.map(item => item.name));
		expect(new Set(actual.saved.map(item => item.id)).size).toBe(40000);
		// Two columns, so 16,383 rows for each statement
		expect(actual.statements.map(statement => statement.params.length)).toEqual([ 32766, 32766, 14468 ]);
	});

	it('uses one statement up to the limit and splits after it', async () => {
		const db = await setup();

		const statementCounts = await db.inTransaction(async ({ saveMany, transactionStatistics }) => {
			// One writable column, so each row uses exactly one parameter
			await saveMany('Tag', Array.from({ length: MAX_BIND_PARAMETERS }, (_, i) => ({ name: 'a' + i })));
			const atLimit = insertStatements(transactionStatistics.queries, 'tag').length;

			await saveMany('Tag', Array.from({ length: MAX_BIND_PARAMETERS + 1 }, (_, i) => ({ name: 'b' + i })));
			const aboveLimit = insertStatements(transactionStatistics.queries, 'tag').length - atLimit;

			return { atLimit, aboveLimit };
		});

		expect(statementCounts).toEqual({ atLimit: 1, aboveLimit: 2 });
	});

	it('writes a nullable column in every chunk when only a later chunk has a value for it', async () => {
		const db = await setup();
		const input = Array.from({ length: 40000 }, (_, i) => ({ name: 'n' + i, note: i == 39999 ? 'last' : null }));

		const actual = await db.inTransaction(async ({ saveMany, nativeQuery }) => {
			const saved = await saveMany('Item', input);
			const notes = await nativeQuery(sql`select note, count(*) as count from "item" group by note order by note`);
			return { saved, notes };
		});

		expect(actual.saved).toHaveLength(40000);
		expect(actual.saved[39999].note).toBe('last');
		expect(actual.saved[0].note).toBeNull();
		expect(actual.notes.map(row => ({ note: row.note, count: Number(row.count) }))).toEqual([
			{ note: 'last', count: 1 },
			{ note: null, count: 39999 },
		]);
	});

	it('writes an audit log entry for every row of every chunk', async () => {
		const db = await setup({ auditLogging: true });
		const input = Array.from({ length: 40000 }, (_, i) => ({ name: 'n' + i, note: 'x' }));

		const actual = await db.inTransaction(async ({ saveMany, nativeQuery }) => {
			const saved = await saveMany('Item', input);
			const auditRows = await nativeQuery(sql`select count(*) as count, count(distinct transaction_id) as transactions from "audit_log" where "table" = 'item' and type = 'INSERT'`);
			return { saved: saved.length, audited: Number(auditRows[0].count), transactions: Number(auditRows[0].transactions) };
		});

		expect(actual).toEqual({ saved: 40000, audited: 40000, transactions: 1 });
	});

	it('returns more rows than fit in one spread call', async () => {
		const db = await setup();
		const input = Array.from({ length: 200000 }, (_, i) => ({ name: 'n' + i }));

		const saved = await db.inTransaction(async ({ saveMany }) => saveMany('Tag', input));

		expect(saved).toHaveLength(200000);
		expect(saved[0].name).toBe('n0');
		expect(saved[199999].name).toBe('n199999');
	});

	it('rolls back every chunk when a later chunk fails', async () => {
		const db = await setup();
		await db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`alter table "item" add constraint "item_name_not_bad" check (name <> 'bad')`);
		});

		const input = Array.from({ length: 40000 }, (_, i) => ({ name: i == 39999 ? 'bad' : 'n' + i, note: 'x' }));
		await expect(db.inTransaction(async ({ saveMany }) => saveMany('Item', input))).rejects.toThrow();

		const stored = await db.inTransaction(async ({ nativeQuery }) => {
			const countRows = await nativeQuery(sql`select count(*) as count from "item"`);
			return Number(countRows[0].count);
		});
		expect(stored).toBe(0);
	});
});
