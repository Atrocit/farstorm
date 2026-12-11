import { EventEmitter } from 'node:events';
import { isOrmRelationGetter } from '../src/relations/ormRelationGetter';

export function hideRelations<T>(input: T): T {
	const output = {} as T;
	for (const key in input) {
		if (!isOrmRelationGetter(input, key)) {
			output[key] = input[key];
		}
	}
	return output;
}

/**
 * Lets all pending promise continuations and process.nextTick callbacks run, without a wait for a later macrotask.
 * Timers, setImmediate callbacks and I/O callbacks do not run during this wait.
 */
export async function drainMicrotasks(): Promise<void> {
	for (let round = 0; round < 3; round++) {
		for (let i = 0; i < 100; i++) await Promise.resolve();
		await new Promise<void>((resolve) => {
			process.nextTick(resolve);
		});
	}
}

/**
 * A client as the pool of the PostgreSQL driver gives it out. It emits events like a real client.
 */
export function mockPooledClient<Query, Release>(query: Query, release: Release) {
	return Object.assign(new EventEmitter(), { query, release });
}
