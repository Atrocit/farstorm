import format from 'pg-format';
import { ChangeTracker } from './transaction/ChangeTracker.js';
import { Driver, PGLITE_MAX_BIND_PARAMETERS } from './drivers/Driver.js';
import { ConnectionDetails as DummyConnectionDetails, DummyDriver } from './drivers/dummy.js';
import type { ConnectionDetails as PgLiteConnectionDetails } from './drivers/pglite.js';
import { ConnectionDetails as PgConnectionDetails, PostgresqlDriver } from './drivers/postgresql.js';
import { checkEntityDefinitions } from './entities/entityDefinitionsChecks.js';
import { EntityCache } from './transaction/EntityCache.js';
import { OrmError } from './errors/OrmError.js';
import { SchemaValidationError } from './errors/SchemaValidationError.js';
import EventEmitter from './helpers/MyEventEmitter.js';
import { scheduleMacrotask } from './helpers/macrotask.js';
import { mergeSql, sql, SqlStatement } from './helpers/sql.js';
import { RelationCache } from './transaction/RelationCache.js';
import { BaseEntityDefinitions } from './types/BaseEntityDefinitions.js';
import { EntityByName, EntityDefinition, EntityName } from './types/EntityTypes.js';
import { OutputTypeByName } from './types/OutputType.js';
import { camelCaseToSnakeCase, snakeCaseToCamelCase, suffixId } from './util/strings.js';
import { validateSchema as validateSchemaActual } from './tools/validateSchema.js';
import { InputTypeByName } from './types/InputType.js';
import { RawSqlType } from './types/RawSqlType.js';
import { isOrmRelationGetter, ormRelationGetter } from './relations/ormRelationGetter.js';
import { LazyRelationPromise } from './relations/LazyRelationPromise.js';
import { isNullable } from './entities/Nullable.js';

export type QueryStatsQuery = { query: string, params: any[], durationInMs: number };
export type QueryStats = { queries: QueryStatsQuery[] };

// Represents different parts of findMany queries
// We might add specifics here later for specific entities, hence the <E> type param
type WhereClause<ED extends BaseEntityDefinitions, E extends EntityDefinition<ED>> = SqlStatement;
type OrderByClause<ED extends BaseEntityDefinitions, E extends EntityDefinition<ED>> = SqlStatement;
type Offset = number;
type Limit = number;

export type RowLockMode = 'update' | 'noKeyUpdate' | 'share' | 'keyShare';
export type RowLockWait = 'wait' | 'noWait' | 'skipLocked';
export type RowLockOptions = {
	mode: RowLockMode,
	wait?: RowLockWait,
};

const rowLockModeSql: Record<RowLockMode, string> = {
	update: 'for update',
	noKeyUpdate: 'for no key update',
	share: 'for share',
	keyShare: 'for key share',
};

const rowLockWaitSql: Record<RowLockWait, string> = {
	wait: '',
	noWait: 'nowait',
	skipLocked: 'skip locked',
};

export type FindOneOptions = { lock?: RowLockOptions };

// Appends all items to the target array. Unlike target.push(...items), this does not overflow the call stack for large arrays.
function appendAll<T>(target: T[], items: T[]) {
	for (let i = 0; i < items.length; i++) target.push(items[i]);
}

// Describes the options for the findMany function
// Makes sure that you cannot set an offset/limit without also specifying an orderBy
export type FindManyOptions<ED extends BaseEntityDefinitions, E extends EntityDefinition<ED>> = { where?: WhereClause<ED, E>, orderBy?: OrderByClause<ED, E>, lock?: RowLockOptions } | { where?: WhereClause<ED, E>, orderBy: OrderByClause<ED, E>, lock?: RowLockOptions, offset: Offset, limit: Limit };

function whereClauseToSql<ED extends BaseEntityDefinitions, E extends EntityDefinition<ED>>(whereClause: WhereClause<ED, E>): SqlStatement {
	return whereClause; // this function will become more complicated later on
}

function orderByToSql<ED extends BaseEntityDefinitions, E extends EntityDefinition<ED>>(orderByClause: OrderByClause<ED, E>): SqlStatement {
	return orderByClause; // this function will become more complicated later on
}

// Names of the CTE and the extra column that findManyAndCount uses for the total amount of rows
const findManyCountCte = '__farstorm_count';
const findManyTotalColumn = '__farstorm_total';

// SQL in a where or order by clause that can change the meaning of the single findManyAndCount query: the end of a statement, or a clause of its own (such as limit, group by or for update).
// findManyAndCount then uses two queries, as before. A false match (for example a column named "limit") only costs a round trip.
const findManyAndCountUnsafeSql = /;|\b(order|group|having|window|limit|offset|fetch|for|union|intersect|except)\b/i;

// An order by clause with only column names (or positions) and sort directions, such as `"created_at" desc nulls last, id`
// Such a clause cannot remove rows, unlike for example a set-returning function.
const orderByTermSql = String.raw`("[^"]+"|\w+)(\.("[^"]+"|\w+))?(\s+(asc|desc))?(\s+nulls\s+(first|last))?`;
const simpleOrderBySql = new RegExp(`^\\s*${orderByTermSql}(\\s*,\\s*${orderByTermSql})*\\s*$`, 'i');

// True if the findManyAndCount query for these options gives no rows only when no row matches the where clause
function emptyPageMeansNoMatch<ED extends BaseEntityDefinitions, E extends EntityDefinition<ED>>(options: FindManyOptions<ED, E> | undefined): boolean {
	if (options == null) return true;
	if (options.orderBy != null && !simpleOrderBySql.test(options.orderBy.sql)) return false;
	const offset = 'offset' in options ? options.offset : null;
	const limit = 'limit' in options ? options.limit : null;
	return !(offset != null && offset > 0) && !(limit != null && limit <= 0);
}

function rowLockToSql(lock: RowLockOptions | undefined, entity: string, operation: string): SqlStatement {
	if (lock == null) return { sql: '', params: [] };

	const mode = rowLockModeSql[lock.mode];
	if (mode == null) throw new OrmError('ORM-1203', { entity, operation });

	const waitBehavior = lock.wait ?? 'wait';
	const wait = rowLockWaitSql[waitBehavior];
	if (wait == null) throw new OrmError('ORM-1204', { entity, operation });

	return { sql: `${mode} ${wait}`.trim(), params: [] };
}

type TransactionControls = {
	query: (query: string, params: any[]) => Promise<{ rows: any[] }>,
	commit: () => Promise<void>,
	rollback: () => Promise<void>,
};

export type DbFunctions<ED extends BaseEntityDefinitions> = {
	findOne: <N extends EntityName<ED>>(entityName: N, id: string, options?: FindOneOptions) => Promise<OutputTypeByName<ED>[N]>,
	findOneOrNull: <N extends EntityName<ED>>(entityName: N, id: string) => Promise<OutputTypeByName<ED>[N] | null>,
	findByIds: <N extends EntityName<ED>>(entityName: N, ids: string[]) => Promise<OutputTypeByName<ED>[N][]>,
	findMany: <N extends EntityName<ED>>(entityName: N, options: FindManyOptions<ED, EntityByName<ED, N>>) => Promise<OutputTypeByName<ED>[N][]>,
	count: <N extends EntityName<ED>>(entityName: N, options?: { where?: WhereClause<ED, EntityByName<ED, N>> }) => Promise<number>,
	findManyAndCount: <N extends EntityName<ED>>(entityName: N, options: FindManyOptions<ED, EntityByName<ED, N>>) => Promise<{ results: OutputTypeByName<ED>[N][], total: number }>,
	nativeQuery: (sqlStatement: SqlStatement) => Promise<any[]>,
	saveOne: <N extends EntityName<ED>>(entityName: N, entity: InputTypeByName<ED>[N]) => Promise<OutputTypeByName<ED>[N]>,
	saveMany: <N extends EntityName<ED>>(entityName: N, entities: InputTypeByName<ED>[N][]) => Promise<OutputTypeByName<ED>[N][]>,
	deleteByIds: <N extends EntityName<ED>>(entityName: N, ids: string[]) => Promise<void>,
	deleteMany: <N extends EntityName<ED>>(entityName: N, options: { where: WhereClause<ED, EntityByName<ED, N>> }) => Promise<void>,
	validateSchema: (schemaName?: string) => Promise<SchemaValidationResult>,
	readonly transactionStatistics: QueryStats,
};

