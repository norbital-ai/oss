// Seed packs as hosts read them: `pack.json` plus `rows/<model>.jsonl`, written by `fuselage build`
// (fuselage-cli's compiler/artifact/seed.ts). Loading one is a restore into a database with no workspace rows. Here, not in the
// compiler, so any host (tethered or untethered) loads packs through `@norbital-ai/fuselage/engine` without the build toolchain.
import { EMBED } from '../integrations/embed.ts';
import { INDEX } from './index-run.ts';
import { SYSTEM } from '../../system/index.ts';
import { Effect, FileSystem, Schema, Stream } from 'effect';
import { literal } from '@norbital-ai/store';
import { enqueue } from '../runs/queue.ts';
import { queueTranslations } from '../runs/translation.ts';
import { reconcileTimers } from '../runs/timers.ts';
import { CapturedResult, nativeCommit } from '../db/captured.ts';
import { Chain } from './sql.ts';
import type { Json } from '../../decl/values.ts';
import {
	DbError,
	type PackCapture,
	type PackCursor,
	type PackStep,
	type Sql
} from '@norbital-ai/host-api';
import type { RowData } from '../contracts.ts';
import type { EngineManifest } from '../manifest.ts';
import type { TenantDbShape as TenantDb } from '../db/tenant-db.ts';
import { cyclic } from '../identity/graph.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { restorer, SYNC_SEED } from './seed.ts';
import { storedField, storedRowSql } from '../db/stored.ts';
import { jsonArray } from './shared.ts';
export { SYNC_SEED };
import { decodeConfiguration, definitionOf } from '../integrations/instances.ts';
import { scope_of } from '../../decl/runtime/integration.ts';
import { catalog_of } from '../access/pred.ts';
import { null_row_sql, q } from '@norbital-ai/store';
import { WorkspaceThemeData } from '../../decl/theme.ts';
import { THEME_KEY } from '../theme.ts';
/** A seed pack's decoded `pack.json`: its name, hash, starting automations, row counts per model and asset list. */
export type PackJson = typeof PackSchema.Type;
export type SeedAsset = PackJson['assets'][number];
export type Pack = {
	dir: string;
	meta: PackJson;
	rows: {
		readonly [model: string]: readonly {
			readonly [field: string]: Json;
		}[];
	};
};
/** The system models a pack may seed, in load order: teams, their members, then integration instances (a personal one names its member). */
export const IDENTITY = ['sys_team', 'sys_user', 'sys_integration'] as const;
/** Runtime config table seedable exclusively for non-secret initial display settings (`theme`). */
export const CONFIG_SEED = ['sys_config'] as const;
const SEEDABLE_CONFIG_KEYS = new Set<string>([THEME_KEY]);
const decodeSeedTheme = Schema.decodeUnknownSync(Schema.fromJsonString(WorkspaceThemeData));
const IDENTITY_COLUMNS = {
	sys_team: ['id', 'name', 'parent', 'policies'],
	sys_user: [
		'id',
		'name',
		'email',
		'kind',
		'active',
		'admin',
		'team',
		'phone',
		'telegram',
		'slack',
		'discord',
		'time_zone'
	],
	sys_integration: ['id', 'integration', 'name', 'owner', 'active', 'configuration', 'notifies']
} satisfies Record<(typeof IDENTITY)[number], readonly string[]>;
/**
 * A pack's teams are its workspace's starting teams: each holds declared policies and sits under a team of the same pack,
 * and a seeded member's `team` is one of them. An instance seed is a run-time instance of a defined integration, of its one
 * kind: a workspace integration's has no owner, a personal one's names its member. Credentials and envoy deployment are
 * configured at runtime, never seeded.
 * The seeded instances come back as they are stored: their configuration decoded, its defaults filled.
 */
