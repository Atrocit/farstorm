import { describe, expect, it, vi } from 'vitest';
import { Farstorm, sql } from '../../src/main.js';

// Replaces the driver with one whose commit and rollback stay pending until the test ends them
function setup() {
	const db = new Farstorm({ type: 'dummy', runQuery: vi.fn(async () => ({ rows: [] })) }, {});
	const query = vi.fn(async () => ({ rows: [] }));
	let endCommit: () => void = () => {};
	let endRollback: () => void = () => {};
	let markCommitStarted: () => void = () => {};
	let markRollbackStarted: () => void = () => {};
	const commitStarted = new Promise<void>(resolve => { markCommitStarted = resolve; });
	const rollbackStarted = new Promise<void>(resolve => { markRollbackStarted = resolve; });
	const commit = vi.fn(() => {
		markCommitStarted();
		return new Promise<void>(resolve => { endCommit = resolve; });
	});
	const rollback = vi.fn(() => {
		markRollbackStarted();
		return new Promise<void>(resolve => { endRollback = resolve; });
	});
	Object.assign(db, { driver: { startTransaction: vi.fn(async () => ({ query, commit, rollback })) } });
	db.on('error', vi.fn());

	return {
		db, query, commit, rollback,
		commitStarted, rollbackStarted,
		endCommit: () => endCommit(), endRollback: () => endRollback(),
	};
}

describe('Dummy backend: queries after the transaction closes', () => {
	it('rejects a query that a parallel branch starts while the rollback runs', async () => {
		const { db, query, rollback, rollbackStarted, endRollback } = setup();
		const executorError = new Error('executor failed');

		let continueBranch: () => void = () => {};
		const branchCanContinue = new Promise<void>(resolve => { continueBranch = resolve; });
		let branch: Promise<unknown> = Promise.resolve();

		const transaction = db.inTransaction(async ({ nativeQuery }) => {
			branch = (async () => {
				await branchCanContinue;
				await nativeQuery(sql`update account set balance = 1001`);
			})();
			throw executorError;
		});

		await rollbackStarted;
		continueBranch();
		await expect(branch).rejects.toThrow('ORM-1000');

		endRollback();
		await expect(transaction).rejects.toBe(executorError);
		expect(query).not.toHaveBeenCalled();
		expect(rollback).toHaveBeenCalledOnce();
	});

	it('rejects a query that a branch which is not awaited starts while the commit runs', async () => {
		const { db, query, commit, rollback, commitStarted, endCommit } = setup();

		let continueBranch: () => void = () => {};
		const branchCanContinue = new Promise<void>(resolve => { continueBranch = resolve; });
		let branch: Promise<unknown> = Promise.resolve();

		const transaction = db.inTransaction(async ({ nativeQuery }) => {
			branch = (async () => {
				await branchCanContinue;
				await nativeQuery(sql`update account set balance = 1001`);
			})();
			branch.catch(() => {});
			return 'result';
		});

		await commitStarted;
		continueBranch();
		await expect(branch).rejects.toThrow('ORM-1000');

		endCommit();
		await expect(transaction).resolves.toBe('result');
		expect(query).not.toHaveBeenCalled();
		expect(commit).toHaveBeenCalledOnce();
		expect(rollback).not.toHaveBeenCalled();
	});

	it('rolls back after a failed commit', async () => {
		const db = new Farstorm({ type: 'dummy', runQuery: vi.fn(async () => ({ rows: [] })) }, {});
		const commitError = new Error('commit failed');
		const commit = vi.fn(async () => { throw commitError; });
		const rollback = vi.fn(async () => undefined);
		Object.assign(db, { driver: { startTransaction: vi.fn(async () => ({ query: vi.fn(async () => ({ rows: [] })), commit, rollback })) } });
		db.on('error', vi.fn());

		await expect(db.inTransaction(async () => 'result')).rejects.toBe(commitError);
		expect(rollback).toHaveBeenCalledOnce();
	});
});