export type TransactionalEventListener<ED extends BaseEntityDefinitions> = (changes: ChangeTracker<EntityName<ED>>, dbFunctions: DbFunctions<ED>) => Promise<void>;
export type NonTransactionalEventListener<ED extends BaseEntityDefinitions> = (changes: ChangeTracker<EntityName<ED>>, transactionConfig: TransactionConfig<ED>) => Promise<void>;
export type TransactionConfig<ED extends BaseEntityDefinitions> = {
	beforeCommitListeners?: TransactionalEventListener<ED>[],
	afterCommitListeners?: TransactionalEventListener<ED>[], // deprecated, use the non transactional version instead and manually control transaction semantics
	afterCommitListenersNonTransactional?: NonTransactionalEventListener<ED>[],
	auditMetadata?: any,	// will be persisted as metadata along side any audit logs, must be serializable to JSON
};

export type ConnectionDetails = PgConnectionDetails | PgLiteConnectionDetails | DummyConnectionDetails;

export type SchemaValidationResult =
	{
		valid: true,
		warnings: SchemaValidationError[],
	} | {
		valid: false,
		errors: SchemaValidationError[],
		warnings: SchemaValidationError[],
	};

export class Farstorm<const ED extends BaseEntityDefinitions> extends EventEmitter {
	private auditLoggingEnabled: boolean = false;
	private entityDefinitions: ED;
	private driver: Driver;

	constructor(connectionDetails: ConnectionDetails, entityDefinitions: ED) {
		super();

		this.entityDefinitions = entityDefinitions;
		if (connectionDetails.type == 'postgresql') {
			this.driver = new PostgresqlDriver(connectionDetails);
		} else if (connectionDetails.type == 'pglite') {
			this.driver = new (class LazyPgLiteDriver extends EventEmitter {
				private real: any | null = null;
				private cd: PgLiteConnectionDetails;
				readonly maxBindParameters = PGLITE_MAX_BIND_PARAMETERS;
				constructor(cd: PgLiteConnectionDetails) {
					super();
					this.cd = cd;
				}

				private async ensure() {
					if (this.real) return this.real;
					try {
						const mod = await import('./drivers/pglite.js');
						this.real = new mod.PgLiteDriver(this.cd);
						// proxy events
						this.real.on('error', (...args: any[]) => this.emit('error', ...args));
						this.real.on('warning', (...args: any[]) => this.emit('warning', ...args));
						return this.real;
					} catch (e) {
						throw new Error("PgLite driver not available. Install '@electric-sql/pglite' to use the pglite backend.");
					}
				}

				async startTransaction(options?: { readOnly?: boolean }) {
					const d = await this.ensure();
					return d.startTransaction(options);
				}
			})(connectionDetails as PgLiteConnectionDetails);
		} else if (connectionDetails.type == 'dummy') {
			this.driver = new DummyDriver(connectionDetails);
		} else {
			throw new Error('Unsupported connection type');
		}

		// Patch emitted errors/warnings through
		if (this.driver != null) {
			this.driver.on('error', (...args) => this.emit('error', ...args));
			this.driver.on('warning', (...args) => this.emit('warning', ...args));
		}

		// Check the entity definitions
		checkEntityDefinitions(entityDefinitions);
	}

	/**
	 * Enable audit logging from this point onwards
	 * It is important that before this function gets called, the appropriate audit_log table format is created
	 * This is the responsibility of the caller, this function will only validate a valid table exists
	 * If a correct table exists to log the audit events, from here on out the ORM will log all inserts/updates
	 * IMPORTANT: inserts/updates/deletions through native queries will not be tracked by the audit log system
	 */
	async enableAuditLogging() {
		// const tx = await this.driver.startTransaction();

		// try {
		// 	// Run schema validation with a fictive entity to validate the schema is actually what we expect
		// 	const result = await validateSchemaActual({
		// 		AuditLog: defineEntity({
		// 			fields: {
		// 				id: defineIdField(),
		// 				timestamp: defineField('Date', false),
		// 				transactionId: defineField('number', false),
		// 				table: defineField('string', false),
		// 				entityId: defineField('number', false),
		// 				type: defineCustomField(false, x => x as ('INSERT' | 'UPDATE' | 'DELETE'), x => x),
		// 				diff: defineCustomField(false, x => x, x => x),
		// 				metadata: defineCustomField(false, x => x, x => x),
		// 			},
		// 		}),
		// 	}, statement => tx.query(statement.sql, statement.params).then(r => r.rows));
		// 	if (!result.valid) {
		// 		this.auditLoggingEnabled = false;
		// 		throw Error('Cannot enable audit logging due to schema mismatch');
		// 	}
		this.auditLoggingEnabled = true;
		// } finally {
		// 	tx.commit();
		// }
	}

	/**
	 * Disables audit logging
	 */
	async disableAuditLogging() {
		this.auditLoggingEnabled = false;
	}