export function decode_identity(
	m: Pick<EngineManifest, 'models' | 'policies' | 'integrations'>,
	rows: Pack['rows']
): Pack['rows'] {
	const unknown = Object.keys(rows).find(
		(c) =>
			!Object.hasOwn(m.models, c) &&
			!IDENTITY.some((i) => i === c) &&
			!CONFIG_SEED.some((i) => i === c) &&
			!SYNC_SEED.some((s) => s === c)
	);
	if (unknown !== undefined)
		throw FuselageError.make('seed_decode', 'decode', `seed: unknown model '${unknown}'`);
	// every team row carries the same columns, so one statement inserts a parent with its children
	const teams = (rows['sys_team'] ?? []).map((row): RowData => ({
		parent: null,
		policies: [],
		...row
	}));
	const parents = new Map(
		teams.map((row) => [
			String(row['id']),
			typeof row['parent'] === 'string' ? row['parent'] : null
		])
	);
	for (const [i, row] of teams.entries()) {
		const fail = (message: string): never => {
			throw FuselageError.make('seed_decode', 'decode', `seed sys_team[${i}]: ${message}`);
		};
		const { id, parent, policies } = row;
		if (typeof id !== 'string' || typeof row['name'] !== 'string')
			fail('a team carries its id and name');
		const policyList = jsonArray(policies) ? policies : [policies];
		if (policyList.length > 1)
			fail('a team may hold at most one policy; compose policies with extends in source');
		const unknown = policyList.find(
			(policy) => typeof policy !== 'string' || !Object.hasOwn(m.policies, policy)
		);
		if (unknown !== undefined) fail(`'${String(unknown)}' is not a policy declared in source`);
		const wrongAudience = policyList.find((policy) => {
			const spec = typeof policy === 'string' ? m.policies[policy] : undefined;
			return spec !== undefined && spec.audience !== 'member' && spec.audience !== 'kiosk';
		});
		if (wrongAudience !== undefined)
			fail(
				`'${String(wrongAudience)}' cannot be assigned to a team (only 'member' and 'kiosk' policies may be assigned to teams)`
			);
		if (parent !== null && (typeof parent !== 'string' || !parents.has(parent)))
			fail('parent must be a team of the same pack');
		if (cyclic((team) => parents.get(team), String(id))) fail('a team cannot sit under itself');
	}
	for (const [i, row] of (rows['sys_user'] ?? []).entries()) {
		const team = row['team'];
		if (team !== undefined && team !== null && (typeof team !== 'string' || !parents.has(team)))
			throw FuselageError.make(
				'seed_decode',
				'decode',
				`seed sys_user[${i}]: team must be the id of a sys_team row of the same pack`
			);
	}
	const columns = IDENTITY_COLUMNS.sys_integration;
	const instances = (rows['sys_integration'] ?? []).map((row, i) => {
		const fail = (message: string): never => {
			throw FuselageError.make('seed_decode', 'decode', `seed sys_integration[${i}]: ${message}`);
		};
		const extra = Object.keys(row).find((k) => !columns.includes(k));
		if (extra !== undefined)
			fail(
				`'${extra}' is not seeded (an instance seeds ${columns.join(', ')}; credentials and envoy deployment are runtime settings)`
			);
		if (typeof row['id'] !== 'string') fail('every row carries its id');
		const def =
			definitionOf(m, String(row['integration'])) ??
			fail(`no integration '${String(row['integration'])}' is defined`);
		if ((scope_of(def) === 'personal') !== ((row['owner'] ?? null) !== null))
			fail(
				scope_of(def) === 'personal'
					? `'${String(row['integration'])}' is a personal integration: its instance names its member as owner`
					: `'${String(row['integration'])}' is a workspace integration: its instance has no owner`
			);
		const configuration = decodeConfiguration(def, row['configuration'] ?? {});
		return 'problem' in configuration
			? fail(configuration.problem)
			: { ...row, configuration: configuration.value };
	});
	const configs = (rows['sys_config'] ?? []).map(
		(row, i): { readonly key: string; readonly value: string } => {
			const extra = Object.keys(row).find((k) => k !== 'key' && k !== 'value');
			if (extra !== undefined)
				throw FuselageError.make(
					'seed_decode',
					'decode',
					`seed sys_config[${i}]: '${extra}' is not a sys_config column`
				);
			const key = row['key'],
				value = row['value'];
			if (typeof key !== 'string' || !SEEDABLE_CONFIG_KEYS.has(key))
				throw FuselageError.make(
					'seed_decode',
					'decode',
					`seed sys_config[${i}]: only ${[...SEEDABLE_CONFIG_KEYS].join(', ')} may be seeded in sys_config`
				);
			if (typeof value !== 'string')
				throw FuselageError.make(
					'seed_decode',
					'decode',
					`seed sys_config[${i}]: '${key}' value must be a JSON string`
				);
			try {
				decodeSeedTheme(value);
			} catch (error) {
				throw FuselageError.make(
					'seed_decode',
					'decode',
					`seed sys_config[${i}]: invalid '${key}' theme JSON: ${error instanceof Error ? error.message : String(error)}`
				);
			}
			return { key, value };
		}
	);
	return {
		...rows,
		...(rows['sys_team'] === undefined ? {} : { sys_team: teams }),
		...(rows['sys_integration'] === undefined ? {} : { sys_integration: instances }),
		...(rows['sys_config'] === undefined ? {} : { sys_config: configs })
	};
}
const MODEL_NAME = /^[a-z][a-z0-9_]*$/;
const LINE_CHECKPOINT_STRIDE = 64;
const isSafeAssetPath = (path: string): boolean => {
	if (path.length === 0 || path.startsWith('/') || path.includes('\\') || path.includes('\0'))
		return false;
	return path
		.split('/')
		.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
};
const SafeAssetPath = Schema.String.check(Schema.makeFilter(isSafeAssetPath));
const PackSchema = Schema.Struct({
	format: Schema.Literal(1),
	name: Schema.String,
	hash: Schema.String,
	start: Schema.Array(Schema.String),
	rows: Schema.Record(Schema.String, Schema.Int),
	assets: Schema.Array(
		Schema.Struct({
			path: SafeAssetPath,
			sha256: Schema.String,
			bytes: Schema.Int,
			content_type: Schema.String
		})
	)
});
const RowSchema = Schema.Record(Schema.String, Schema.Json);
const decodeJson = <A, I>(schema: Schema.Codec<A, I>, text: string) =>
	Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
		Effect.mapError((cause) => FuselageError.make('seed_decode', 'decode', cause.message, cause))
	);
