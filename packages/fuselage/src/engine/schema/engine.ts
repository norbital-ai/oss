// The engine's private objects: bookkeeping no author position, catalogue entry or page names, so none of it is
// a model. Every table the engine reads as a record is a system model (`src/system/**`), planned like a workspace's.
// This is the ONE registry of the rest, each with why it is not a model. Idempotent (`if not exists`, `or replace`),
// re-asserted on every apply (`apply_migrations`) and never dropped; a private table may reference a system table, so they
// render after the models (`schemaObjects`).
import { MINOR_FN, literal, q, type SchemaObject, type SchemaSpec } from '@norbital-ai/store';
import { AUDIT_FUNCTIONS } from './audit-sql.ts';
import {
	HISTORY_SCHEMA_TABLES,
	HISTORY_SCHEMA_REGISTER,
	HISTORY_SCHEMA_MATCH,
	HISTORY_SCHEMA_PURGE
} from './history.ts';

type PrivateBase = {
	name: string;
	why: string;
	sql: readonly string[];
	/** Native source migrations carry these definitions and must prove them independently of the host registry. */
	source?: true;
};
type Private =
	| (PrivateBase & { rank: 'table'; tables?: readonly string[] })
	| (PrivateBase & { rank: 'function'; functions?: readonly string[] })
	| (PrivateBase & { rank: 'index'; indexes: readonly string[] });

const FUSELAGE_SEQ =
	'create table if not exists fus_seq (model text not null, field text not null, scope text not null, value int not null, primary key (model, field, scope))';

/**
 * The one-time data step of a `seq` with a `start`: each series' counter from its highest stored number, so a draw
 * never repeats one; the floor itself is the draw's (`commit.ts`). Its scope text is `seqScope('', '', [per])`.
 */
export const seq_counter_objects = (tables: SchemaSpec['tables']): readonly SchemaObject[] =>
	Object.entries(tables).flatMap(([model, table]) =>
		Object.entries(table.fields).flatMap(([field, k]) => {
			const per = k.kind === 'seq' && k.start !== undefined ? k.per?.[0] : undefined;
			if (per === undefined) return [];
			return [
				{
					id: `backfill:${model}.${field}`,
					rank: 'backfill' as const,
					table: model,
					deps: [field, per],
					derived: true as const,
					drop: null,
					create: [
						FUSELAGE_SEQ,
						`insert into fus_seq (model, field, scope, value) select ${literal(model)}, ${literal(field)}, '["","",' || to_jsonb(${q(per)})::text || ']', max(${q(field)}) from ${q(model)} where ${q(field)} is not null and ${q(per)} is not null group by ${q(per)} on conflict (model, field, scope) do update set value = greatest(fus_seq.value, excluded.value)`
					]
				}
			];
		})
	);

/**
 * What the rows a workspace already holds need when a platform table gains a column: `fuselage build --migrations`
 * writes the step between adding the column and requiring it. A step hangs on the column it fills, so a workspace that
 * has the column never sees it. It stays here for good, because a workspace may skip releases, and reads only columns
 * that are never dropped, because a migration drops before it fills. New values for a column that stays have nothing
 * to hang on: put them in a new column.
 */
const PLATFORM_DATA: readonly {
	readonly table: string;
	readonly column: string;
	readonly sql: string;
}[] = [
	{
		table: 'sys_notification',
		column: 'source',
		sql: `update "sys_notification" set "source" = 'workspace' where "id" like 'event:%' or "id" like 'alert:%'`
	},
	// A connection a notice already went out on keeps carrying notices; the per-connection delivery rows it left
	// (no member) go, since each member's own notice now holds its deliveries.
	{
		table: 'sys_integration',
		column: 'notifies',
		sql: `with carried as (delete from "sys_notification" where "member" is null returning "recipient" ->> 'channel' as channel) update "sys_integration" set "notifies" = true where "id" in (select channel from carried)`
	}
];
export const platform_data_objects = (tables: SchemaSpec['tables']): readonly SchemaObject[] =>
	PLATFORM_DATA.flatMap(({ table, column, sql }) =>
		tables[table]?.fields[column] === undefined
			? []
			: [
					{
						id: `backfill:${table}.${column}`,
						rank: 'backfill' as const,
						table,
						deps: [column],
						derived: true as const,
						drop: null,
						create: [sql]
					}
				]
	);

