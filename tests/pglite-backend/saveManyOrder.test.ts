import { describe, expect, it } from 'vitest';
import { Farstorm, defineEntity, defineField, defineIdField, defineReadonlyField, sql } from '../../src/main.js';

const entityDefinitions = {
	Item: defineEntity({
		fields: {
			id: defineIdField(),
			name: defineField('string', false),
		},
	}),
	ReadModel: defineEntity({
		fields: {
			id: defineIdField(),
			computedValue: defineReadonlyField('string', false),
		},
	}),
} as const;

async function setup() {
	const db = new Farstorm({ type: 'pglite' }, entityDefinitions);
	await db.inTransaction(async ({ nativeQuery }) => {
		await nativeQuery(sql`create table "item" (id bigserial primary key, name character varying not null);`);
		await nativeQuery(sql`create table "read_model" (id bigserial primary key, computed_value character varying not null default 'current');`);
	});
	return db;
}

describe('PGLite: saveMany result order', () => {
	it('returns new and existing entities in input order', async () => {
		const db = await setup();
		const [ a, b ] = await db.inTransaction(({ saveMany }) => saveMany('Item', [ { name: 'a' }, { name: 'b' } ]));

		const names = await db.inTransaction(async ({ saveMany }) => {
			const saved = await saveMany('Item', [ { name: 'new1' }, { ...b, name: 'b2' }, { name: 'new2' }, { ...a, name: 'a2' }, { name: 'new3' } ]);
			return saved.map(s => s.name);
		});

		expect(names).toEqual([ 'new1', 'b2', 'new2', 'a2', 'new3' ]);
	});

	it('returns updated and refreshed entities with their own IDs in input order', async () => {
		const db = await setup();
		const [ r1, r2 ] = await db.inTransaction(({ saveMany }) => saveMany('ReadModel', [ {}, {} ]));
		const [ i1, i2 ] = await db.inTransaction(({ saveMany }) => saveMany('Item', [ { name: 'i1' }, { name: 'i2' } ]));

		const ids = await db.inTransaction(async ({ saveMany }) => {
			const savedReadModels = await saveMany('ReadModel', [ {}, { id: r2.id }, {}, { id: r1.id } ]);
			const savedItems = await saveMany('Item', [ { ...i2, name: 'i2b' }, { name: 'i3' }, { ...i1, name: 'i1b' } ]);
			return {
				readModels: savedReadModels.map(s => s.id),
				items: savedItems.map(s => [ s.id, s.name ]),
			};
		});

		expect(ids.readModels).toHaveLength(4);
		expect(ids.readModels[1]).toBe(r2.id);
		expect(ids.readModels[3]).toBe(r1.id);
		expect(new Set(ids.readModels).size).toBe(4);
		expect(ids.items).toEqual([ [ i2.id, 'i2b' ], [ expect.any(String), 'i3' ], [ i1.id, 'i1b' ] ]);
	});

	it('pairs each input with its output by index', async () => {
		const db = await setup();
		const existing = await db.inTransaction(({ saveMany }) => saveMany('Item', Array.from({ length: 20 }, (_, i) => ({ name: `existing-${i}` }))));

		const pairs = await db.inTransaction(async ({ saveMany }) => {
			const inputs = Array.from({ length: 40 }, (_, i) => i % 2 == 0 ? { ...existing[i / 2], name: `updated-${i}` } : { name: `new-${i}` });
			const saved = await saveMany('Item', inputs);
			return inputs.map((input, i) => [ input.name, saved[i].name ]);
		});

		for (const [ inputName, outputName ] of pairs) expect(outputName).toBe(inputName);
	});

	it('returns multi-row insert rows in the order of the values list', async () => {
		const db = await setup();
		const names = Array.from({ length: 100 }, (_, i) => `item-${String(99 - i).padStart(3, '0')}`);

		const saved = await db.inTransaction(({ saveMany }) => saveMany('Item', names.map(name => ({ name }))));

		expect(saved.map(s => s.name)).toEqual(names);
		const ids = saved.map(s => Number(s.id));
		expect(ids).toEqual([ ...ids ].sort((x, y) => x - y));
	});

	it('still leaves out null and undefined input items', async () => {
		const db = await setup();
		const saved = await db.inTransaction(({ saveMany }) => saveMany('Item', [ { name: 'a' }, null as any, { name: 'b' }, undefined as any ]));
		expect(saved.map(s => s.name)).toEqual([ 'a', 'b' ]);
	});

	it('still leaves out entities with an ID that does not exist', async () => {
		const db = await setup();
		const [ a ] = await db.inTransaction(({ saveMany }) => saveMany('Item', [ { name: 'a' } ]));
		const [ r ] = await db.inTransaction(({ saveMany }) => saveMany('ReadModel', [ {} ]));

		const actual = await db.inTransaction(async ({ saveMany }) => {
			const items = await saveMany('Item', [ { id: '999999', name: 'missing' }, { name: 'new' }, { ...a, name: 'a2' } ]);
			const readModels = await saveMany('ReadModel', [ { id: '999999' }, { id: r.id } ]);
			return { items: items.map(s => s.name), readModels: readModels.map(s => s.id) };
		});

		expect(actual).toEqual({ items: [ 'new', 'a2' ], readModels: [ r.id ] });
	});

	it('returns one row for each update when the same ID is saved twice', async () => {
		const db = await setup();
		const [ a ] = await db.inTransaction(({ saveMany }) => saveMany('Item', [ { name: 'a' } ]));

		const names = await db.inTransaction(async ({ saveMany }) => {
			const saved = await saveMany('Item', [ { ...a, name: 'first' }, { name: 'new' }, { ...a, name: 'second' } ]);
			return saved.map(s => s.name);
		});

		expect(names).toEqual([ 'first', 'new', 'second' ]);
	});
});