/** A rows file's lines from row `from` on, cut from its bytes: one row each, decoded as it is read. */
function* linesOf(bytes: Uint8Array, from = 0, checkpoints: number[] = [0]) {
	const targetBucket = Math.floor(Math.max(0, from) / LINE_CHECKPOINT_STRIDE);
	const bucket = Math.min(targetBucket, checkpoints.length - 1);
	let start = checkpoints[bucket] ?? 0,
		line = bucket * LINE_CHECKPOINT_STRIDE;
	for (let at = bytes.indexOf(10, start); at !== -1; start = at + 1, at = bytes.indexOf(10, start))
		if (at > start) {
			if (line % LINE_CHECKPOINT_STRIDE === 0) {
				const idx = line / LINE_CHECKPOINT_STRIDE;
				if (idx === checkpoints.length) checkpoints.push(start);
			}
			if (line >= from) yield { slice: bytes.subarray(start, at), line };
			line++;
		}
	if (start < bytes.length) {
		if (line % LINE_CHECKPOINT_STRIDE === 0) {
			const idx = line / LINE_CHECKPOINT_STRIDE;
			if (idx === checkpoints.length) checkpoints.push(start);
		}
		if (line >= from) yield { slice: bytes.subarray(start), line };
	}
}
const isPlainRow = (value: unknown): value is RowData =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
const parseSeedLine = (raw: string): Effect.Effect<RowData, FuselageError> =>
	Effect.try({
		try: () => {
			// JSON.parse can only produce valid JSON values (`Schema.Json`), so verifying a plain object avoids recursive Schema.Json traversal on every row.
			const parsed: unknown = JSON.parse(raw);
			if (!isPlainRow(parsed)) throw new Error('Expected a JSON object row');
			return parsed;
		},
		catch: (cause) => FuselageError.make('seed_decode', 'decode', String(cause), cause)
	});
