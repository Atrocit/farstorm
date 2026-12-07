import { describe, expect, it } from 'vitest';
import {
	type BaseEntityDefinitions, type ConnectionDetails, type DbFunctions, defineEntity, defineIdField, Farstorm, type FindManyOptions, type FindOneOptions,
	type NonTransactionalEventListener, OrmError, SchemaValidationError, type SqlStatement, type TransactionalEventListener, type TransactionConfig,
} from '../src/main.js';

const entities = {
	User: defineEntity({
		fields: { id: defineIdField() },
	}),
} satisfies BaseEntityDefinitions;

describe('package exports', () => {
	it('exports the error classes', () => {
		expect(new SchemaValidationError('ORM-SV-3000', {})).toBeInstanceOf(Error);
	});

	it('puts the error code on OrmError', async () => {
		const connectionDetails: ConnectionDetails = { type: 'dummy', runQuery: async () => ({ rows: [] }) };
		const farstorm = new Farstorm(connectionDetails, entities);
		const findUser = (db: DbFunctions<typeof entities>, id: string, options?: FindOneOptions) => db.findOne('User', id, options);

		const error = await farstorm.inTransaction(db => findUser(db, 'missing')).catch(e => e);

		expect(error).toBeInstanceOf(OrmError);
		expect(error.code).toBe('ORM-1200');
	});

	it('exports the types that a caller needs', () => {
		const where: SqlStatement = { sql: 'true', params: [] };
		const options: FindManyOptions<typeof entities, typeof entities['User']> = { where };
		const beforeCommit: TransactionalEventListener<typeof entities> = async () => {};
		const afterCommit: NonTransactionalEventListener<typeof entities> = async () => {};
		const config: TransactionConfig<typeof entities> = { beforeCommitListeners: [ beforeCommit ], afterCommitListenersNonTransactional: [ afterCommit ] };

		expect(options.where).toBe(where);
		expect(config.beforeCommitListeners).toHaveLength(1);
	});
});