	/**
	* Starts a new transaction with a number of functions to apply certain operations
	* @param executor The function which gets passed the various operations one can do
	* @param transactionConfig Configuration settings, like before and after commit listeners
	*/
	async inTransaction<P>(executor: (dbFunctions: DbFunctions<ED>) => Promise<P>, transactionConfig?: TransactionConfig<ED>): Promise<P> {
		let transactionControls: TransactionControls | null = null;
		const auditMetadata = transactionConfig?.auditMetadata ?? {};

		// Local entity cache, this is where we store all entities that are fetched during the transaction
		const localCache: EntityCache<EntityName<ED>, RawSqlType<ED, ED[EntityName<ED>]>> = new EntityCache();

		// This variable tracks the number of relations not served from cache (e.g. fetched from db) during the transaction
		// This is useful for debugging and performance optimization. Repeated relation cache busting is problematic and should be solved.
		let relationCacheMisses = 0;

		// This is the relations cache, if a record exists for a specific relation, that means it was fetch before AND is current
		const ownedRelationCache: RelationCache<EntityName<ED>, string, string[]> = new RelationCache();
		const inverseRelationCache: RelationCache<EntityName<ED>, string, { ids: string[], inverseMap: Record<string, { id: string }[]> }> = new RelationCache();

		// Keep track of the stuff we inserted/updated/deleted within this transaction, log number of queries etc.
		const queryStatistics: QueryStats = { queries: [] };

		// The dummy driver does not run the SQL, so the results of its queries do not have to agree with each other
		const driverRunsSql = !(this.driver instanceof DummyDriver);
		const changedEntities = new ChangeTracker<EntityName<ED>>();

		/**
		 * This takes the raw SQL result and converts it into a proper OutputType for the entity
		 * This function is responsible for putting in the Promise getters which will actually fetch any relations
		 */
		const createOutputTypeFromRawSqlType = <N extends EntityName<ED>>(entityName: N, result: RawSqlType<ED, EntityByName<ED, N>>): OutputTypeByName<ED>[N] => {
			const entityDefinition = this.entityDefinitions[entityName];
			const output: Record<string, any> = {}; // Realistically the type is way stricter, more like Record<FieldNames<EntityByName<N>> | RelationNames<EntityByName<N>>, any>

			// Copy over each field on the entity definition
			for (const field of Object.keys(entityDefinition.fields)) {
				const entityField = entityDefinition.fields[field];
				const value = result[camelCaseToSnakeCase(field)];
				output[field] = value == null ? null : entityField.toType(value);
			}

			// One-to-one owned relations
			for (const relationName of Object.keys(entityDefinition.oneToOneOwned)) {
				const relation = entityDefinition.oneToOneOwned[relationName];

				const relationRawFieldName = suffixId(camelCaseToSnakeCase(relationName as string));
				if (result[relationRawFieldName] == null) {
					if (!isNullable(relation.nullable)) throw new OrmError('ORM-1102', { entity: entityName as string, relation: relationName, operation: 'resolve-one-to-one-owned' }, queryStatistics.queries);
					output[relationName] = null;
					continue;
				}

				const loadOneToOneRelation = async () => {
					if (transactionControls == null) throw new OrmError('ORM-1000', { entity: entityName as string, relation: relationName, operation: 'resolve-one-to-one-owned' });

					let cachedPromise = ownedRelationCache.find(entityName, relationName);
					if (cachedPromise == null) {
						cachedPromise = fetchOneToOneOwnedRelation(entityName, relationName);
						ownedRelationCache.overwrite(entityName, relationName, cachedPromise);
					}
					await cachedPromise;

					const rawResult = localCache.get(relation.entity, result[relationRawFieldName]);
					if (rawResult == null && !isNullable(relation.nullable)) {
						throw new OrmError('ORM-1121', { entity: entityName as string, relation: relationName, operation: 'resolve-one-to-one-owned' }, queryStatistics.queries);
					}
					return rawResult == null ? null : createOutputTypeFromRawSqlType(relation.entity, rawResult);
				};
				const oneToOneTarget = { entity: relation.entity, id: this.entityDefinitions[relation.entity].fields.id.toType(result[relationRawFieldName]) };
				const getOneToOneRelation = () => new LazyRelationPromise(loadOneToOneRelation, oneToOneTarget);
				getOneToOneRelation[ormRelationGetter] = true;
				Object.defineProperty(output, relationName, { enumerable: true, configurable: true, get: getOneToOneRelation, set: (value) => { Object.defineProperty(output, relationName, { value }); } });
			}

			// Many-to-one owned relations
			for (const relationName of Object.keys(entityDefinition.manyToOne)) {
				const relation = entityDefinition.manyToOne[relationName];

				const relationRawFieldName = suffixId(camelCaseToSnakeCase(relationName as string));
				if (result[relationRawFieldName] == null) {
					if (!isNullable(relation.nullable)) throw new OrmError('ORM-1122', { entity: entityName as string, relation: relationName, operation: 'resolve-many-to-one' }, queryStatistics.queries);
					output[relationName] = null;
					continue;
				}

				const loadManyToOneRelation = async () => {
					if (transactionControls == null) throw new OrmError('ORM-1000', { entity: entityName as string, relation: relationName, operation: 'resolve-many-to-one' });

					let cachedPromise = ownedRelationCache.find(entityName, relationName);
					if (cachedPromise == null) {
						cachedPromise = fetchManyToOneRelation(entityName, relationName);
						ownedRelationCache.overwrite(entityName, relationName, cachedPromise);
					}
					await cachedPromise;

					const rawResult = localCache.get(relation.entity, result[relationRawFieldName]);
					if (rawResult == null && !isNullable(relation.nullable)) {
						throw new OrmError('ORM-1121', { entity: entityName as string, relation: relationName, operation: 'resolve-many-to-one' }, queryStatistics.queries);
					}
					return rawResult == null ? null : createOutputTypeFromRawSqlType(relation.entity, rawResult);
				};
				const manyToOneTarget = { entity: relation.entity, id: this.entityDefinitions[relation.entity].fields.id.toType(result[relationRawFieldName]) };
				const getManyToOneRelation = () => new LazyRelationPromise(loadManyToOneRelation, manyToOneTarget);
				getManyToOneRelation[ormRelationGetter] = true;
				Object.defineProperty(output, relationName, { enumerable: true, configurable: true, get: getManyToOneRelation, set: (value) => { Object.defineProperty(output, relationName, { value }); } });
			}

			// One-to-one inverse side
			for (const relationName of Object.keys(entityDefinition.oneToOneInverse)) {
				const relation = entityDefinition.oneToOneInverse[relationName];

				const loadOneToOneInverseRelation = async () => {
					if (transactionControls == null) throw new OrmError('ORM-1000', { entity: entityName as string, relation: relationName, operation: 'resolve-one-to-one-inverse' });

					let cachedPromise = inverseRelationCache.find(entityName, relationName);
					if (cachedPromise == null) {
						cachedPromise = fetchOneToOneInverseRelation(entityName, relationName);
						inverseRelationCache.overwrite(entityName, relationName, cachedPromise);
					}
					const cached = await cachedPromise;

					const items = (cached.inverseMap[result.id as string] ?? []).map(item => localCache.get(relation.entity, item.id)).filter(x => x != null);
					if (items.length > 1) {
						throw new OrmError('ORM-1100', { entity: entityName as string, relation: relationName, operation: 'resolve-one-to-one-inverse' }, queryStatistics.queries);
					} else if (items.length == 0 && !isNullable(relation.nullable)) {
						throw new OrmError('ORM-1101', { entity: entityName as string, relation: relationName, operation: 'resolve-one-to-one-inverse' }, queryStatistics.queries);
					} else {
						const item = items[0] ?? null;
						return item != null ? createOutputTypeFromRawSqlType(relation.entity, item) : null;
					}
				};
				const getOneToOneInverseRelation = () => new LazyRelationPromise(loadOneToOneInverseRelation);
				getOneToOneInverseRelation[ormRelationGetter] = true;
				Object.defineProperty(output, relationName, { enumerable: true, configurable: true, get: getOneToOneInverseRelation });
			}

			// One-to-many
			for (const relationName of Object.keys(entityDefinition.oneToMany)) {
				const relation = entityDefinition.oneToMany[relationName];

				const loadOneToMany = async () => {
					if (transactionControls == null) throw new OrmError('ORM-1000', { entity: entityName as string, relation: relationName, operation: 'resolve-one-to-many' });

					let cachedPromise = inverseRelationCache.find(entityName, relationName);
					if (cachedPromise == null) {
						const fetchedPromise = fetchOneToManyRelation(entityName, relationName) as Promise<{ ids: string[], inverseMap: Record<string, { id: string }[]> }>;
						inverseRelationCache.overwrite(entityName, relationName, fetchedPromise);
						cachedPromise = fetchedPromise;
					}
					const cached = await cachedPromise;

					return (cached.inverseMap[result.id as string] ?? [])
						.map(rawEntity => localCache.get(relation.entity, rawEntity.id))
						.filter(cachedEntity => cachedEntity != null)
						.map(cachedEntity => createOutputTypeFromRawSqlType(relation.entity, cachedEntity!));
				};
				const getOneToMany = () => new LazyRelationPromise(loadOneToMany);
				getOneToMany[ormRelationGetter] = true;
				Object.defineProperty(output, relationName, { enumerable: true, configurable: true, get: getOneToMany });
			}

			return output as OutputTypeByName<ED>[N];
		};
		
		/**
		 * Fetches a relation
		 * This will actually look at all entities in the local cache and do a select for all of them, meaning that after the first call to this
		 *  relations Promise<>, all other calls will be near-instant as they already exist in the transaction specific cache
		 * It is important to note that we assume that these prefetched entities won't chance during the transaction by an external source,
		 *  if our current transaction changes it by doing a write to the db, we should invalidate local cache (causing the next call to refetch)
		 * This might cause a performance bottleneck if you're doing a pattern of read -> for loop -> read relation in for loop, write within same loop -> next iteration,
		 *  because you'll actually fetch EVERYTHING in EVERY iteration of the for loop. This is a tradeoff we're making for simplicity and consistency.
		 * Ideally we detect this pattern and warn the developer about it.
		 */
		const fetchOneToOneOwnedRelation = async <N extends EntityName<ED>, R extends keyof EntityByName<ED, N>['oneToOneOwned']>(entityName: EntityName<ED>, relationName: R) => {
			relationCacheMisses++;

			const entityDefinition = this.entityDefinitions[entityName];
			const relationDefinition = entityDefinition.oneToOneOwned[relationName as string];

			// Fetch all base entities from local cache
			const loadedEntities = localCache.getAllOfType(entityName);

			// Fetch all base entities from local cache
			const relationRawFieldName = suffixId(camelCaseToSnakeCase(relationName as string));
			const idsToFetch = [ ...new Set(loadedEntities.map(le => le[relationRawFieldName]).filter(id => id != null)) ];

			// Fetch the relation
			const output = idsToFetch.length == 0 ? [] : await nativeQuery({ sql: `select * from "${camelCaseToSnakeCase(relationDefinition.entity)}" where "id" = any($1)`, params: [ idsToFetch ] });

			// Update local entity cache
			updateCacheWithNewEntities(relationDefinition.entity, output);

			return output.map(r => r.id.toString());
		};

		// @see fetchOneToOneOwnedRelation
		const fetchManyToOneRelation = async <N extends EntityName<ED>, R extends keyof EntityByName<ED, N>['manyToOne']>(entityName: EntityName<ED>, relationName: R) => {
			relationCacheMisses++;

			const entityDefinition = this.entityDefinitions[entityName];
			const relationDefinition = entityDefinition.manyToOne[relationName as string];

			// Fetch all base entities from local cache
			const loadedEntities = localCache.getAllOfType(entityName);

			// Fetch all base entities from local cache
			const relationRawFieldName = suffixId(camelCaseToSnakeCase(relationName as string));
			const idsToFetch = [ ...new Set(loadedEntities.map(le => le[relationRawFieldName]).filter(id => id != null)) ];

			// Fetch the relation
			const output = idsToFetch.length == 0 ? [] : await nativeQuery({ sql: `select * from "${camelCaseToSnakeCase(relationDefinition.entity)}" where "id" = any($1)`, params: [ idsToFetch ] });

			// Update local entity cache
			updateCacheWithNewEntities(relationDefinition.entity, output);

			return output.map(r => r.id.toString());
		};

		// @see fetchOneToOneOwnedRelation
		const fetchOneToOneInverseRelation = async <N extends EntityName<ED>, R extends keyof EntityByName<ED, N>['oneToOneInverse']>(entityName: EntityName<ED>, relationName: R) => {
			relationCacheMisses++;

			const entityDefinition = this.entityDefinitions[entityName];
			const relationDefinition = entityDefinition.oneToOneInverse[relationName as string];

			// Fetch all base entities from local cache
			const loadedEntities = localCache.getAllOfType(entityName);

			// Do a different query depending on the type of relation (and where the owning side lives)
			const inverse: string = relationDefinition.inverse;
			const idsToFetch = [ ...new Set(loadedEntities.map(le => le['id']).filter(id => id != null)) ];

			// Execute query
			const columnName = suffixId(camelCaseToSnakeCase(inverse));
			const output = idsToFetch.length == 0 ? [] : await nativeQuery({ sql: `select * from "${camelCaseToSnakeCase(relationDefinition.entity)}" where "${columnName}" = any($1)`, params: [ idsToFetch ] });

			// Update local entity cache
			updateCacheWithNewEntities(relationDefinition.entity, output);

			const inverseMap: Record<string, typeof output> = {};
			for (const outputRecord of output) {
				if (inverseMap[outputRecord[columnName]] == null) inverseMap[outputRecord[columnName]] = [];
				inverseMap[outputRecord[columnName]].push(outputRecord);
			}

			return {
				ids: output.map(r => r.id.toString()),
				inverseMap,
			};
		};

		// @see fetchOneToOneOwnedRelation
		const fetchOneToManyRelation = async <N extends EntityName<ED>, R extends keyof EntityByName<ED, N>['oneToMany']>(entityName: EntityName<ED>, relationName: R) => {
			relationCacheMisses++;

			const entityDefinition = this.entityDefinitions[entityName];
			const relationDefinition = entityDefinition.oneToMany[relationName as string];

			// Fetch all base entities from local cache
			const loadedEntities = localCache.getAllOfType(entityName);

			// Do a different query depending on the type of relation (and where the owning side lives)
			const inverse: string = relationDefinition.inverse;
			const idsToFetch = [ ...new Set(loadedEntities.map(le => le['id']).filter(id => id != null)) ];

			// Execute query
			const columnName = suffixId(camelCaseToSnakeCase(inverse));
			const output = idsToFetch.length == 0 ? [] : await nativeQuery({ sql: `select * from "${camelCaseToSnakeCase(relationDefinition.entity)}" where "${columnName}" = any($1)`, params: [ idsToFetch ] });

			// Update local entity cache
			updateCacheWithNewEntities(relationDefinition.entity, output);

			const inverseMap: Record<string, typeof output> = {};
			for (const outputRecord of output) {
				if (inverseMap[outputRecord[columnName]] == null) inverseMap[outputRecord[columnName]] = [];
				inverseMap[outputRecord[columnName]].push(outputRecord);
			}

			return {
				ids: output.map(r => r.id.toString()),
				inverseMap,
			};
		};

		const updateCacheWithNewEntities = <N extends EntityName<ED>>(entityName: N, results: RawSqlType<ED, EntityByName<ED, N>>[]) => {
			let newlyInserted = false;
			for (let i = 0; i < results.length; i++) {
				const id = results[i]['id'];
				if (id == null) continue;

				const typeOfSave = localCache.save(entityName, id, results[i]);
				if (typeOfSave == 'NEW') newlyInserted = true;
			}

			// If we loaded any new data, that means any fetched relations with that entity as its origin are now out of date, we should no longer cache those
			// In the future we may do interesting things like partial fetches, but for now we just invalidate the entire thing
			if (newlyInserted) {
				ownedRelationCache.invalidateForEntity(entityName);
				inverseRelationCache.invalidateForEntity(entityName);
			}
		};

		const invalidateRelationCachesAfterWrite = (entityName: EntityName<ED>) => {
			// Owned relations depend on foreign keys stored on the entity that was written.
			ownedRelationCache.invalidateForEntity(entityName);

			// Inverse relations also depend on writes to the entity on the owning side.
			inverseRelationCache.invalidateForEntity(entityName);
			inverseRelationCache.invalidateByCondition((rcEntityName, rcRelationName) => {
				return this.entityDefinitions[rcEntityName].oneToOneInverse[rcRelationName]?.entity == entityName
					|| this.entityDefinitions[rcEntityName].oneToMany[rcRelationName]?.entity == entityName;
			});
		};

		/**
		 * User facing function, fetches a single entity from the database
		 * This function will throw if the entity is not found
		 */
		async function findOne<N extends EntityName<ED>>(entityName: N, id: string, options?: FindOneOptions): Promise<OutputTypeByName<ED>[N]> {
			if (transactionControls == null) throw new OrmError('ORM-1000', { entity: entityName as string, operation: 'findOne' });

			const rows = await nativeQuery(mergeSql(
				{ sql: `select * from "${camelCaseToSnakeCase(entityName as string)}" where "id" = $1`, params: [ id ] },
				rowLockToSql(options?.lock, entityName as string, 'findOne'),
			));
			if (rows == null || rows.length == 0) throw new OrmError('ORM-1200', { entity: entityName as string, operation: 'findOne' });
			if (rows.length > 1) throw new OrmError('ORM-1201', { entity: entityName as string, operation: 'findOne' });

			// Update the loaded entities cache
			updateCacheWithNewEntities(entityName, rows);

			return createOutputTypeFromRawSqlType(entityName, rows[0]) as any;
		}

		/**
		 * Fetches a single entity from the database, but returns null if the entity is not found
		 */
		async function findOneOrNull<N extends EntityName<ED>>(entityName: N, id: string): Promise<OutputTypeByName<ED>[N] | null> {
			if (transactionControls == null) throw new OrmError('ORM-1000', { entity: entityName as string, operation: 'findOneOrNull' });

			const rows = await nativeQuery({ sql: `select * from "${camelCaseToSnakeCase(entityName as string)}" where "id" = $1`, params: [ id ] });
			if (rows == null || rows.length == 0) return null;
			if (rows.length > 1) throw new OrmError('ORM-1201', { entity: entityName as string, operation: 'findOneOrNull' });

			// Update the loaded entities cache
			updateCacheWithNewEntities(entityName, rows);

			return createOutputTypeFromRawSqlType(entityName, rows[0]) as OutputTypeByName<ED>[N];
		}

		/**
		 * Fetches a list of entities from the database by their IDs
		 */
		async function findByIds<N extends EntityName<ED>>(entityName: N, ids: string[]) {
			if (transactionControls == null) throw new OrmError('ORM-1000', { entity: entityName as string, operation: 'findByIds' });
			if (ids.length == 0) return []; // shortcircuit if no IDs are provided

			const idsSet = new Set(ids);
			
			const rows = await nativeQuery({ sql: `select * from "${camelCaseToSnakeCase(entityName as string)}" where "id" = any($1)`, params: [ ids ] });
			if (rows.length != idsSet.size) throw new OrmError('ORM-1202', { entity: entityName as string, operation: 'findByIds' });

			// Update the loaded entities cache
			updateCacheWithNewEntities(entityName, rows);
			
			// Populate hash map for quick lookups
			const rowsById: Record<string, any> = {};
			for (const row of rows) {
				rowsById[row.id] = row;
			}
			
			// Get rows in order of ids passed in
			const orderedRows = ids.map(id => rowsById[id]);

			return orderedRows.map(r => createOutputTypeFromRawSqlType(entityName, r)) as OutputTypeByName<ED>[N][];
		}

		/**
		 * Builds the select statement for findMany
		 * selectList is the part between select and from, and must not contain parameters
		 */
		function findManySql<N extends EntityName<ED>>(entityName: N, options: FindManyOptions<ED, EntityByName<ED, N>> | undefined, selectList: string = '*'): SqlStatement {
			const empty: SqlStatement = { sql: '', params: [] };
			return mergeSql(
				{ sql: `select ${selectList} from "${camelCaseToSnakeCase(entityName as string)}"`, params: [] },
				options?.where != null ? mergeSql({ sql: 'where', params: [] }, whereClauseToSql(options.where)) : empty,
				options?.orderBy != null ? mergeSql({ sql: 'order by', params: [] }, orderByToSql(options.orderBy)) : empty,
				options != null && 'offset' in options && options.offset != null ? { sql: 'offset $1', params: [ options.offset ] } : empty,
				options != null && 'limit' in options && options.limit != null ? { sql: 'limit $1', params: [ options.limit ] } : empty,
				rowLockToSql(options?.lock, entityName as string, 'findMany'),
			);
		}

		/**
		 * Builds the select statement for findManyAndCount: the findMany statement, where each row also gets the total amount of rows that match the where clause
		 * A CTE counts the rows, so the page part keeps the same query plan as findMany (an index scan can stop at the limit).
		 * A window function such as count(*) over () would make PostgreSQL read all matching rows before it returns the first one.
		 */
		function findManyAndCountSql<N extends EntityName<ED>>(entityName: N, options: FindManyOptions<ED, EntityByName<ED, N>> | undefined): SqlStatement {
			const tableName = camelCaseToSnakeCase(entityName as string);
			const page = findManySql(entityName, options, `*, (select "amount" from "${findManyCountCte}") as "${findManyTotalColumn}"`);

			// In the page statement, the where clause comes first and thus has the parameters $1 to $n, numbered the same as in mergeSql(where).
			// The CTE uses that same text, so it refers to the same parameters: the parameters are sent once, the same as for findMany.
			// The CTE does not go through mergeSql, because mergeSql would number the parameters again.
			const where = options?.where != null ? mergeSql(whereClauseToSql(options.where)).sql : 'true';

			// The total is the count of all matching rows minus the count of matching rows with a null id.
			// This is the same number as count("id"), which count() uses, but it is faster:
			// - count(*) does not read "id", so it can use an index-only scan on the columns of the where clause
			// - with an index on "id" (such as the primary key), the second count is a lookup that finds no rows
			// The line breaks around the where clause make sure that a -- comment at its end cannot hide the closing parenthesis.
			const countCte = `with "${findManyCountCte}" as (select`
				+ ` (select count(*) from "${tableName}" where (\n${where}\n))`
				+ ` - (select count(*) from "${tableName}" where (\n${where}\n) and "id" is null)`
				+ ' as "amount")';

			return { sql: `${countCte}\n${page.sql}`, params: page.params };
		}

		/**
		 * Fetches multiple entities from the database
		 */
		async function findMany<N extends EntityName<ED>>(entityName: N, options?: FindManyOptions<ED, EntityByName<ED, N>>): Promise<OutputTypeByName<ED>[N][]> {
			if (transactionControls == null) throw new OrmError('ORM-1000', { entity: entityName as string, operation: 'findMany' });

			const rows = await nativeQuery(findManySql(entityName, options));

			// Update loaded entities cache
			updateCacheWithNewEntities(entityName, rows);

			// Output the fetched entities as full entity objects
			return rows.map(r => createOutputTypeFromRawSqlType(entityName, r)) as OutputTypeByName<ED>[N][];
		}

		/**
		 * Counts the amount of entities filtered by the where clause
		 * Has no orderby, offset, or limit, because none of those affect the count() of the full query
		 */
		async function count<N extends EntityName<ED>>(entityName: N, options?: { where?: WhereClause<ED, EntityByName<ED, N>> }): Promise<number> {
			if (transactionControls == null) throw new OrmError('ORM-1000', { entity: entityName as string, operation: 'count' });

			const empty: SqlStatement = { sql: '', params: [] };
			const sqlStatement = mergeSql(
				{ sql: `select count("id") as "amount" from "${camelCaseToSnakeCase(entityName as string)}"`, params: [] },
				options?.where != null ? mergeSql({ sql: 'where', params: [] }, whereClauseToSql(options.where)) : empty,
			);
			const rows = await nativeQuery(sqlStatement);
			return rows[0]['amount'];
		}

		/**
		 * Finds both a limited amount of entities and the total amount of entities that match the where clause
		 * This can be useful in paginated contexts
		 * Gets the page and the total in one query when possible, see findManyAndCountSql
		 */
		async function findManyAndCount<N extends EntityName<ED>>(entityName: N, options?: FindManyOptions<ED, EntityByName<ED, N>>): Promise<{ results: OutputTypeByName<ED>[N][], total: number }> {
			const countOptions = options == null ? undefined : { where: options?.where };

			// With a row lock, keep the two queries: the count then runs after the page query has its locks, as before.
			// Outside a transaction, this path also gives the same error as before.
			// Also keep the two queries for where or order by clauses that could change the meaning of the single query.
			const unsafeSql = findManyAndCountUnsafeSql.test(options?.where?.sql ?? '') || findManyAndCountUnsafeSql.test(options?.orderBy?.sql ?? '');
			if (transactionControls == null || options?.lock != null || unsafeSql) {
				const results = await findMany(entityName, options);
				const total = await count(entityName, countOptions);
				return { results, total };
			}

			const rows = await nativeQuery(findManyAndCountSql(entityName, options));
			const totalFromRows: number | undefined = rows.length > 0 && findManyTotalColumn in rows[0] ? rows[0][findManyTotalColumn] : undefined;

			// The total column is not part of the entity
			for (const row of rows) delete row[findManyTotalColumn];

			// Update loaded entities cache
			updateCacheWithNewEntities(entityName, rows);

			// Output the fetched entities as full entity objects
			const results = rows.map(r => createOutputTypeFromRawSqlType(entityName, r)) as OutputTypeByName<ED>[N][];

			if (totalFromRows !== undefined) return { results, total: totalFromRows };

			// No row and no offset or limit that can skip rows, thus no row matches the where clause.
			// Do not count again: in a parallel plan, PostgreSQL can calculate the CTE before it finds that there are no rows.
			if (rows.length == 0 && driverRunsSql && emptyPageMeansNoMatch(options)) return { results, total: 0 };

			// Otherwise there is no total in the rows, so count as before: an offset can be past the last row, or a limit of 0 gives no rows.
			// A row without the total column can only come from a driver that does not run the SQL (such as the dummy driver).
			const total = await count(entityName, countOptions);
			return { results, total };
		}

		/**
		 * Executes a native query against the database and gives back the result as an array of objects
		 */
		async function nativeQuery(statement: SqlStatement): Promise<any[]> {
			if (transactionControls == null) throw new OrmError('ORM-1000', { operation: 'nativeQuery' });

			const stats = { query: statement.sql, params: statement.params, durationInMs: Infinity };
			queryStatistics.queries.push(stats);

			const startTime = process.hrtime();
			const result = await transactionControls.query(statement.sql, statement.params);
			const duration = process.hrtime(startTime);
			stats.durationInMs = ((duration[0] * 1000) + (duration[1] / 1000000));

			return result.rows;
		}

		/**
		 * Saves a single entity
		 */
		async function saveOne<N extends EntityName<ED>>(entityName: N, entity: InputTypeByName<ED>[N]): Promise<OutputTypeByName<ED>[N]> {
			const results = await saveMany(entityName, [ entity ]);
			if (results.length < 1) throw new OrmError('ORM-1300', { entity: entityName as string, operation: 'saveOne' }, queryStatistics.queries);
			return results[0];
		}

		/**
		 * Saves a multiple entities
		 * Should always accept OutputType<E> or OutputType<E>[] as inputs so we can always fetch and immediately save the result of a findOne/findMany
		 * In addition, we should define various input types to allow for updates from manually created objects that satisfy the shape of the entity
		 */
		const saveMany = async <N extends EntityName<ED>>(entityName: N, entities: InputTypeByName<ED>[N][]): Promise<OutputTypeByName<ED>[N][]> => {
			if (transactionControls == null) throw new OrmError('ORM-1000', { entity: entityName as string, operation: 'saveMany' });
			const entityDefinition = this.entityDefinitions[entityName];
			const tableName = camelCaseToSnakeCase(entityName as string);

			// For each entity we should determine which fields to save, this is at minimum the basic fields in the entity, and any fields that contain either a resolved promise and are owned
			const rawEntities = await Promise.all(entities.filter(e => e != null).map(async (e: Record<string, any>) => {
				const rawEntityFieldsToWrite: Record<string, any> = {};

				// Read the basic fields for the entity
				for (const field of Object.keys(entityDefinition.fields)) {
					const fieldDefinition = entityDefinition.fields[field];
					if (fieldDefinition.readOnly) continue;
					if (field == 'id' && e[field] == null) continue; // We don't want to set the ID to null

					if (e[field] == null && !isNullable(entityDefinition.fields[field].nullableOnInput)) {
						throw new OrmError('ORM-1301', { entity: entityName as string, field, operation: 'saveMany' }, queryStatistics.queries);
					}

					// Check if we are using a custom type converter, if so, use that to serialize to SQL string
					rawEntityFieldsToWrite[camelCaseToSnakeCase(field)] = e[field] == null ? null : fieldDefinition.fromType(e[field]);
				}

				// Support for setting relations
				for (const relation of Object.keys(entityDefinition.oneToOneOwned)) {
					const relationDefinition = entityDefinition.oneToOneOwned[relation];
					const relationRawFieldName = suffixId(camelCaseToSnakeCase(relation));

					// If the relation is a getter for fetching the relation, we should be careful and try to see if the dev has actually fetched and modified the relation before saving
					// Right now we assume they haven't, but we should probably check the local cache, see if this relation was ever fetched, and if so try and see if the values were modified
					if (isOrmRelationGetter(e, relation)) continue;

					// A relation promise we handed out ourselves (copied off an entity by a spread for example) already knows what it points to, no need to fetch it
					const relationValue = e[relation];
					const knownTarget = LazyRelationPromise.targetOf(relationValue);
					if (knownTarget != null && knownTarget.entity == relationDefinition.entity) {
						rawEntityFieldsToWrite[relationRawFieldName] = knownTarget.id;
						continue;
					}

					// If the relation is nullable and the value is null, we should set the field to null
					const resolvedRelation: any = await relationValue;
					if (!isNullable(relationDefinition.nullable) && resolvedRelation == null) throw new OrmError('ORM-1302', { entity: entityName as string, relation, operation: 'saveMany' }, queryStatistics.queries);
					if (resolvedRelation != null && resolvedRelation.id == null) throw new OrmError('ORM-1303', { entity: entityName as string, relation, operation: 'saveMany' }, queryStatistics.queries);
					rawEntityFieldsToWrite[relationRawFieldName] = resolvedRelation?.id ?? null;
				}

				for (const relation of Object.keys(entityDefinition.manyToOne)) {
					const relationDefinition = entityDefinition.manyToOne[relation];
					const relationRawFieldName = suffixId(camelCaseToSnakeCase(relation));

					// If the relation is a getter for fetching the relation, we should be careful and try to see if the dev has actually fetched and modified the relation before saving
					// Right now we assume they haven't, but we should probably check the local cache, see if this relation was ever fetched, and if so try and see if the values were modified
					if (isOrmRelationGetter(e, relation)) continue;

					// A relation promise we handed out ourselves (copied off an entity by a spread for example) already knows what it points to, no need to fetch it
					const relationValue = e[relation];
					const knownTarget = LazyRelationPromise.targetOf(relationValue);
					if (knownTarget != null && knownTarget.entity == relationDefinition.entity) {
						rawEntityFieldsToWrite[relationRawFieldName] = knownTarget.id;
						continue;
					}

					// If the relation is nullable and the value is null, we should set the field to null
					const resolvedRelation: any = await relationValue;
					if (!isNullable(relationDefinition.nullable) && resolvedRelation == null) throw new OrmError('ORM-1304', { entity: entityName as string, relation, operation: 'saveMany' }, queryStatistics.queries);
					if (resolvedRelation != null && resolvedRelation.id == null) throw new OrmError('ORM-1305', { entity: entityName as string, relation, operation: 'saveMany' }, queryStatistics.queries);
					rawEntityFieldsToWrite[relationRawFieldName] = resolvedRelation?.id ?? null;
				}

				return rawEntityFieldsToWrite;
			}));

			// Split the entities into two groups, one for insert and one for update
			const entitiesToInsert = rawEntities.filter(e => e['id'] == null);
			const entitiesToUpdate = rawEntities.filter(e => e['id'] != null && Object.keys(e).some(field => field != 'id'));
			const entitiesToRefresh = rawEntities.filter(e => e['id'] != null && Object.keys(e).every(field => field == 'id'));

			// The result is returned in input order. Each slot holds the row of the entity at that position in the input.
			type RawEntity = typeof rawEntities[number];
			type RawRow = RawSqlType<ED, EntityByName<ED, N>>;
			const inputIndexByEntity = new Map(rawEntities.map((e, index) => [ e, index ]));
			const rowsInInputOrder = new Array<RawRow | undefined>(rawEntities.length);
			const unmatchedRows: RawRow[] = [];
			const putRowsInInputOrder = (writtenEntities: RawEntity[], resultRows: RawRow[]) => {
				// Each statement returns one row in statement order, so the rows align with the entities
				if (resultRows.length == writtenEntities.length) {
					writtenEntities.forEach((e, i) => { rowsInInputOrder[inputIndexByEntity.get(e)!] = resultRows[i]; });
					return;
				}

				// A statement can return no row, for example an update of an ID that does not exist. Match the rows in sequence by ID.
				let rowIndex = 0;
				for (const e of writtenEntities) {
					if (rowIndex < resultRows.length && e['id'] != null && String(resultRows[rowIndex]['id']) == String(e['id'])) {
						rowsInInputOrder[inputIndexByEntity.get(e)!] = resultRows[rowIndex];
						rowIndex++;
					}
				}

				// Do not drop a row that we cannot match to an entity. Return it after the matched rows.
				appendAll(unmatchedRows, resultRows.slice(rowIndex));
			};

			// Insert new entities
			if (entitiesToInsert.length > 0) {
				// Generate field names to insert, leaving out fields that are nullable on input and are null for the entire batch
				const rawFields = Object.keys(entitiesToInsert[0])
					.filter(rawFieldName => entityDefinition.fields[snakeCaseToCamelCase(rawFieldName)] == null || !isNullable(entityDefinition.fields[snakeCaseToCamelCase(rawFieldName)].nullableOnInput) || entitiesToInsert.some(e => e[rawFieldName] != null));

				let insertResult: any[];
				if (rawFields.length > 0) {
					// The database accepts a limited number of bind parameters in one statement.
					// Split the insert into chunks that stay within this limit. All chunks run in the same transaction, in input order.
					const rowsPerChunk = Math.max(1, Math.floor(this.driver.maxBindParameters / rawFields.length));
					const columnsSql = rawFields.map(f => format(`%I`, f)).join(', ');

					// A field that is nullable on input and has no value in a row gets the column default, not null.
					// This gives the same result as a batch where the field has no value in all rows, which leaves out the column.
					const usesDefaultWhenNull = rawFields.map(rawFieldName => {
						const fieldDefinition = entityDefinition.fields[snakeCaseToCamelCase(rawFieldName)];
						return fieldDefinition != null && isNullable(fieldDefinition.nullableOnInput);
					});

					insertResult = [];
					for (let chunkStart = 0; chunkStart < entitiesToInsert.length; chunkStart += rowsPerChunk) {
						const chunk = entitiesToInsert.length <= rowsPerChunk ? entitiesToInsert : entitiesToInsert.slice(chunkStart, chunkStart + rowsPerChunk);

						// Generate values to insert
						const rawValues: any[] = [];
						const valuesSqlString = chunk.map(e => {
							const params = rawFields.map((f, i) => {
								const value = e[f] ?? null;
								if (value == null && usesDefaultWhenNull[i]) return 'default';
								rawValues.push(value);
								return `$${rawValues.length}`;
							});
							return '(' + params.join(',') + ')';
						}).join(', ');

						const insertQuery = `insert into "${tableName}" (${columnsSql}) values ${valuesSqlString} returning *`;
						let chunkResult;
						if (this.auditLoggingEnabled && entityDefinition.auditLogging == 'ENABLED') {
							const auditWrappedInsertQuery = `
							with inserted_rows as (
								${insertQuery}
							), audit_log_insertions as (
								insert into audit_log (timestamp, transaction_id, "table", entity_id, type, diff, metadata)
									select
										now(),
										txid_current(),
										'${tableName}',
										inserted_row.id,
										'INSERT',
										(select jsonb_object_agg(field.key, jsonb_build_object('old', null, 'new', field.new_value)) as changed_fields
											from jsonb_each(to_jsonb(inserted_row)) as field(key, new_value)
										),
										${format(`%L`, JSON.stringify(auditMetadata))}
									from inserted_rows as inserted_row
							)
							select * from inserted_rows;
						`;
							chunkResult = await nativeQuery({ sql: auditWrappedInsertQuery, params: rawValues });
						} else {
							chunkResult = await nativeQuery({ sql: insertQuery, params: rawValues });
						}

						if (chunk === entitiesToInsert) {
							insertResult = chunkResult;
						} else {
							appendAll(insertResult, chunkResult);
						}
					}
				} else {
					const insertQuery = `insert into "${tableName}" default values returning *`;
					const insertQueries = entitiesToInsert.map(() => {
						if (!(this.auditLoggingEnabled && entityDefinition.auditLogging == 'ENABLED')) return insertQuery;
						return `
								with inserted_rows as (
									${insertQuery}
							), audit_log_insertions as (
								insert into audit_log (timestamp, transaction_id, "table", entity_id, type, diff, metadata)
								select
									now(),
									txid_current(),
									'${tableName}',
									inserted_row.id,
									'INSERT',
									(select jsonb_object_agg(field.key, jsonb_build_object('old', null, 'new', field.new_value)) as changed_fields
										from jsonb_each(to_jsonb(inserted_row)) as field(key, new_value)
									),
									${format(`%L`, JSON.stringify(auditMetadata))}
									from inserted_rows as inserted_row
								)
								select * from inserted_rows
						`;
					});
					insertResult = await nativeQuery({ sql: insertQueries.join('; '), params: [] });
				}

				// PostgreSQL returns the rows of a multi-row insert in the order of its values list
				putRowsInInputOrder(entitiesToInsert, insertResult);

				// Update the list of changes
				changedEntities.addInsertedEntities(entityName, insertResult.map(r => r.id));

				// Update the loaded entities cache
				updateCacheWithNewEntities(entityName, insertResult);

				invalidateRelationCachesAfterWrite(entityName);
			}

			// Update existing entities
			if (entitiesToUpdate.length > 0) {
				// It's pretty ugly that we're doing the escaping here instead of using parameters,
				//  but we need that because we can't execute multiple update statements AND use parameterized queries at the same time
				// So the choice is either execute a separate query for each entity, or do this
				const updateQueries: SqlStatement[] = entitiesToUpdate.map(e => {
					const rawFields = Object.keys(e).filter(f => f != 'id');
					let updateQuery = `update "${tableName}" set ${rawFields.map((f, i) => format(`%I = %L`, f, prepValueForPgFormat(e[f]))).join(', ')} where "id" = ${format('%L', e['id'])} returning *`;

					if (this.auditLoggingEnabled && entityDefinition.auditLogging == 'ENABLED') {
						// This query is much bigger than the non-audit version, so perhaps this may cause trouble if we batch update loads of entities in one go
						// If any issues with that pop up, we should probably implement a batching strategy that takes into account a max query length or so and splits up
						//  updates into multiple round trips to the database
						updateQuery = `
							with new_row as (
								${updateQuery}
							),
							old_row as (
								select * from "${tableName}" where "id" = ${format('%L', e['id'])}
							),
							diff as (
								select jsonb_object_agg(new.key, jsonb_build_object('old', old_val, 'new', new_val)) as changed_fields
								from old_row, new_row, jsonb_each(to_jsonb(old_row)) AS old(key, old_val)
								join jsonb_each(to_jsonb(new_row)) as new(key, new_val)
								on old.key = new.key
								where old_val is distinct from new_val
							),
							audit_log_insertion as (
								insert into audit_log (timestamp, transaction_id, "table", entity_id, type, diff, metadata)
								select
									now(),
									txid_current(),
									'${tableName}',
									${format('%L', e['id'])},
									'UPDATE',
									(
										select coalesce(jsonb_object_agg(new.key, jsonb_build_object('old', old_val, 'new', new_val)), '{}'::jsonb) as changed_fields
										from old_row, new_row, jsonb_each(to_jsonb(old_row)) AS old(key, old_val)
										join jsonb_each(to_jsonb(new_row)) as new(key, new_val)
										on old.key = new.key
										where old_val is distinct from new_val
									),
									${format(`%L`, JSON.stringify(auditMetadata))}
									from new_row
							)
							select * from new_row;
						`;
					}

					return { sql: updateQuery, params: [] };
				});

				// Execute all the updates in batch
				const updateResult = await nativeQuery({ sql: updateQueries.map(q => q.sql).join('; '), params: [] });
				putRowsInInputOrder(entitiesToUpdate, updateResult);

				// Update the list of changes
				changedEntities.addUpdatedEntities(entityName, updateResult.map(r => r.id));

				// Update the loaded entities cache
				updateCacheWithNewEntities(entityName, updateResult);

				invalidateRelationCachesAfterWrite(entityName);
			}

			// An entity can contain only an ID and read-only fields. Fetch its current state instead of generating an empty update.
			if (entitiesToRefresh.length > 0) {
				const ids = entitiesToRefresh.map(entity => entity.id);
				const refreshedRows = await nativeQuery({ sql: `select * from "${tableName}" where "id" = any($1)`, params: [ ids ] });
				const refreshedRowsById = Object.fromEntries(refreshedRows.map(row => [ row.id, row ]));
				const orderedRows = ids.map(id => refreshedRowsById[id]).filter(row => row != null);
				entitiesToRefresh.forEach(e => { rowsInInputOrder[inputIndexByEntity.get(e)!] = refreshedRowsById[e['id']]; });
				updateCacheWithNewEntities(entityName, orderedRows);
			}

			// Entities without a row (for example an ID that does not exist) are left out, as before
			const rows = [ ...rowsInInputOrder.filter((row): row is RawRow => row != null), ...unmatchedRows ];
			return rows.map(row => createOutputTypeFromRawSqlType(entityName, row)) as OutputTypeByName<ED>[N][];
		};

		function prepValueForPgFormat(input: any): any {
			if (input != null && input instanceof Date) return input.toISOString();
			return input;
		}

		/**
		 * Deletes a list of entities by it IDs
		 */
		async function deleteByIds<N extends EntityName<ED>>(entityName: N, ids: string[]): Promise<void> {
			if (transactionControls == null) throw new OrmError('ORM-1000', { entity: entityName as string, operation: 'deleteByIds' });
			if (ids.length == 0) return;

			return deleteMany(entityName, { where: sql`id = any(${ids})` });
		}

		/**
		 * Deletes a list of entities for a given where clause
		 */
		const deleteMany = async <N extends EntityName<ED>>(entityName: N, options: { where: WhereClause<ED, EntityByName<ED, N>> }): Promise<void> => {
			if (transactionControls == null) throw new OrmError('ORM-1000', { entity: entityName as string, operation: 'deleteWhere' });
			const tableName = camelCaseToSnakeCase(entityName as string);

			let sqlStatement = mergeSql({ sql: `delete from "${tableName}" where`, params: [] }, whereClauseToSql(options.where), { sql: `returning *`, params: [] });
			if (this.auditLoggingEnabled && this.entityDefinitions[entityName].auditLogging == 'ENABLED') {
				sqlStatement = {
					sql: `
						with deleted_rows as (
							${sqlStatement.sql}
						), audit_log_insertions as (
							insert into audit_log (timestamp, transaction_id, "table", entity_id, type, diff, metadata)
								select
									now(),
									txid_current(),
									'${tableName}',
									deleted_row.id,
									'DELETE',
									(select jsonb_object_agg(old.key, jsonb_build_object('old', old.old_value, 'new', null)) as changed_fields
										from jsonb_each(to_jsonb(deleted_row)) as old(key, old_value)
									),
									${format(`%L`, JSON.stringify(auditMetadata))}
								from deleted_rows as deleted_row
						)
						select * from deleted_rows;
					`,
					params: sqlStatement.params,
				};
			}
			const result = await nativeQuery(sqlStatement);
			const deletedIds = result.map(r => r.id.toString());

			// Just removing the relevant entities from local cache should be enough
			// Because delete is a destructive operation, it should never happen that new, not-yet-loaded-in-cache entities should pop up in a cached relation
			// Therefore we don't need to bust the entire relation cache
			const idSet = new Set(deletedIds);
			idSet.forEach(id => localCache.remove(entityName, id));

			// Update the list of changes
			changedEntities.addDeletedEntities(entityName, deletedIds);
		};

		/**
		 * Running this function will check the entity definitions against the database schema
		 * and provide a report to the caller to see if the schema matches expectations
		 * Whenever the valid flag is true, the application is safe to boot up
		 * @returns A SchemaValidationResult object
		 */
		const validateSchema = async (schemaName?: string): Promise<SchemaValidationResult> => validateSchemaActual(this.entityDefinitions, nativeQuery, schemaName);

		// `transactionControls` refers to the connection only while the transaction accepts queries. The functions in DbFunctions
		// reject with ORM-1000 when it is null. `connection` keeps the reference for the commit and the rollback.
		const connection = await this.driver.startTransaction();
		transactionControls = connection;
		// True when a commit or a rollback has ended the transaction and released the connection
		let connectionReleased = false;
		try {
			// Execute the main transaction function
			const dbFunctions: DbFunctions<ED> = {
				findOne, findOneOrNull, findByIds,
				findMany, count, findManyAndCount,
				nativeQuery,
				saveOne, saveMany,
				deleteByIds, deleteMany,
				validateSchema,
				transactionStatistics: queryStatistics,
			};

			// Main transaction execution
			const passthroughReturnType = await executor(dbFunctions);

			// Run the beforeCommit event listeners
			for (const listener of transactionConfig?.beforeCommitListeners ?? []) {
				await listener(changedEntities, dbFunctions);
			}

			// Warn if we have a lot of relation cache misses
			if (relationCacheMisses > 100 && process.env.NODE_ENV != 'production') {
				this.emit('warning', {
					code: 'ORM-2000',
					message: '[ORM-2000] A transaction had a large amount of relation cache misses (>100), this might be a performance issue. Check if you have not accidentally created a pattern where you are doing something to cause a cache invalidation in a loop or something like that. Looking at the query statistics is a good starting point to see which queries are getting executed a lot. This warning is only triggered if NODE_ENV is not "production".',
					queryStatistics,
				});
			}

			// Make sure all relation resolvers are finished before terminating transaction
			await ownedRelationCache.waitForAllResolved();
			await inverseRelationCache.waitForAllResolved();

			// Stop new queries before the commit starts, not after it. A branch that the executor did not await can still start a query.
			// Without this, that query can go to the connection after `commit` and run outside of the transaction.
			transactionControls = null;
			await connection.commit();
			connectionReleased = true;

			// Run the afterCommit event listeners
			// This should run after the current function completes though, hence the later macrotask
			// The drivers use the same mechanism when a transaction starts. Thus these listeners start before
			// a transaction that the caller starts immediately after this one runs its executor.
			// A listener error must never become an unhandled rejection, so every listener promise gets a catch that cannot throw
			const reportListenerError = (error: unknown) => {
				try {
					this.emit('error', { message: 'Uncaught error in afterCommit listener', error });
				} catch (emitError) {
					// Without an 'error' listener, emit() throws. There is nobody to report the error to, so we ignore it
				}
			};
			scheduleMacrotask(() => {
				(transactionConfig?.afterCommitListeners ?? []).forEach(listener => {
					// The listener error must reach inTransaction, so that it rolls back the listener's transaction
					this.inTransaction(
						(dbFunc) => listener(changedEntities, dbFunc),
						{ ...transactionConfig, afterCommitListeners: [] },
					).catch(reportListenerError);
				});

				(transactionConfig?.afterCommitListenersNonTransactional ?? []).forEach(listener => {
					// The async wrapper also catches a listener that throws synchronously
					(async () => listener(changedEntities, transactionConfig ?? {}))().catch(reportListenerError);
				});
			});

			return passthroughReturnType;
		} catch (e) {
			try {
				this.emit('error', {
					message: 'Error in transaction',
					error: e,
					queryStatistics,
				});
			} catch (emitError) {
				// We'll try to emit the error, but if we can't, we'll just ignore it
			}
			// Stop new queries before the rollback starts, not after it. Other branches of the executor (for example in a Promise.all)
			// can still run. Without this, a query that they start can go to the connection after `rollback`, and its changes are committed.
			transactionControls = null;
			if (!connectionReleased) {
				await connection.rollback();
				connectionReleased = true;
			}
			throw e;
		} /* v8 ignore next -- @preserve */ finally {
			transactionControls = null;
			if (!connectionReleased) await connection.rollback();
		}
	}
}

export { ChangeTracker } from './transaction/ChangeTracker.js';
export { type AuditLogging, defineAutogeneratedField, defineCustomField, defineEntity, defineField, defineIdField, defineReadonlyField } from './entities/BaseEntity.js';
export { sql, type SqlStatement } from './helpers/sql.js';
export { unwrap, unwrapAll } from './helpers/unwrap.js';
export { InputType } from './types/InputType.js';
export { OutputType } from './types/OutputType.js';
export { RawSqlType } from './types/RawSqlType.js';
export { OrmError } from './errors/OrmError.js';
export { SchemaValidationError } from './errors/SchemaValidationError.js';
export { type BaseEntityDefinitions } from './types/BaseEntityDefinitions.js';