/** A pack as a loader takes it: its `pack.json` and each model's rows from row `from`, streamed when restored. */
export type PackSource = {
	readonly meta: PackJson;
	readonly rows: (model: string, from: number) => Stream.Stream<RowData, FuselageError>;
	/** One of `meta.assets`' bytes, by its path. */
	readonly asset: (path: string) => Effect.Effect<Uint8Array, FuselageError, FileSystem.FileSystem>;
};
/** A pack directory's `assets/<path>`. */
const assetAt = (dir: string) => (path: string) =>
	!isSafeAssetPath(path)
		? Effect.fail(FuselageError.make('seed_decode', 'decode', `seed: invalid asset path '${path}'`))
		: Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFile(`${dir}/assets/${path}`)).pipe(
				Effect.mapError((cause) =>
					FuselageError.make('seed_decode', 'decode', cause.message, cause)
				)
			);
export const source_of = (pack: Pack): PackSource => ({
	meta: pack.meta,
	rows: (model, from) => Stream.fromIterable((pack.rows[model] ?? []).slice(from)),
	asset: assetAt(pack.dir)
});
/**
 * Rows a host holds in memory (`fuselage seed`'s, never written to its disk) as a pack named `name`; each asset's bytes come
 * from `asset`, the host's store of what the seeding run uploaded.
 */
export const memory_source = (
	name: string,
	rows: Pack['rows'],
	start: readonly string[],
	assets: readonly SeedAsset[],
	asset: (path: string) => Effect.Effect<Uint8Array, FuselageError>
): PackSource => ({
	meta: {
		format: 1,
		name,
		hash: '',
		start,
		rows: Object.fromEntries(Object.entries(rows).map(([c, r]) => [c, r.length])),
		assets
	},
	rows: (model, from) => {
		const list = rows[model];
		if (list === undefined || from >= list.length) return Stream.empty;
		function* fromOffset(items: readonly RowData[]) {
			for (let i = from; i < items.length; i++) {
				const item = items[i];
				if (item !== undefined) yield item;
			}
		}
		return Stream.fromIterable(fromOffset(list), { chunkSize: 64 });
	},
	asset
});
/** A pack whose rows stay on disk until each model is restored, a line at a time. */
export const read_pack_source = Effect.fn('Fuselage.read_pack_source')(function* (dir: string) {
	const fs = yield* FileSystem.FileSystem;
	// posix, relative to a release's files port or absolute on this disk
	const meta = yield* decodeJson(PackSchema, yield* fs.readFileString(`${dir}/pack.json`));
	// the model being restored, read once for all of its steps; sparse checkpoints every 64 lines keep chunked resumes O(1)
	let held:
		| { readonly model: string; readonly bytes: Uint8Array; readonly checkpoints: number[] }
		| undefined;
	const stateOf = (model: string) =>
		!MODEL_NAME.test(model)
			? Effect.fail(
					FuselageError.make('seed_decode', 'decode', `seed: invalid model name '${model}'`)
				)
			: held?.model === model
				? Effect.succeed(held)
				: Effect.suspend(() => {
						held = undefined;
						return fs.readFile(`${dir}/rows/${model}.jsonl`);
					}).pipe(
						Effect.mapError((cause) =>
							FuselageError.make('seed_decode', 'decode', cause.message, cause)
						),
						Effect.map((bytes) => {
							held = { model, bytes, checkpoints: [0] };
							return held;
						})
					);
	const text = new TextDecoder();
	return {
		meta,
		asset: assetAt(dir),
		rows: (model: string, from: number) =>
			!MODEL_NAME.test(model)
				? Stream.fail(
						FuselageError.make('seed_decode', 'decode', `seed: invalid model name '${model}'`)
					)
				: Object.hasOwn(meta.rows, model)
					? Stream.unwrap(
							Effect.map(stateOf(model), (entry) =>
								Stream.fromIterable(linesOf(entry.bytes, from, entry.checkpoints), {
									chunkSize: 64
								}).pipe(Stream.mapEffect(({ slice }) => parseSeedLine(text.decode(slice))))
							)
						)
					: Stream.empty
	} satisfies PackSource;
});
/** Every model's rows in memory, for in-process hosts and test kits. */
export const read_pack = Effect.fn('Fuselage.read_pack')(function* (dir: string) {
	const source = yield* read_pack_source(dir);
	const entries = yield* Effect.forEach(
		Object.keys(source.meta.rows),
		(c) =>
			Stream.runCollect(source.rows(c, 0)).pipe(
				Effect.map((rows) => [c, Array.from(rows)] as const)
			),
		{ concurrency: 'unbounded' }
	);
	return { dir, meta: source.meta, rows: Object.fromEntries(entries) } satisfies Pack;
});
/** A pack load's step: `more` while steps remain; `loaded`, or `hadRows` when the database had rows and nothing changed. */
/**
 * Loads a pack only into a database with no workspace rows, in bounded steps (one unit of
 * work each): identity first, then the restore of every model in relationship order (`restorer`'s steps).
 */
