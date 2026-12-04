import { afterEach, describe, expect, it, vi } from 'vitest';
import { Farstorm, sql } from '../../src/main.js';

const listenerErrorMessage = 'Uncaught error in afterCommit listener';

describe('PGLite: afterCommit listeners', () => {
	const unhandledRejections: unknown[] = [];
	const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);

	afterEach(() => {
		process.off('unhandledRejection', onUnhandledRejection);
		unhandledRejections.length = 0;
	});

	async function setup() {
		process.on('unhandledRejection', onUnhandledRejection);
		const db = new Farstorm({ type: 'pglite' }, {});
		await db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`create table after_commit_test (id bigint primary key);`);
		});
		const emitSpy = vi.spyOn(db, 'emit');
		return { db, emitSpy };
	}

	async function waitForListenerError(emitSpy: ReturnType<typeof vi.spyOn>) {
		await vi.waitFor(() => {
			expect(emitSpy).toHaveBeenCalledWith('error', expect.objectContaining({ message: listenerErrorMessage }));
		});
		// Give a rejected promise time to be reported as unhandled
		await new Promise(resolve => { setTimeout(resolve, 10); });
	}

	it('rolls back a transactional listener that writes and then throws', async () => {
		const { db, emitSpy } = await setup();
		const errorListener = vi.fn();
		db.on('error', errorListener);
		const expectedError = new Error('listener failed');

		await db.inTransaction(async ({ nativeQuery }) => {
			await nativeQuery(sql`insert into after_commit_test (id) values (1);`);
		}, {
			afterCommitListeners: [ async (_changes, { nativeQuery }) => {
				await nativeQuery(sql`insert into after_commit_test (id) values (2);`);
				throw expectedError;
			} ],
		});

		await waitForListenerError(emitSpy);

		const rows = await db.inTransaction(({ nativeQuery }) => nativeQuery(sql`select id from after_commit_test order by id;`));
		expect(rows.map(row => Number(row.id))).toEqual([ 1 ]);
		expect(errorListener).toHaveBeenCalledWith(expect.objectContaining({ message: listenerErrorMessage, error: expectedError }));
		expect(unhandledRejections).toEqual([]);
	});

	it('does not cause an unhandled rejection when a transactional listener fails without an error listener', async () => {
		const { db, emitSpy } = await setup();

		await db.inTransaction(async () => {}, {
			afterCommitListeners: [ async () => { throw new Error('listener failed'); } ],
		});

		await waitForListenerError(emitSpy);
		expect(unhandledRejections).toEqual([]);
	});

	it('does not cause an unhandled rejection when a non-transactional listener fails without an error listener', async () => {
		const { db, emitSpy } = await setup();

		await db.inTransaction(async () => {}, {
			afterCommitListenersNonTransactional: [ async () => { throw new Error('listener failed'); } ],
		});

		await waitForListenerError(emitSpy);
		expect(unhandledRejections).toEqual([]);
	});

	it('reports a non-transactional listener that throws synchronously', async () => {
		const { db, emitSpy } = await setup();
		const errorListener = vi.fn();
		db.on('error', errorListener);
		const expectedError = new Error('listener failed');

		await db.inTransaction(async () => {}, {
			afterCommitListenersNonTransactional: [ (() => { throw expectedError; }) as any ],
		});

		await waitForListenerError(emitSpy);
		expect(errorListener).toHaveBeenCalledWith(expect.objectContaining({ message: listenerErrorMessage, error: expectedError }));
		expect(unhandledRejections).toEqual([]);
	});
});
