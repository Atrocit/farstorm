/**
 * Runs the callback in a later macrotask of the event loop.
 *
 * Before the callback runs, the event loop finishes the synchronous code that is running now, all microtasks
 * (promise continuations), all `process.nextTick` callbacks, and all callbacks that were scheduled earlier through
 * this function or `setImmediate`. Callbacks run in the order in which they were scheduled.
 *
 * This uses `setImmediate`, because Node.js changes `setTimeout(callback, 0)` to a timer of 1 ms.
 * Environments without `setImmediate`, such as browsers, fall back to `setTimeout(callback, 0)`.
 */
export function scheduleMacrotask(callback: () => void): void {
	if (typeof setImmediate == 'function') {
		setImmediate(callback);
	} else {
		setTimeout(callback, 0);
	}
}

/**
 * Returns a promise that resolves in a later macrotask of the event loop, see `scheduleMacrotask`
 */
export function nextMacrotask(): Promise<void> {
	return new Promise((resolve) => {
		scheduleMacrotask(resolve);
	});
}