export const packLoader = Effect.fn('Fuselage.packLoader')(function* (
	db: TenantDb,
	m: EngineManifest,
	pack: PackSource,
	now: string
) {
	const identities: ReadonlySet<string> = new Set([...IDENTITY, ...CONFIG_SEED]);
	const cat = catalog_of(m);
	const names = Object.keys(pack.meta.rows);
	const tenant = names.filter((c) => !identities.has(c));
	const identityStep = Effect.gen(function* () {
		// every model is named (an unknown one is refused); only the teams, members and instances are read here
		const identityRows = Object.fromEntries(
			yield* Effect.forEach(names, (c) =>
				(identities.has(c) ? Stream.runCollect(pack.rows(c, 0)) : Effect.succeed([])).pipe(
					Effect.map((rows) => [c, Array.from(rows)] as const)
				)
			)
		);
		const identity = yield* Effect.try({
			try: () => decode_identity(m, identityRows),
			catch: (error) =>
				error instanceof FuselageError
					? error
					: FuselageError.make('seed_decode', 'decode', String(error), error)
		});
		const tables = [
			...IDENTITY,
			...SYNC_SEED,
			...Object.keys(m.models).filter((table) => !Object.hasOwn(SYSTEM.models, table))
		];
		const [probe] = yield* db.read([
			{
				text: tables.map((t) => `SELECT 1 FROM "${t}"`).join(' UNION ALL ') + ' LIMIT 1',
				params: []
			}
		]);
		if (probe === undefined)
			return yield* Effect.fail(
				DbError.make('XX000', 'The database did not answer the seed emptiness read.')
			);
		if (probe.rows.length > 0) return false;
		const probeSql = tables.map((table) => `select 1 from ${q(table)}`).join(' union all ');
		const body = `begin if exists (${probeSql}) then raise exception using errcode = 'BP001', message = 'the seed database is no longer empty'; end if; end`;
		const statements: Sql[] = [{ text: `do ${literal(body)}`, params: [] }];
		// Model and decoding finished before the batch: no stream, file or guest work holds its locks.
		for (const table of IDENTITY)
			for (const rows of Map.groupBy(identity[table] ?? [], (row) =>
				IDENTITY_COLUMNS[table].filter((column) => row[column] !== undefined).join()
			).values()) {
				const first = rows[0];
				if (first === undefined) continue;
				const columns = IDENTITY_COLUMNS[table].filter((column) => first[column] !== undefined);
				statements.push({
					text: `insert into ${q(table)} (${columns.map(q).join(', ')}) select ${columns.map((column) => `r.${q(column)}`).join(', ')}
					from jsonb_populate_recordset(${null_row_sql(table, cat.models.get(table)?.fields.keys() ?? [])}, $1::jsonb) r on conflict (id) do nothing`,
					params: [JSON.stringify(rows)]
				});
			}
		for (const row of identity['sys_config'] ?? []) {
			if (typeof row['key'] === 'string' && typeof row['value'] === 'string') {
				statements.push({
					text: 'insert into "sys_config" ("key", "value") values ($1, $2) on conflict ("key") do nothing',
					params: [row['key'], row['value']]
				});
			}
		}
		return yield* db
			.transaction({
				statements,
				lock: { tables, mode: 'SHARE ROW EXCLUSIVE', advisory: ['fuselage:seed'] }
			})
			.pipe(
				Effect.as(true),
				Effect.catchTag('DbError', (error) =>
					error.sqlstate === 'BP001' ? Effect.succeed(false) : Effect.fail(error)
				)
			);
	});
	const restore = yield* restorer(m, db, { models: tenant, rows: pack.rows }, now);
	// a pack writes past the acts that queue `fuselage.embed`: seeded rows of a semantic model would never get a vector; its
	// `start` automations are queued with the rows, so no host carries them to a later admission
	const embed = Effect.suspend(() => {
		const runs = [
			...(tenant.some((c) => m.models[c]?.search?.semantic !== undefined)
				? [{ automation: EMBED, input: {}, due_at: now, cause: 'schedule', depth: 0 }]
				: []),
			// nor would a pure search index's vector, which only an act evaluates
			...(tenant.some((c) =>
				Object.values(m.models[c]?.search?.indexes ?? {}).some((index) => index.field === undefined)
			)
				? [{ automation: INDEX, input: {}, due_at: now, cause: 'schedule', depth: 0 }]
				: []),
			...pack.meta.start.map((automation) => ({
				automation,
				input: {},
				due_at: now,
				cause: 'start',
				depth: 0
			}))
		];
		const chain = new Chain();
		if (runs.length > 0) enqueue(chain, runs);
		queueTranslations(m, chain, now);
		if (chain.captures.length === 0) return Effect.void;
		return nativeCommit(db.write, 'bootstrap', chain, CapturedResult).pipe(Effect.asVoid);
	});
	let phase: 'identify' | 'restore' | 'loaded' | 'hadRows' = 'identify';
	const step = Effect.gen(function* () {
		if (phase === 'loaded' || phase === 'hadRows') return phase;
		if (phase === 'identify') {
			const restored = yield* identityStep;
			phase = restored ? 'restore' : 'hadRows';
			return restored ? ('more' as const) : ('hadRows' as const);
		}
		if (yield* restore.step) return 'more' as const;
		yield* embed;
		yield* reconcileTimers(m, db, now);
		phase = 'loaded';
		return 'loaded' as const;
	});
	return { step };
});
/** A loader's steps one after another, to its answer (test kits; a host enters each alone). */
export const drain = <E, R>(step: Effect.Effect<PackStep, E, R>) =>
	Effect.gen(function* () {
		let answer = yield* step;
		while (answer === 'more') answer = yield* step;
		return answer;
	});
