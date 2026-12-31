// Statement cases of `statements.sql.ts`: each of the log's statements, described against the standalone and the scoped
// log's schema.
import type { AppendOnlyLogSpec } from './spec.ts';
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
	tenantsSql,
	type RetiringLogSpec
} from './statements.sql.ts';

const AT = '2026-09-25T10:00:00.000Z';
const TENANT = ['platform', 'tenant'];
const NEWEST = { ok: true, sqlOrder: 'DESC', cursorOp: '<' } as const;
const OLDEST = { ok: true, sqlOrder: 'ASC', cursorOp: '>' } as const;
const PAGE = { limit: 100 };
const AFTER = { ...PAGE, after: { at: AT, id: 'event-1' } };

/** What either log answers and takes, by its own scope. */
const shared = (label: string, spec: AppendOnlyLogSpec, scope: readonly string[]) => [
	{ name: `${label}: newest page`, statement: listSql(spec, scope, PAGE, false, NEWEST) },
	{ name: `${label}: oldest page`, statement: listSql(spec, scope, PAGE, false, OLDEST) },
	{
		name: `${label}: newest page after a cursor`,
		statement: listSql(spec, scope, AFTER, false, NEWEST)
	},
	{
		name: `${label}: oldest page after a cursor`,
		statement: listSql(spec, scope, AFTER, false, OLDEST)
	},
	{
		name: `${label}: page since a time`,
		statement: listSql(spec, scope, { ...PAGE, since: AT }, false, NEWEST)
	},
	{
		name: `${label}: page until a time`,
		statement: listSql(spec, scope, { ...PAGE, until: AT }, false, NEWEST)
	},
	{
		name: `${label}: page of a text`,
		statement: listSql(spec, scope, { ...PAGE, text: '100%' }, false, NEWEST)
	},
	...spec.indexes.map((index) => ({
		name: `${label}: page by ${index.name}`,
		statement: listSql(
			spec,
			scope,
			{ ...PAGE, exact: index.paths.map((path) => ({ path, value: 'x' })) },
			false,
			NEWEST
		)
	})),
	{
		name: `${label}: page by every filter`,
		statement: listSql(
			spec,
			scope,
			{
				...AFTER,
				since: AT,
				until: AT,
				text: 'x',
				exact: spec.indexes.flatMap((index) => index.paths.map((path) => ({ path, value: 'x' })))
			},
			false,
			NEWEST
		)
	},
	{ name: `${label}: pending`, statement: listSql(spec, scope, PAGE, true, OLDEST) },
	{
		name: `${label}: pending after a cursor`,
		statement: listSql(spec, scope, AFTER, true, OLDEST)
	},
	{ name: `${label}: detail`, statement: detailSql(spec, scope, 'event-1') },
	{ name: `${label}: recorded`, statement: recordedSql(spec, scope, ['event-1']) },
	{ name: `${label}: append`, statement: appendSql(spec, scope, [{ id: 'event-1' }]) }
];

export const cases = ({
	standalone,
	scoped
}: {
	readonly standalone: AppendOnlyLogSpec;
	readonly scoped: RetiringLogSpec;
}) => [
	...shared('standalone', standalone, []),
	{ name: 'standalone: expire', statement: expireSql(standalone) },
	...shared('scoped', scoped, [...TENANT, 'live']),
	{ name: 'scoped: expire', statement: expirePartitionSql(scoped, 'platform') },
	{ name: 'scoped: tenants', statement: tenantsSql(scoped, 'platform') },
	{ name: 'scoped: tenants after one', statement: tenantsSql(scoped, 'platform', 'tenant') },
	{ name: 'scoped: is retired', statement: isRetiredSql(scoped, TENANT) },
	{ name: 'scoped: retire', statement: retireSql(scoped, TENANT) },
	{ name: 'scoped: purge', statement: purgeSql(scoped, TENANT) }
];