const REGISTRY = (): readonly Private[] => [
	{
		name: 'fus_history_register',
		rank: 'function',
		source: true,
		functions: [
			'fus_history_register(model_name text, definition jsonb)',
			'fus_history_matches(history_model text, metadata jsonb, model_name text)',
			'fus_history_purge_fields(version_id text, model_name text, columns text[])'
		],
		why: 'Schema application registers definitions and preserves identities through declared renames.',
		sql: [HISTORY_SCHEMA_REGISTER, HISTORY_SCHEMA_MATCH, HISTORY_SCHEMA_PURGE]
	},
	{
		name: 'fus_audit',
		source: true,
		rank: 'function',
		functions: ['store_anonymise_fields(table_name text, record_id text)', 'fus_audit()'],
		why: 'raw SQL row history and held-record guards; an engine statement writes its own history',
		sql: AUDIT_FUNCTIONS
	},
	{
		name: 'fus_minor_units',
		rank: 'function',
		functions: ['fus_minor_units(c text)'],
		why: 'the money minor-unit CHECK helper: SQL, not a record',
		sql: [MINOR_FN]
	},
	{
		name: 'fus_assert',
		rank: 'function',
		functions: ['fus_assert(ok boolean, code text, detail text)'],
		why: "the one write statement's guard: raises BA001 inside the WITH chain",
		sql: [
			`create or replace function fus_assert(ok boolean, code text, detail text) returns boolean language plpgsql as $$
	begin
		if not coalesce(ok, false) then raise exception using errcode = 'BA001', message = code || coalesce(' ' || detail, ''); end if;
		return true;
	end $$`
		]
	},
	{
		name: 'fus_schema',
		rank: 'table',
		why: "the plan's own state: the applied slice and its fingerprint, one row",
		sql: [
			'create table if not exists fus_schema (one bool primary key default true check (one), fingerprint text not null, slice jsonb not null, applied_at timestamptz not null default now())'
		]
	},
	{
		name: 'fus_history',
		source: true,
		rank: 'table',
		why: "every model's row history, keyed by model and record: a log over all models, not one; a per-record restore is a `restored` revision naming its source in `restored_from`",
		sql: [
			`create table if not exists fus_history (collection text not null, record uuid not null, revision int not null, at timestamptz not null default now(), actor text, op text not null check (op in ('create', 'update', 'delete')), cause text not null check (cause in ('direct', 'cascade', 'derived', 'seed', 'erased', 'restored')), changes jsonb not null default '{}', restored_from int check ((cause = 'restored') = (restored_from is not null)), request uuid, operation text, meta jsonb not null default '{}'::jsonb)`,
			'create index if not exists fus_history__operation on fus_history(operation) where operation is not null',
			'create index if not exists fus_history__record on fus_history (collection, record, revision)'
		]
	},
	{
		name: 'fus_history_schemas',
		rank: 'table',
		source: true,
		tables: ['fus_history_schema', 'fus_history_current'],
		why: 'Immutable schema definitions and field identities let old revisions survive schema changes.',
		sql: HISTORY_SCHEMA_TABLES
	},
	{
		name: 'fus_audit_receipt',
		rank: 'table',
		why: 'Small commit correlation for the host-owned durable audit intent; payloads remain in the separate audit store.',
		sql: [
			'create table if not exists fus_audit_receipt (operation text primary key, at timestamptz not null, outcome_key text, digest text, run text, approval uuid, acknowledged_at timestamptz, expires_at timestamptz not null, expired_at timestamptz, constraint fus_audit_receipt__expiry_finite check (isfinite(expires_at) and (expired_at is null or isfinite(expired_at))))',
			'create index if not exists fus_audit_receipt__at on fus_audit_receipt(at)',
			'create index if not exists fus_audit_receipt__pending on fus_audit_receipt(operation) where acknowledged_at is null',
			'create index if not exists fus_audit_receipt__pending_outcome on fus_audit_receipt(outcome_key) where acknowledged_at is null'
		]
	},
	{
		name: 'fus_audit_erase',
		rank: 'table',
		why: 'Deferred history erasure retains only operation, record, revision and field names until external audit acknowledgement; never row payloads.',
		sql: [
			`create table if not exists fus_audit_erase (operation text not null references fus_audit_receipt(operation) on delete restrict deferrable initially deferred, collection text not null, record uuid not null, revision int not null, mode text not null check (mode in ('remove','anonymise')), purge text[] not null default '{}', keep_marker boolean not null, primary key(operation,collection,record,mode))`,
			'create index if not exists fus_audit_erase__record on fus_audit_erase(collection,record)'
		]
	},
	{
		name: 'fus_seq',
		rank: 'table',
		why: '`seq` counters per model, field and scope: a composite key, no id',
		sql: [FUSELAGE_SEQ]
	},
	{
		name: 'fus_idem',
		rank: 'table',
		tables: ['fus_idem', 'fus_idem_outcome'],
		why: "the idempotency gate: request keys and each one's recorded outcome",
		sql: [
			'create table if not exists fus_idem (key text primary key, digest text not null, issued_at timestamptz not null, run text)',
			'create index if not exists fus_idem_run on fus_idem (run) where run is not null',
			'create table if not exists fus_idem_outcome (key text primary key references fus_idem(key) on delete cascade, outcome jsonb not null)'
		]
	},
	{
		name: 'fus_rate',
		rank: 'table',
		why: 'rate-limit windows: a composite key, counted in the write statement',
		sql: [
			'create table if not exists fus_rate (rule text not null, bucket text not null, window_start timestamptz not null, n int not null, primary key (rule, bucket, window_start))'
		]
	},
	{
		name: 'fus_bulletin',
		rank: 'table',
		why: 'Workspace Bulletin tickets with sequential numbers, participant visibility, subscriptions, and bidirectional ticket links.',
		sql: [
			`create table if not exists fus_bulletin (
				id text primary key, number int not null default 0, member text not null, reporter text not null,
				kind text not null check (kind in ('feedback','request')), title text not null, body text not null,
				route text, files jsonb not null, status text not null check (status in ('open','working','blocked','done','dismissed')),
				conversation text, run text unique, events jsonb not null default '[]',
				participants jsonb not null default '{}', links jsonb not null default '[]',
				created_at text not null, updated_at text not null)`,
			'alter table fus_bulletin add column if not exists number int not null default 0',
			`alter table fus_bulletin add column if not exists participants jsonb not null default '{}'`,
			`alter table fus_bulletin add column if not exists links jsonb not null default '[]'`,
			'create index if not exists fus_bulletin_member on fus_bulletin(member, created_at)'
		]
	},
	{
		name: 'fus_push_subscriptions',
		rank: 'table',
		why: "a device's push endpoint and keys (a browser's web push, an iOS app's APNs token): device credentials no reader may see",
		sql: [
			`create table if not exists fus_push_subscriptions (id text primary key, "user" text not null references sys_user(id) on delete cascade, endpoint text not null, keys jsonb not null, kind text not null default 'web' check (kind in ('web', 'apns')))`
		]
	},
	{
		name: 'fus_notification_preferences',
		rank: 'table',
		why: "the channels switched on for a member's notices beyond the inbox (email, SMS, a workspace connection): one row each, set by the member or an administrator",
		sql: [
			`create table if not exists fus_notification_preferences (member text not null references sys_user(id) on delete cascade, channel text not null, connection text generated always as (nullif(nullif(channel, 'email'), 'sms')) stored references sys_integration(id) on delete cascade, primary key (member, channel))`,
			// one row per member with one channel and three switches by kind, before 0.0.159: a choice with a kind still on
			// keeps its channel. A table from before a kind existed has no column for it, and nothing was on there.
			`do $$ begin
	if exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'fus_notification_preferences' and column_name = 'approvals') then
		alter table fus_notification_preferences
			add column if not exists alerts boolean not null default false,
			add column if not exists bulletin boolean not null default false;
		delete from fus_notification_preferences where not (approvals or alerts or bulletin);
		alter table fus_notification_preferences
			drop constraint fus_notification_preferences_pkey,
			drop constraint if exists fus_notification_preferences_channel_check,
			alter column channel drop default,
			drop column approvals, drop column alerts, drop column bulletin,
			add column connection text generated always as (nullif(nullif(channel, 'email'), 'sms')) stored references sys_integration(id) on delete cascade,
			add primary key (member, channel);
	end if;
end $$`,
			'alter table fus_notification_preferences drop column if exists updated_at'
		]
	},
	{
		name: 'fus_channel_link',
		rank: 'table',
		why: "a member's own account on a workspace chat connection, linked by sending its code there: the platform's id for them, which no person types",
		sql: [
			'create table if not exists fus_channel_link (member text not null references sys_user(id) on delete cascade, integration text not null references sys_integration(id) on delete cascade, handle text not null, linked_at timestamptz not null default now(), primary key (member, integration), unique (integration, handle))',
			'create table if not exists fus_channel_link_code (code text primary key, member text not null references sys_user(id) on delete cascade, integration text not null references sys_integration(id) on delete cascade, expires_at timestamptz not null, unique (member, integration))'
		],
		tables: ['fus_channel_link', 'fus_channel_link_code']
	},
	{
		name: 'fus_conversation_notify',
		rank: 'table',
		why: 'per-run Norbius completion/confirmation notification subscriptions, consumed once when the running turn settles',
		sql: [
			`create table if not exists fus_conversation_notify (conversation text not null references sys_conversation(id) on delete cascade, member text not null references sys_user(id) on delete cascade, created_at timestamptz not null default now(), primary key (conversation, member))`,
			'alter table fus_conversation_notify drop column if exists channel'
		]
	},
	{
		name: 'fus_credential',
		rank: 'table',
		why: "an instance's sealed credentials (provider choice, secret, tokens, driver state, keys): host-only, never readable",
		sql: [
			'create table if not exists fus_credential (instance text not null references sys_integration (id) on delete cascade, name text not null, sealed text not null, primary key (instance, name))'
		]
	},
	{
		name: 'fus_seen_thread',
		rank: 'table',
		why: 'lightweight group and DM thread metadata observed on a conversation instance, kept even when filtered by `listen` so scope pickers list real names without storing message content',
		sql: [
			`create table if not exists fus_seen_thread (instance text not null references sys_integration (id) on delete cascade, thread text not null, kind text not null check (kind in ('dm', 'group')), title text, sender text, sender_name text, last_at timestamptz not null, primary key (instance, thread))`,
			'create index if not exists fus_seen_thread__recent on fus_seen_thread (instance, kind, last_at desc)'
		]
	},
	{
		name: 'fus_approvals',
		source: true,
		tables: ['fus_approvals', 'fus_approval_effect'],
		rank: 'table',
		why: 'the approval state machine, held-record checkpoints and frozen pending effects; approval_request is its readable face',
		sql: [
			`create table if not exists fus_approvals (id uuid primary key, state text not null check (state in ('Pending', 'ChangesRequested', 'Approved', 'Rejected', 'Superseded', 'Withdrawn')), step int not null, collection text not null, record text not null, action text not null, requestor text not null, requestor_user text, route jsonb not null, records jsonb not null, log jsonb not null default '[]', at timestamptz not null, closed_at timestamptz, seq bigint generated always as identity)`,
			`create index if not exists fus_approvals__open on fus_approvals (state) where state in ('Pending', 'ChangesRequested')`,
			`create table if not exists fus_approval_effect (
			request uuid not null references fus_approvals(id) on delete cascade,
			operation text not null, automation text not null, input jsonb not null,
			due_at timestamptz not null, actor text not null, starter jsonb not null, depth int not null,
			state text not null check (state in ('queued','failed')), error jsonb, finished_at timestamptz,
			primary key (request, operation, automation))`
		]
	},
	{
		name: 'fus_approvals_indexes',
		rank: 'index',
		indexes: [
			'fus_approvals__page',
			'fus_approvals__open_records',
			'fus_approvals__requestor',
			'fus_approvals__log',
			'fus_approvals__target',
			'fus_approvals__records'
		],
		why: 'host-managed indexes on fus_approvals for open-record lookups, inbox history, decision log queries, target lookups and the requests an erasure purges',
		sql: [
			`create index if not exists fus_approvals__page on fus_approvals (at desc, seq desc)`,
			`create index if not exists fus_approvals__open_records on fus_approvals using gin (records jsonb_path_ops) where state in ('Pending', 'ChangesRequested')`,
			`create index if not exists fus_approvals__requestor on fus_approvals (requestor, at desc)`,
			`create index if not exists fus_approvals__log on fus_approvals using gin (log jsonb_path_ops)`,
			`create index if not exists fus_approvals__target on fus_approvals (collection, record, at desc)`,
			// every request holding a record, closed ones too: an erasure purges them all
			`create index if not exists fus_approvals__records on fus_approvals using gin (records jsonb_path_ops)`
		]
	},
	{
		name: 'fus_timer_epoch',
		rank: 'table',
		why: 'one generation per active deadline source, shared by its offsets and queued occurrences',
		sql: [
			`create table if not exists fus_timer_epoch (trigger text not null, row_id text not null, epoch bigint not null, primary key (trigger, row_id))`
		]
	},
	{
		name: 'fus_timer',
		rank: 'table',
		why: 'armed time-trigger and dynamic-zone cron timers; internal scheduler bookkeeping, never queried as a model',
		sql: [
			`create table if not exists fus_timer (kind text not null check (kind in ('time', 'cron')), automation text not null, trigger text not null, row_id text not null, rung int not null, step int, instant timestamptz not null, due_at timestamptz not null, primary key (kind, automation, trigger, row_id, rung))`,
			`create index if not exists fus_timer__due_at on fus_timer (due_at)`
		]
	}
];