/** `packLoader` whole: `false` when the database had rows and nothing changed. */
export const load_pack = Effect.fn('Fuselage.load_pack')(function* (
	db: TenantDb,
	m: EngineManifest,
	pack: PackSource,
	now: string
) {
	return (yield* drain((yield* packLoader(db, m, pack, now)).step)) === 'loaded';
});

/** The models a capture reads, in load order: identity, then the workspace's own. */
const captured_models = (m: EngineManifest): readonly string[] => [
	...IDENTITY,
	...Object.keys(m.models).filter((c) => !Object.hasOwn(SYSTEM.models, c))
];
const CAPTURE_PAGE = 500;
const CapturedRows = Schema.fromJsonString(Schema.Array(RowSchema));
const CapturedFiles = Schema.fromJsonString(
	Schema.Array(
		Schema.Struct({
			id: Schema.String,
			name: Schema.String,
			mime: Schema.String,
			size: Schema.Int,
			sha256: Schema.String
		})
	)
);
/**
 * One page of a branch's rows as a pack holds them (`packLoader`'s inverse): teams, members and integration instances
 * in their seeded columns, then every workspace model's stored fields. Roll-ups and computed fields are left to the
 * database, and so is a row's revision; a `file` value names its bytes as the asset `assets/<sha256>/<name>` (a bank tree's own layout). `next` is the cursor of the page after it.
 */
