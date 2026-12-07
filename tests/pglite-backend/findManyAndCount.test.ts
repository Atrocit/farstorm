import { describe, expect, it } from 'vitest';
import { Farstorm, defineEntity, defineField, defineIdField, sql } from '../../src/main.js';

const entityDefinitions = {
	Item: defineEntity({
		fields: {
			id: defineIdField(),
			name: defineField('string', false),
		},
	}),
} as const;

describe('PGLite: findManyAndCount', () => {
	async function setup() {
		const db = new Farstorm({ type: 'pglite' }, entityDefinitions);
		await db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`create table "item" (id bigserial primary key, name character varying not null)`);
			await nativeQuery(sql`insert into "item" (name) select 'Item ' || i from generate_series(1, 5) as i`);
		});
		return db;
	}

	it('gets the page and the total as a number in one query', async () => {
		const db = await setup();
		await db.inTransaction(async ({ findManyAndCount, transactionStatistics }) => {
			const result = await findManyAndCount('Item', { orderBy: sql`id asc`, offset: 1, limit: 2 });
			expect(transactionStatistics.queries).toHaveLength(1);
			expect(result.results.map(item => ({ id: item.id, name: item.name }))).toEqual([
				{ id: '2', name: 'Item 2' },
				{ id: '3', name: 'Item 3' },
			]);
			expect(result.total).toBe(5);
			expect(typeof result.total).toBe('number');
		});
	});

	it('gives the total as a number when the offset is past the last row', async () => {
		const db = await setup();
		await db.inTransaction(async ({ findManyAndCount }) => {
			const result = await findManyAndCount('Item', { orderBy: sql`id asc`, offset: 10, limit: 2 });
			expect(result).toEqual({ results: [], total: 5 });
			expect(typeof result.total).toBe('number');
		});
	});

	it('counts the same rows as count() when an id is null', async () => {
		const db = new Farstorm({ type: 'pglite' }, entityDefinitions);
		await db.inTransaction(async ({ nativeQuery }) => {
			// No primary key, so the id can be null
			await nativeQuery(sql`create table "item" (id bigint, name character varying not null)`);
			await nativeQuery(sql`insert into "item" (id, name) values (1, 'a'), (null, 'b'), (2, 'c')`);
		});

		await db.inTransaction(async ({ findManyAndCount, count }) => {
			// The "or" also checks that the where clause is kept together
			const where = sql`name = ${'b'} or name = ${'a'}`;
			const result = await findManyAndCount('Item', { where, orderBy: sql`name asc`, offset: 0, limit: 10 });
			expect(result.results.map(item => item.name)).toEqual([ 'a', 'b' ]);
			expect(result.total).toBe(await count('Item', { where }));
			expect(result.total).toBe(1);
		});
	});

	it('accepts a where clause that ends with a comment', async () => {
		const db = await setup();
		await db.inTransaction(async ({ findManyAndCount }) => {
			const result = await findManyAndCount('Item', { where: sql`name = ${'Item 2'} -- only the second item` });
			expect(result.results.map(item => item.name)).toEqual([ 'Item 2' ]);
			expect(result.total).toBe(1);
		});
	});
});
