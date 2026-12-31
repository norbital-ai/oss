import { Effect } from 'effect';
import { StoreError, type Json } from '@norbital-ai/store';
import { guardTenantLifecycleOp, validateLogQueryPlan } from '../chain.kernel.ts';
import { log_spec, type AppendOnlyLogSpec } from './spec.ts';
import {
	appendSql,
	detailSql,
	expirePartitionSql,
	expireSql,
	isRetiredSql,
	listSql,
	purgeSql,
	recordedSql,
	retireSql,
	tenantsSql
} from './statements.sql.ts';

export type LogPosition = { readonly at: string; readonly id: string };
export type LogQuery = {
	readonly limit: number;
	readonly order?: 'newest' | 'oldest';
	readonly after?: LogPosition;
	readonly since?: string;
	readonly until?: string;
	readonly text?: string;
	readonly exact?: readonly { readonly path: readonly string[]; readonly value: string }[];
};
const invalid = (message: string) =>
	StoreError.of('invalid_input', 'decode', `append-only log: ${message}`);

/** Prepared operations share the declaration's scope, retention, JSON paths and native maintenance policy. */
export const log_statements = (input: AppendOnlyLogSpec) =>
	Effect.gen(function* () {
		const spec = yield* log_spec(input);
		const allowed = new Set(
			spec.indexes.flatMap((index) => index.paths.map((path) => JSON.stringify(path)))
		);
		const scopeValues = (scope: readonly string[]) =>
			scope.length === spec.scope.length && scope.every((value) => value !== '')
				? Effect.succeed(scope)
				: Effect.fail(invalid('scope does not match the declaration'));
		const list = (scope: readonly string[], query: LogQuery, pending: boolean) =>
			Effect.gen(function* () {
				const plan = validateLogQueryPlan({
					scope,
					expectedScopeLength: spec.scope.length,
					limit: query.limit,
					order: query.order,
					pending,
					after: query.after,
					since: query.since,
					until: query.until,
					exactPathKeys: (query.exact ?? []).map((filter) => JSON.stringify(filter.path)),
					allowedPathKeys: allowed
				});
				if (!plan.ok) return yield* invalid(plan.reason);
				return listSql(spec, scope, query, pending, plan);
			});
		return {
			tenants: (partition: string, after?: string) => {
				const guard = guardTenantLifecycleOp('tenants', spec.retirement, [partition]);
				if (!guard.ok || !spec.retirement)
					return Effect.fail(
						invalid(
							guard.ok ? 'tenant enumeration needs a partitioned retirement policy' : guard.reason
						)
					);
				return Effect.succeed(tenantsSql(spec, partition, after));
			},
			query: (scope: readonly string[], query: LogQuery) => list(scope, query, false),
			pending: (scope: readonly string[], query: Pick<LogQuery, 'limit' | 'after'>) =>
				list(scope, query, true),
			detail: (scope: readonly string[], id: string) =>
				Effect.gen(function* () {
					yield* scopeValues(scope);
					return detailSql(spec, scope, id);
				}),
			/** When each of `ids` was recorded, as `detail` answers it: the times an append answers. */
			recorded: (scope: readonly string[], ids: readonly string[]) =>
				Effect.gen(function* () {
					yield* scopeValues(scope);
					return recordedSql(spec, scope, ids);
				}),
			append: (scope: readonly string[], events: readonly Json[]) =>
				Effect.gen(function* () {
					yield* scopeValues(scope);
					return appendSql(spec, scope, events);
				}),
			is_retired: (scope: readonly string[]) => {
				const guard = guardTenantLifecycleOp('is_retired', spec.retirement, scope);
				if (!guard.ok || !spec.retirement)
					return Effect.fail(
						invalid(guard.ok ? 'retirement needs partition and tenant' : guard.reason)
					);
				return Effect.succeed(isRetiredSql(spec, scope));
			},
			retire: (scope: readonly string[]) => {
				const guard = guardTenantLifecycleOp('retire', spec.retirement, scope);
				if (!guard.ok) return Effect.fail(invalid(guard.reason));
				return Effect.succeed(retireSql(spec, scope));
			},
			purge: (scope: readonly string[]) => {
				const guard = guardTenantLifecycleOp('purge', spec.retirement, scope);
				if (!guard.ok) return Effect.fail(invalid(guard.reason));
				return Effect.succeed(purgeSql(spec, scope));
			},
			expire: (partition?: string) => {
				const guard = guardTenantLifecycleOp(
					'expire',
					spec.retirement,
					partition === undefined ? [] : [partition]
				);
				if (!guard.ok) return Effect.fail(invalid(guard.reason));
				if (spec.retirement && partition !== undefined)
					return Effect.succeed(expirePartitionSql(spec, partition));
				return Effect.succeed(expireSql(spec));
			}
		};
	});