export const capture_pack = Effect.fn('Fuselage.capture_pack')(function* (
	db: TenantDb,
	m: EngineManifest,
	cursor: PackCursor | null
) {
	const cat = catalog_of(m);
	const models = captured_models(m);
	const model = cursor?.model ?? models[0];
	const info = model === undefined ? undefined : cat.models.get(model);
	if (model === undefined || info === undefined || !models.includes(model))
		return yield* FuselageError.make(
			'seed_decode',
			'decode',
			`capture: unknown model '${String(model)}'`
		);
	const identity = IDENTITY.find((i) => i === model);
	const declared = m.models[model]?.fields ?? {};
	const fields = [...info.fields.values()].filter((field) =>
		identity === undefined
			? field.computed !== true &&
				!field.name.includes('.') &&
				// history starts again with the reload, so every row is at its first revision
				field.name !== 'revision' &&
				declared[field.name]?.kind !== 'sum' &&
				declared[field.name]?.kind !== 'count'
			: IDENTITY_COLUMNS[identity].some((column) => column === field.name)
	);
	// ponytail: each page sorts the table by id text; a keyset on the native key if a workspace outgrows it
	const stored = yield* db.value(CapturedRows, {
		text: `SELECT COALESCE(jsonb_agg(r.j ORDER BY r.k), '[]'::jsonb)::text FROM (
			SELECT ${storedRowSql(cat, model, 't')} AS j, t.id::text COLLATE "C" AS k FROM ${q(model)} t
			WHERE ($1::text IS NULL OR t.id::text COLLATE "C" > $1)${model === 'sys_user' ? ` AND t.kind <> 'anonymous'` : ''}
			ORDER BY k LIMIT ${CAPTURE_PAGE}) r`,
		params: [cursor?.after ?? null]
	});
	const fileFields = fields.filter((field) => declared[field.name]?.kind === 'file');
	const fileIds = (value: Json | undefined): readonly string[] =>
		jsonArray(value)
			? value.flatMap(fileIds)
			: typeof value === 'object' && value !== null && typeof value['id'] === 'string'
				? [value['id']]
				: [];
	const ids = [
		...new Set(stored.flatMap((row) => fileFields.flatMap((field) => fileIds(row[field.column]))))
	];
	const files = new Map(
		ids.length === 0
			? []
			: (yield* db.value(CapturedFiles, {
					text: `SELECT COALESCE(jsonb_agg(jsonb_build_object('id', f.id, 'name', f.name, 'mime', f.mime, 'size', f.size, 'sha256', f.sha256)), '[]'::jsonb)::text
						FROM sys_file f WHERE f.id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
					params: [JSON.stringify(ids)]
				})).map((file) => [file.id, file] as const)
	);
	const assets = new Map<string, SeedAsset>();
	const asset = (value: Json): Effect.Effect<Json, FuselageError> => {
		if (jsonArray(value)) return Effect.forEach(value, asset);
		const [id] = fileIds(value);
		if (id === undefined) return Effect.succeed(value);
		const file = files.get(id);
		if (file === undefined)
			return Effect.fail(
				FuselageError.make(
					'seed_decode',
					'decode',
					`capture ${model}: the file '${id}' has no sys_file row`
				)
			);
		const path = `assets/${file.sha256}/${file.name.replaceAll('/', '_')}`;
		assets.set(path, { path, sha256: file.sha256, bytes: file.size, content_type: file.mime });
		return Effect.succeed({ asset: path });
	};
	const rows = yield* Effect.forEach(stored, (row) =>
		Effect.gen(function* () {
			const out: Record<string, Json> = { id: row['id'] ?? null };
			for (const field of fields) {
				const value = storedField(field, row);
				if (value === undefined || field.name === 'id') continue;
				out[field.name] =
					value !== null && fileFields.includes(field) ? yield* asset(value) : value;
			}
			return out;
		})
	);
	const last = rows.length === CAPTURE_PAGE ? stored.at(-1)?.['id'] : undefined;
	const following = models[models.indexOf(model) + 1];
	return {
		model,
		rows,
		assets: [...assets.values()],
		next:
			typeof last === 'string'
				? { model, after: last }
				: following === undefined
					? null
					: { model: following, after: null }
	} satisfies PackCapture;
});
const Counts = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Int));
/** How many rows each captured model holds: what a reload of the capture must hold again. */
export const count_captured = (db: TenantDb, m: EngineManifest) =>
	db.value(Counts, {
		text: `SELECT jsonb_object_agg(c, n)::text FROM (${captured_models(m)
			.map(
				(c) =>
					`SELECT ${literal(c)}::text AS c, count(*)::int AS n FROM ${q(c)}${c === 'sys_user' ? ` WHERE kind <> 'anonymous'` : ''}`
			)
			.join(' UNION ALL ')}) t`,
		params: []
	});
