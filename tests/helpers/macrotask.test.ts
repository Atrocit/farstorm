import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextMacrotask, scheduleMacrotask } from '../../src/helpers/macrotask.js';
import { drainMicrotasks } from '../testHelpers.js';

describe('scheduleMacrotask', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('runs the callback after the pending promise chains and nextTick callbacks', async () => {
		const callback = vi.fn();
		const done = new Promise<void>((resolve) => {
			callback.mockImplementation(() => resolve());
		});

		scheduleMacrotask(callback);
		expect(callback).not.toHaveBeenCalled();

		await drainMicrotasks();
		expect(callback).not.toHaveBeenCalled();

		await done;
		expect(callback).toHaveBeenCalledOnce();
	});

	it('runs callbacks in the order in which they were scheduled, after earlier setImmediate callbacks', async () => {
		const order: string[] = [];
		setImmediate(() => order.push('earlier setImmediate'));
		scheduleMacrotask(() => order.push('first'));
		scheduleMacrotask(() => order.push('second'));
		await nextMacrotask();

		expect(order).toEqual([ 'earlier setImmediate', 'first', 'second' ]);
	});

	it('sets no timer when setImmediate is available', async () => {
		const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

		await nextMacrotask();

		expect(setTimeoutSpy).not.toHaveBeenCalled();
	});

	it('falls back to a timer of 0 ms when setImmediate is not available', async () => {
		vi.stubGlobal('setImmediate', undefined);
		const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
		const callback = vi.fn();
		const done = new Promise<void>((resolve) => {
			callback.mockImplementation(() => resolve());
		});

		scheduleMacrotask(callback);
		expect(setTimeoutSpy).toHaveBeenCalledExactlyOnceWith(callback, 0);
		expect(callback).not.toHaveBeenCalled();

		await drainMicrotasks();
		expect(callback).not.toHaveBeenCalled();

		await done;
		expect(callback).toHaveBeenCalledOnce();
	});
});