let objects: readonly SchemaObject[] | undefined;
/** Every private object as a never-dropped schema object `engine:<name>`. Lazy: the areas named above import the schema area. */
export function engineObjects(): readonly SchemaObject[] {
	objects ??= REGISTRY().map((o) => ({
		id: `engine:${o.name}`,
		rank: o.rank,
		table: '',
		deps: [],
		create: o.sql,
		drop: null
	}));
	return objects;
}

/** Definitions emitted into source-native migration files, not host-only objects that their proof may omit. */
export function source_objects(): readonly SchemaObject[] {
	const names = new Set(
		REGISTRY()
			.filter((object) => object.source === true)
			.map((object) => `engine:${object.name}`)
	);
	return engineObjects().filter((object) => names.has(object.id));
}

/** Every `(kind, owner)` pair `engineOwns` covers, whatever the inspected database holds at the time. */
export function engineOwned(sourceNative = false): readonly (readonly [string, string])[] {
	const pairs: [string, string][] = [];
	const registry = REGISTRY().filter((object) => !sourceNative || object.source !== true);
	for (const object of registry)
		if (object.rank === 'table')
			for (const owner of object.tables ?? [object.name])
				for (const kind of ['table', 'column', 'constraint', 'index', 'sequence'])
					pairs.push([kind, owner]);
		else if (object.rank === 'index')
			for (const index of object.indexes) pairs.push(['index_name', index]);
		else for (const fn of object.functions ?? [`${object.name}()`]) pairs.push(['function', fn]);
	return pairs;
}

/** The only host-owned definitions omitted from source migration proofs. Unknown objects always remain drift. */
export function engineOwns(
	kind: string,
	owner: string,
	sourceNative = false,
	line?: string
): boolean {
	const indexName = kind === 'index' && line !== undefined ? line.split(' ', 2)[1] : undefined;
	return REGISTRY()
		.filter((object) => !sourceNative || object.source !== true)
		.some((object) =>
			object.rank === 'table'
				? ['table', 'column', 'constraint', 'index', 'sequence'].includes(kind) &&
					(object.tables ?? [object.name]).includes(owner)
				: object.rank === 'index'
					? indexName !== undefined && object.indexes.includes(indexName)
					: kind === 'function' && (object.functions ?? [`${object.name}()`]).includes(owner)
		);
}
