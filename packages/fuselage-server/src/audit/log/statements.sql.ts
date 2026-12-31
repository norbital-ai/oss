// The append-only log's statements (`statements.ts`), each built whole from its inputs and described against the schema
// by `statements.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { literal as lit, q, type Json } from '@norbital-ai/store';
import type { LogQueryPlanResult } from '../chain.kernel.ts';
import { log_path, type AppendOnlyLogSpec } from './spec.ts';
import type { LogQuery } from './statements.ts';

/** A log scoped by partition, tenant and environment, whose tenants are retired. */
export type RetiringLogSpec = Extract<AppendOnlyLogSpec, { readonly retirement: true }>;

const tableOf = (spec: AppendOnlyLogSpec) => `${q(spec.namespace)}.event`;
const retiredOf = (spec: AppendOnlyLogSpec) => `${q(spec.namespace)}.tenant_retirement`;
const retained = (spec: AppendOnlyLogSpec, alias: string) =>
	`${alias}.recorded_at>statement_timestamp()-interval '${spec.retention.days} days'`;
const base = (spec: AppendOnlyLogSpec, scope: readonly string[]) => {
	const params: Json[] = [...scope];
	const bind = (value: Json, type = '') => {
		params.push(value);
		return `$${params.length}${type === '' ? '' : `::${type}`}`;
	};
	const scopeWhere = spec.scope.map((field, index) => `r.${q(field)}=$${index + 1}`);
	const where = [...scopeWhere, retained(spec, 'r')];
	if (spec.retirement)
		where.push(
			`NOT EXISTS (SELECT 1 FROM ${retiredOf(spec)} WHERE ${q(spec.scope[0])}=$1 AND ${q(spec.scope[1])}=$2 AND retired_at IS NOT NULL)`
		);
	return { params, bind, where };
};
const position = `to_char(r.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const metadata = (spec: AppendOnlyLogSpec) =>
	`(r.event #- ARRAY[${spec.envelope.payload.map(lit).join(',')}]::text[]) || jsonb_build_object('recordedAt',to_char(r.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'payloadBytes',r.payload_bytes)`;
const record = `r.event || jsonb_build_object('recordedAt',to_char(r.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'payloadBytes',r.payload_bytes)`;

/** One page of tenants of a partition, after `after`. */
export const tenantsSql = (spec: RetiringLogSpec, partition: string, after?: string): Sql => {
	const tenant = q(spec.scope[1]);
	return {
		text: `SELECT ${tenant} AS tenant FROM ${retiredOf(spec)} WHERE ${q(spec.scope[0])}=$1${after === undefined ? '' : ` AND ${tenant}>$2`} ORDER BY ${tenant} LIMIT ${spec.retention.batch}`,
		params: after === undefined ? [partition] : [partition, after]
	};
};

/** One page of events as `plan` orders them, and one more to tell whether another follows; `pending`, the preparations without a terminal event. */
export const listSql = (
	spec: AppendOnlyLogSpec,
	scope: readonly string[],
	query: LogQuery,
	pending: boolean,
	plan: Extract<LogQueryPlanResult, { readonly ok: true }>
): Sql => {
	const table = tableOf(spec);
	const { params, bind, where } = base(spec, scope);
	for (const filter of query.exact ?? []) {
		where.push(`${log_path(filter.path, 'r.event')}=${bind(filter.value)}`);
	}
	if (query.since !== undefined) where.push(`r.occurred_at>=${bind(query.since, 'timestamptz')}`);
	if (query.until !== undefined) where.push(`r.occurred_at<${bind(query.until, 'timestamptz')}`);
	if (query.text !== undefined && query.text !== '')
		where.push(
			`r.document ILIKE ${bind(`%${query.text.replace(/[\\%_]/g, '\\$&')}%`)} ESCAPE '\\'`
		);
	const order = plan.sqlOrder;
	if (query.after !== undefined)
		where.push(
			`(r.occurred_at,r.id) ${plan.cursorOp} (${bind(query.after.at, 'timestamptz')},${bind(query.after.id)})`
		);
	if (pending) {
		where.push(`${log_path(spec.pending.status, 'r.event')}=${lit(spec.pending.prepared)}`);
		where.push(
			`NOT EXISTS (SELECT 1 FROM ${table} terminal WHERE ${[
				...spec.scope.map((field) => `terminal.${q(field)}=r.${q(field)}`),
				`terminal.id=(${log_path(spec.pending.operation, 'r.event')}) || ${lit(spec.pending.terminalSuffix)}`,
				`${log_path(spec.pending.operation, 'terminal.event')}=${log_path(spec.pending.operation, 'r.event')}`,
				`${log_path(spec.pending.status, 'terminal.event')} NOT IN (${spec.pending.unresolved.map(lit).join(',')})`,
				retained(spec, 'terminal')
			].join(' AND ')})`
		);
	}
	return {
		text: `SELECT ${pending ? record : metadata(spec)} AS ${pending ? 'record' : 'summary'},${position} AS position FROM ${table} r WHERE ${where.join(' AND ')} ORDER BY r.occurred_at ${order},r.id ${order} LIMIT ${bind(query.limit + 1)}`,
		params
	};
};

/** One event with its payload. */
export const detailSql = (spec: AppendOnlyLogSpec, scope: readonly string[], id: string): Sql => {
	const { params, bind, where } = base(spec, scope);
	where.push(`r.id=${bind(id)}`);
	return {
		text: `SELECT ${record} AS record FROM ${tableOf(spec)} r WHERE ${where.join(' AND ')}`,
		params
	};
};

/** When each of `ids` was recorded. */
export const recordedSql = (
	spec: AppendOnlyLogSpec,
	scope: readonly string[],
	ids: readonly string[]
): Sql => {
	const { params, bind, where } = base(spec, scope);
	where.push(
		`r.id = ANY(ARRAY(SELECT jsonb_array_elements_text(${bind(JSON.stringify(ids))}::jsonb)))`
	);
	return {
		text: `SELECT r.id, to_char(r.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at FROM ${tableOf(spec)} r WHERE ${where.join(' AND ')}`,
		params
	};
};

/** Appends `events` through the log's own function. */
export const appendSql = (
	spec: AppendOnlyLogSpec,
	scope: readonly string[],
	events: readonly Json[]
): Sql => ({
	text: `SELECT ${q(spec.namespace)}.append(${[...scope.map((_, i) => `$${i + 1}`), `$${scope.length + 1}::jsonb`].join(',')})`,
	params: [...scope, JSON.stringify(events)]
});

/** Whether a partition's tenant is retired. */
export const isRetiredSql = (spec: RetiringLogSpec, scope: readonly string[]): Sql => ({
	text: `SELECT EXISTS (SELECT 1 FROM ${retiredOf(spec)} WHERE ${q(spec.scope[0])}=$1 AND ${q(spec.scope[1])}=$2 AND retired_at IS NOT NULL) AS retired`,
	params: [...scope]
});

/** Retires a partition's tenant through the log's own function. */
export const retireSql = (spec: AppendOnlyLogSpec, scope: readonly string[]): Sql => ({
	text: `SELECT ${q(spec.namespace)}.retire_tenant($1,$2)`,
	params: [...scope]
});

/** Deletes one batch of a retired tenant's events through the log's own function. */
export const purgeSql = (spec: AppendOnlyLogSpec, scope: readonly string[]): Sql => ({
	text: `SELECT ${q(spec.namespace)}.purge_tenant($1,$2) AS removed`,
	params: [...scope]
});

/** Deletes one batch of a partition's expired events through the log's own function. */
export const expirePartitionSql = (spec: AppendOnlyLogSpec, partition: string): Sql => ({
	text: `SELECT ${q(spec.namespace)}.expire($1) AS removed`,
	params: [partition]
});

/** Deletes one batch of a standalone log's expired events. */
export const expireSql = (spec: AppendOnlyLogSpec): Sql => {
	const table = tableOf(spec);
	return {
		text: `WITH expired AS (SELECT ctid FROM ${table} WHERE recorded_at<=statement_timestamp()-interval '${spec.retention.days} days' ORDER BY recorded_at,id LIMIT ${spec.retention.batch} FOR UPDATE SKIP LOCKED), removed AS (DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM expired) RETURNING 1) SELECT count(*)::integer AS removed FROM removed`,
		params: []
	};
};
