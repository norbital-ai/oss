import { Effect, Result } from 'effect';
import { actor_ref, visitorsWork } from '../access/actor.ts';
import { runPiece } from './rows.ts';
// The one queue: `sys_run` rows with a `due_at`. A causing write queues its free effects, write triggers, and arms
// time triggers (`fus_timer`), freezing held effects with their approval; the accepting decision releases them.
// Fixed-zone crons fire from the host's clock (`Runs.fire`); dynamic-zone crons (`zone: { model, field }`) live in `fus_timer`.
import type { CronEntry } from '@norbital-ai/host-api';
import { q, SYSTEM_COLUMN_SET } from '@norbital-ai/store';
import { LIMITS, type Authority, type QueuedRun, type TriggerBy } from '../contracts.ts';
import type { Json } from '../../decl/values.ts';
import type { Holder } from '../access/authority.ts';
import { layered, type EngineManifest } from '../manifest.ts';
import { catalog_of, rowSql, rowWhere, type RowWhere } from '../access/pred.ts';
import { EFFECT_VERBS } from '../../decl/model.ts';
import { GATED, type Chain } from '../write/sql.ts';
import { storedImageSql } from '../db/stored.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';

import { duration } from './time.ts';
import { cronFields, parse_cron } from './cron.ts';
import { isDisabledSql } from './disabled.ts';
import {
	armTimers,
	badTrigger,
	boot_timers,
	compileTimers,
	timerUpsertedCtes,
	untriggered
} from './timers.ts';

/** SQL appended to a trigger: its mark when `visitor` (SQL) holds, that someone not signed in caused the run. */
export const visitorMark = (visitor: string): string =>
	`CASE WHEN ${visitor} THEN '{"visitor":true}'::jsonb ELSE '{}'::jsonb END`;
/** SQL: a platform run's trigger. It has one only to carry `visitorMark`; `at` is SQL text. */
export const visitorTrigger = (at: string, visitor: string): string =>
	`CASE WHEN ${visitor} THEN jsonb_build_object('kind', 'system', 'cause', 'schedule', 'key', NULL, 'at', ${at}, 'visitor', true) END`;
/**
 * SQL: a batch window's write trigger over `changes` (a jsonb array of what was written): each change once, or none and
 * `overflow` past `LIMITS.triggerRecords` or where `over` (SQL) holds.
 */
const windowTrigger = (changes: string, over = 'false'): string =>
	`(SELECT CASE WHEN ${over} OR count(*) > ${LIMITS.triggerRecords}
		THEN '{"kind":"system","cause":"write","changes":[],"overflow":true}'::jsonb
		ELSE jsonb_build_object('kind','system','cause','write','changes',coalesce(jsonb_agg(w ORDER BY w), '[]'::jsonb)) END
		FROM (SELECT DISTINCT w FROM jsonb_array_elements(${changes}) w) merged)`;
/** Every run INSERT belongs to this builder; the registry also supplies the commit's exact wake time. */
const pieces = new WeakMap<Chain, string[]>();
export function enqueue(
	c: Chain,
	rows: readonly QueuedRun[] | { readonly select: string },
	options: {
		readonly when?: string | undefined;
		readonly conflict?:
			| 'replace'
			| 'keep'
			| 'earliest'
			| 'batch_write'
			| 'schedule_replace'
			| 'schedule_earliest'
			| undefined;
		readonly alternate?: Readonly<Record<string, QueuedRun>>;
		readonly versions?: Readonly<Record<string, string>>;
	} = {}
): string {
	const names = pieces.get(c) ?? [];
	pieces.set(c, names);
	const name = `run${names.length}`;
	names.push(name);
	const source =
		'select' in rows
			? rows.select
			: `SELECT * FROM jsonb_array_elements(${c.p(rows)}::jsonb) AS v(j)`;
	const json = 'select' in rows ? 'to_jsonb(v)' : 'v.j';
	const alt =
		options.alternate && Object.keys(options.alternate).length
			? `(${c.p(options.alternate)}::jsonb -> excluded.key)`
			: undefined;
	const version =
		options.versions && Object.keys(options.versions).length
			? `(${c.p(options.versions)}::jsonb ->> excluded.key)`
			: undefined;
	const winner =
		alt === undefined
			? 'excluded.due_at'
			: `coalesce((${alt}->>'due_at')::timestamptz, excluded.due_at)`;
	const conflict =
		options.conflict === 'schedule_replace' || options.conflict === 'schedule_earliest'
			? `ON CONFLICT (key) DO UPDATE SET (input, due_at, trigger, starter, actor, depth) = ${
					alt === undefined
						? '(excluded.input, excluded.due_at, excluded.trigger, excluded.starter, excluded.actor, excluded.depth)'
						: `(SELECT j->'input', (j->>'due_at')::timestamptz, j->'trigger', j->'starter', j->>'actor', (j->>'depth')::int
					FROM (SELECT coalesce(${alt},to_jsonb(excluded)) AS j) chosen)`
				}
			WHERE sys_run.automation = excluded.automation AND sys_run.state = 'queued' AND sys_run.attempts = 0
			${version === undefined ? '' : `AND fus_assert(${version} IS NULL OR sys_run.id || ':' || sys_run.xmin::text=${version}, 'fingerprint', NULL)`}
			${options.conflict === 'schedule_earliest' ? `AND ${winner} < sys_run.due_at` : ''}`
			: options.conflict === 'replace' || options.conflict === 'earliest'
				? `ON CONFLICT (key) DO UPDATE SET input = excluded.input, due_at = ${options.conflict === 'earliest' ? 'least(sys_run.due_at, excluded.due_at)' : 'excluded.due_at'}, trigger = coalesce(excluded.trigger, sys_run.trigger)
		WHERE sys_run.automation = excluded.automation AND sys_run.state = 'queued' AND sys_run.attempts = 0`
				: options.conflict === 'batch_write'
					? `ON CONFLICT (key) DO UPDATE SET due_at = least(sys_run.due_at, excluded.due_at),
		trigger = ${windowTrigger(`(sys_run.trigger->'changes') || (excluded.trigger->'changes')`, `sys_run.trigger ? 'overflow' OR excluded.trigger ? 'overflow'`)} || CASE
			WHEN coalesce(sys_run.trigger->'by', excluded.trigger->'by') IS NOT NULL
			THEN jsonb_build_object('by', coalesce(sys_run.trigger->'by', excluded.trigger->'by'))
			ELSE '{}'::jsonb
		END || ${visitorMark("sys_run.trigger ? 'visitor' AND excluded.trigger ? 'visitor'")}
		WHERE sys_run.automation = excluded.automation AND sys_run.state = 'queued' AND sys_run.attempts = 0`
					: options.conflict === 'keep'
						? 'ON CONFLICT DO NOTHING'
						: '';
	return runPiece(
		c,
		name,
		`INSERT INTO sys_run (id, automation, input, due_at, key, cause, depth, actor, starter, trigger, state, attempts, started_at, error, finished_at)
	SELECT coalesce(r.j->>'id', uuidv7()::text), r.j->>'automation', coalesce(r.j->'input', '{}'::jsonb),
		coalesce(r.j->>'due_at', 'now')::timestamptz, r.j->>'key', r.j->>'cause', coalesce((r.j->>'depth')::int, 0),
		r.j->>'actor', r.j->'starter', r.j->'trigger', coalesce(r.j->>'state', 'queued'), coalesce((r.j->>'attempts')::int, 0),
		(r.j->>'started_at')::timestamptz, r.j->'error', (r.j->>'finished_at')::timestamptz
	FROM (${source}) v CROSS JOIN LATERAL (SELECT ${json} AS j) r
	${options.when === undefined ? '' : `WHERE ${options.when}`} ${conflict}`,
		{ returning: "id, CASE WHEN state = 'queued' THEN due_at ELSE NULL END AS due_at" }
	);
}
/**
 * Retry only transient failures. Mail carries the outcomes already settled so the final counts cover the whole job.
 */
export const retryOnly = (
	db: Pick<TenantDbShape, 'write'>,
	run: string,
	ids: readonly string[],
	settled?: { readonly sent: number; readonly failed: number }
) =>
	db.write({
		text: `UPDATE sys_run SET input = $2::jsonb WHERE id = $1 AND state = 'running'`,
		params: [run, JSON.stringify({ ids, settled })]
	});
/** Drain keys belong only to waiting work: claiming the run releases its key for the next pass. */
export const DRAIN_KEY_PREFIX = 'fuselage.drain:';
/** Batched write-trigger keys collapse burst writes for one automation into a single queued run. */
const WRITE_KEY_PREFIX = 'fuselage.write:';
const writeKey = (automation: string): string => `${WRITE_KEY_PREFIX}${automation}`;
const drains = new WeakMap<Chain, Map<string, string[]>>();
/** One queued drain per operation, brought forward by earlier work. `due` and `when` are SQL expressions. */
export const enqueueDrain = (c: Chain, automation: string, due: string, when?: string): string => {
	const queued = drains.get(c) ?? new Map<string, string[]>();
	drains.set(c, queued);
	const prior = queued.get(automation) ?? [];
	// A statement's callers share its clock; only the first admitted request writes this drain key.
	const admitted = [
		`(${when ?? 'true'})`,
		...prior.map((name) => `NOT EXISTS (SELECT 1 FROM ${name})`)
	].join(' AND ');
	const name = enqueue(
		c,
		{
			select: `SELECT ${c.p(automation)}::text AS automation, '{}'::jsonb AS input,
		${due}::timestamptz AS due_at, ${c.p(`${DRAIN_KEY_PREFIX}${automation}`)}::text AS key,
		'schedule'::text AS cause, 0 AS depth WHERE ${admitted}`
		},
		{ conflict: 'earliest' }
	);
	queued.set(automation, [...prior, name]);
	return name;
};
export function next_due(c: Chain): string {
	const selects = [
		...(pieces.get(c) ?? []).map((name) => `SELECT due_at FROM ${name}`),
		...timerUpsertedCtes(c).map((name) => `SELECT due_at FROM ${name}`)
	];
	return selects.length === 0
		? 'NULL::timestamptz'
		: `(SELECT min(due_at) FROM (${selects.join(' UNION ALL ')}) queued_due)`;
}

type Triggers = {
	/** Fixed-zone crons on the host's clock; dynamic-zone crons (`zone: { model, field }`) live in `fus_timer`. */
	crons: readonly CronEntry[];
	/** How long each fixed-zone cron that declares `rest` may rest, in ms. */
	rests: ReadonlyMap<string, number>;
	/** Each automation listening to a model's committed writes (`on: [{ model, verbs?, changed?, where?, enters? }]`). */
	writes: readonly WriteTrigger[];
};
export type WriteTrigger = {
	readonly automation: string;
	readonly model: string;
	readonly verbs: readonly string[];
	readonly changed?: readonly string[] | undefined;
	readonly where?: RowWhere | undefined;
	readonly enters?: true | undefined;
	/** The model's reference fields: what a delete's change keeps of the row that is gone. */
	readonly refs: readonly string[];
	/** Its automation's batch window, in ms. */
	readonly batch?: number | undefined;
};

const ALL_VERBS = ['create', 'update', 'delete'] as const;
const booted = new WeakMap<EngineManifest, Triggers>();
/**
 * Compiles every trigger a manifest declares, once, at its boot (`boot_timers` included): fixed crons go to the host's
 * clock, time triggers and dynamic-zone crons to `fus_timer`. One that cannot run fails the boot.
 */
export const boot_triggers = Effect.fn('Runs.bootTriggers')(function* (manifest: EngineManifest) {
	const m = layered(manifest);
	if (booted.has(m)) return;
	yield* boot_timers(m);
	const cat = catalog_of(m);
	const crons: CronEntry[] = [],
		rests = new Map<string, number>(),
		writes: WriteTrigger[] = [];
	for (const [automation, spec] of Object.entries(m.automations)) {
		if (spec.mode === 'call') continue;
		const bad = (message: string) => badTrigger(automation, message);
		const ms = (name: string, value: string) =>
			Effect.fromResult(duration(value)).pipe(
				Effect.mapError((error) => bad(`${name}: ${error.message}`))
			);
		if (spec.on?.length) {
			for (const [field, kind] of Object.entries(spec.input ?? {}))
				if (!kind.optional && (kind.kind === 'rows' || kind.default === undefined))
					return yield* bad(
						`input.${field} needs a default or optional: true for automatic starts`
					);
		}
		const batch = spec.batch === undefined ? undefined : yield* ms('batch', spec.batch);
		for (const x of spec.on ?? []) {
			if ('cron' in x) {
				// Dynamic-zone crons (`zone: { model, field }`) are managed by `fus_timer`, not static host `CronEntry`s.
				if (x.zone !== undefined && typeof x.zone !== 'string') continue;
				const zone = x.zone ?? m.workspace.tz;
				const parsed = parse_cron(x.cron, zone);
				if (Result.isFailure(parsed))
					return yield* bad(`on.cron '${x.cron}' in '${zone}': ${parsed.failure.message}`);
				crons.push({ id: automation, cron: cronFields(x.cron), zone });
				if (x.rest !== undefined) rests.set(automation, yield* ms('on.rest', x.rest));
				continue;
			}
			if ('at' in x) continue;
			const info = cat.models.get(x.model);
			if (info === undefined) return yield* bad(`on.model: there is no model '${x.model}'`);
			const changed: string[] = [];
			for (const name of x.changed ?? []) {
				const column = info.fields.get(name)?.column ?? (info.one.has(name) ? name : undefined);
				if (column === undefined)
					return yield* bad(`on.changed: '${name}' is not a field of '${x.model}'`);
				changed.push(column);
			}
			if (x.enters === true && x.where === undefined) return yield* bad('on.enters needs on.where');
			const where =
				x.where === undefined
					? undefined
					: yield* rowWhere(m, x.model, x.where).pipe(
							Effect.mapError((error) => bad(`on.where: ${error.message}`))
						);
			writes.push({
				automation,
				model: x.model,
				verbs: x.verbs ?? ALL_VERBS,
				refs: [...info.one.keys()],
				...(x.changed === undefined ? {} : { changed }),
				...(where === undefined ? {} : { where }),
				...(x.enters === true ? { enters: true as const } : {}),
				...(batch === undefined ? {} : { batch })
			});
		}
	}
	booted.set(m, { crons, rests, writes });
});
/** A booted manifest's triggers (`boot_triggers`). */
export const triggers_of = (m: EngineManifest): Triggers =>
	booted.get(layered(m)) ?? untriggered(m, { crons: [], rests: new Map(), writes: [] });

/** A split act's rows parked by its earlier statements for its last (`queue_effects`), dropped at commit. */
export const PARTS = 'fus_act_parts';
export const PARTS_TABLE = `CREATE TEMP TABLE IF NOT EXISTS ${PARTS} (part int, c text, id text, revision int, op text, cause text,
	o jsonb, n jsonb, request uuid) ON COMMIT DROP`;
/**
 * Who committed a write: the holder its model effects run as (`sys_run.starter`), its actor ref, the depth the
 * effects run at (one below the run that wrote, 0 for a write outside any run), and whether it is a visitor's work.
 */
export type Writer = {
	readonly starter: Json;
	readonly actor: string;
	readonly depth: number;
	readonly visitor: boolean;
	readonly by?: TriggerBy;
	readonly timer?: import('./timers.ts').TimerGuard;
};
/**
 * The holder an authority is compiled from. A platform or sync actor stays the platform.
 */
export const holderOf = (a: Authority): Holder =>
	a.run?.holder ?? {
		actor: a.actor,
		policies: a.policies,
		admin: a.admin,
		teamTree: a.teamTree,
		...(a.actor.kind === 'system' && !('automation' in a.actor.by) ? { platform: true } : {})
	};
const writerBy = (a: Authority): TriggerBy | undefined => {
	if (a.run?.id !== undefined && a.run.automation !== undefined)
		return a.run.durable === false
			? { automation: a.run.automation, invocation: a.run.id }
			: { automation: a.run.automation, run: a.run.id };
	if (a.agent !== undefined) return { conversation: a.agent.conversation };
	if (a.actor.kind === 'system' && 'automation' in a.actor.by)
		return { automation: a.actor.by.automation, run: a.actor.run };
	return undefined;
};
export const writerOf = (a: Authority): Writer => {
	const holder = holderOf(a);
	const by = writerBy(a);
	return {
		starter: holder,
		actor: actor_ref(holder.actor),
		depth: a.run === undefined ? 0 : a.run.depth + 1,
		visitor: visitorsWork(a),
		...(a.run?.timer === undefined ? {} : { timer: a.run.timer }),
		...(by === undefined ? {} : { by })
	};
};
/** A model effect's run name, and back. */
export const effectRun = (model: string, verb: (typeof EFFECT_VERBS)[number]) =>
	`${model}.effect.${verb}`;
export function effectOf(
	m: EngineManifest,
	automation: string
): { readonly model: string; readonly verb: (typeof EFFECT_VERBS)[number] } | undefined {
	const at = automation.lastIndexOf('.effect.');
	if (at <= 0) return undefined;
	const model = automation.slice(0, at),
		verb = EFFECT_VERBS.find((v) => v === automation.slice(at + 8));
	return verb !== undefined && m.exposures[model]?.[verb]?.effect === true
		? { model, verb }
		: undefined;
}

/**
 * What of `model` a write stores: never a roll-up, computed or system column. Update effects and write triggers share
 * it, so a cascade or roll-up row that changes nothing stored runs neither.
 */
const storedColumns = (m: EngineManifest, model: string): readonly string[] => {
	const info = catalog_of(m).models.get(model);
	return info === undefined
		? []
		: [
				...[...info.fields.values()]
					.filter((f) => !f.derived && !f.computed && !SYSTEM_COLUMN_SET.has(f.name))
					.map((f) => f.column),
				...[...info.one.keys()].filter((k) => !info.fields.has(k))
			];
};
/** Whether row `x` (images `x.o`, `x.n`) changed one of `columns`, a JSON array of names in SQL. */
const changedAmong = (columns: string): string =>
	`EXISTS (SELECT 1 FROM jsonb_array_elements_text(${columns}) f WHERE (x.o -> f) IS DISTINCT FROM (x.n -> f))`;

const whereOverImage = (model: string, where: RowWhere, image: string, c: Chain): string =>
	`(CASE WHEN jsonb_typeof(${image}) = 'object' THEN EXISTS (SELECT 1 FROM jsonb_populate_record(NULL::${q(model)}, ${image}) AS __r WHERE ${rowSql(where, '__r', c)}) ELSE false END)`;

function writeTriggerPredicate(w: WriteTrigger, c: Chain): string {
	const parts: string[] = [
		`x.c = ${c.p(w.model)}`,
		`x.op = ANY(ARRAY[${w.verbs.map((v) => c.p(v)).join(',')}]::text[])`
	];
	if (w.changed !== undefined && w.changed.length > 0) {
		const diff = w.changed
			.map((col) => `(x.o -> ${c.p(col)}::text) IS DISTINCT FROM (x.n -> ${c.p(col)}::text)`)
			.join(' OR ');
		parts.push(`(x.op <> 'update' OR ${diff})`);
	}
	if (w.where !== undefined) {
		if (w.enters === true) {
			const matchNew = whereOverImage(w.model, w.where, 'x.n', c);
			const matchOld = whereOverImage(w.model, w.where, 'x.o', c);
			parts.push(`(x.op <> 'delete' AND (${matchNew}) AND (x.op = 'create' OR NOT (${matchOld})))`);
		} else {
			const subjectImg = `CASE WHEN x.op = 'delete' THEN x.o ELSE x.n END`;
			parts.push(`(${whereOverImage(w.model, w.where, subjectImg, c)})`);
		}
	}
	return `(${parts.join(' AND ')})`;
}

export const EFFECT_DEPTH_MESSAGE = `Effects chain at most ${LIMITS.writeDepth} deep: this write would run one past it.`;
/** A write whose effects or triggers would run past the chain depth is refused whole: nothing commits without them. */
const refuseDeep = (c: Chain, queued: string, when: string) =>
	c.assert(`NOT EXISTS (${queued})`, 'depth', EFFECT_DEPTH_MESSAGE, when);
/** Freeze the actual change and writer; held jobs have no runnable row until the approval accepts them. */
export function queue_effects(
	m: EngineManifest,
	c: Chain,
	now: string,
	writer: Writer,
	source: string,
	operation: string,
	requests: string | null,
	/** One statement of a split act (`commit.ts` `parts`): an earlier one parks its rows; the last queues the act's. */
	part?: { readonly index: number; readonly last: boolean },
	timerContext?: {
		readonly touchedModels?: ReadonlySet<string>;
		readonly writtenZones?: ReadonlyMap<string, ReadonlySet<string>>;
	}
): void {
	const catalog = catalog_of(m);
	const rows = 'effect_rows';
	// Expand each request once. Duplicate checkpoints inside one request are one
	// membership. Two requests claiming the same row still trip the assertion below.
	const own =
		requests === null
			? `SELECT x.*,NULL::uuid AS request FROM ${source} x`
			: `SELECT x.*,h.request FROM ${source} x LEFT JOIN (
			SELECT DISTINCT a.id AS request, r->>'collection' AS c, r->>'id' AS id
			FROM ${requests} a CROSS JOIN LATERAL jsonb_array_elements(a.records) r
		) h ON h.c = x.c AND h.id = x.id`;
	if (part !== undefined && !part.last) {
		c.cte(
			'effect_parked',
			`INSERT INTO ${PARTS} (part,c,id,revision,op,cause,o,n,request)
		SELECT ${part.index},c,id,revision,op,cause,o,n,request FROM (${own}) x WHERE ${GATED}`
		);
		return;
	}
	const effects = Object.entries(m.exposures).flatMap(([model, spec]) =>
		EFFECT_VERBS.filter((verb) => spec[verb]?.effect === true).map((verb) => ({ model, verb }))
	);
	// a split act's rows, each once: as the act's first statement found it, as its last left it
	if (part !== undefined) {
		const all = `SELECT ${part.index} AS part,c,id,revision,op,cause,o,n,request FROM (${own}) y
		UNION ALL SELECT part,c,id,revision,op,cause,o,n,request FROM ${PARTS}`;
		c.cte(
			rows,
			`SELECT f.c,f.id,l.revision,f.op,f.cause,f.o,l.n,f.request
		FROM (SELECT DISTINCT ON (c,id) * FROM (${all}) a ORDER BY c,id,part) f
		JOIN (SELECT DISTINCT ON (c,id) c,id,revision,n FROM (${all}) a ORDER BY c,id,part DESC) l USING (c,id)`
		);
	} else if (requests !== null || effects.length > 0) c.cte(rows, own);
	if (requests !== null)
		c.assert(
			`NOT EXISTS (SELECT c,id FROM ${rows} GROUP BY c,id HAVING count(*)>1)`,
			'under_approval',
			'A changed record belongs to more than one approval request.'
		);
	const viaRows = part !== undefined || requests !== null;
	const freeSource = viaRows ? `(SELECT * FROM ${rows} x WHERE x.request IS NULL)` : source;
	const { writes } = triggers_of(m);
	// built only when used: an unused parameter has no type PostgreSQL can determine
	if (writes.length > 0) {
		const listened = Object.fromEntries(writes.map((w) => [w.model, storedColumns(m, w.model)]));
		// said once: every listening automation reads it
		const heard = c.cte(
			'heard_rows',
			`SELECT * FROM ${viaRows ? rows : source} x WHERE ${viaRows ? 'x.request IS NULL AND ' : ''}(x.op <> 'update' OR ${changedAmong(`${c.p(listened)}::jsonb -> x.c`)})`
		);
		queue_writes(c, writes, `${c.shared('now', now)}::timestamptz`, heard, writer.depth, {
			when: GATED,
			by: writer.by,
			visitor: String(writer.visitor)
		});
	}
	// Arm/disarm time triggers and dynamic-zone crons in `fus_timer` for free (non-held) committed rows
	armTimers(m, c, now, freeSource, {
		when: GATED,
		...(timerContext?.touchedModels === undefined
			? {}
			: { touchedModels: timerContext.touchedModels }),
		...(timerContext?.writtenZones === undefined ? {} : { writtenZones: timerContext.writtenZones })
	});
	if (effects.length === 0) return;
	// one run per changed model and verb, in the order the models declare them
	const models = [...new Set(effects.map(({ model }) => model))],
		places = `${c.p(Object.fromEntries(effects.map(({ model, verb }, place) => [effectRun(model, verb), place])))}::jsonb`,
		run = `x.c || '.effect.' || x.op`;
	const jobsOf = `SELECT x.request,${run} AS a,x.c AS model,x.op AS verb,jsonb_agg(x.id ORDER BY x.id) AS ids,
		jsonb_build_object('ids', jsonb_agg(x.id ORDER BY x.id), 'changes',
			jsonb_agg(jsonb_build_object('before', i.before, 'set', CASE x.op WHEN 'delete' THEN '{}'::jsonb WHEN 'create' THEN i.after ELSE
				(SELECT coalesce(jsonb_object_agg(v.key, v.value), '{}'::jsonb) FROM jsonb_each(i.after) v WHERE (i.before -> v.key) IS DISTINCT FROM v.value)
			END, 'after', i.after) ORDER BY x.id)) AS input
		FROM ${rows} x CROSS JOIN LATERAL (
			SELECT ${storedImageSql(catalog, models, 'x.o')} AS before, ${storedImageSql(catalog, models, 'x.n')} AS after OFFSET 0
		) i
		WHERE ${places} ? (${run}) AND (x.op <> 'update' OR ${changedAmong(`${c.p(Object.fromEntries(models.map((model) => [model, storedColumns(m, model)])))}::jsonb -> x.c`)})
		GROUP BY x.request,x.c,x.op ORDER BY (${places} ->> (${run}))::int`;
	if (writer.depth > LIMITS.writeDepth) {
		refuseDeep(c, jobsOf, GATED);
		return;
	}
	const effectBy =
		writer.by === undefined ? '' : ` || jsonb_build_object('by', ${c.p(writer.by)}::jsonb)`;
	const jobs = c.cte(
		'effect_jobs',
		`SELECT t.request,t.a AS automation,t.input,${c.shared('now', now)}::timestamptz AS due_at,'effect'::text AS cause,
		${c.p(writer.depth)}::int AS depth,${c.p(writer.actor)}::text AS actor,${c.p(writer.starter)}::jsonb AS starter,
		jsonb_build_object('kind','system','cause','effect','model',t.model,'verb',t.verb,'records',t.ids)${effectBy} || ${visitorMark(String(writer.visitor))} AS trigger
		FROM (${jobsOf}) t`
	);
	c.cte(
		'ap_deferred_effects',
		`INSERT INTO fus_approval_effect(request,operation,automation,input,due_at,actor,starter,depth,state)
		SELECT request,${c.p(operation)}::text || ':' || pg_current_xact_id()::text,automation,input,due_at,actor,starter,depth,'queued'
		FROM ${jobs} WHERE request IS NOT NULL AND ${GATED}
		ON CONFLICT (request,operation,automation) DO NOTHING RETURNING request`
	);
	enqueue(c, {
		select: `SELECT automation,input,due_at,cause,depth,actor,starter,trigger
		FROM ${jobs} WHERE request IS NULL AND ${GATED}`
	});
}

/** SQL: row `x` as a write trigger's change; a delete carries the reference fields its old image held. */
const written = (c: Chain, writes: readonly WriteTrigger[]): string =>
	`jsonb_strip_nulls(jsonb_build_object('model', x.c, 'verb', x.op, 'id', x.id, 'refs', CASE WHEN x.op = 'delete' THEN (
		SELECT jsonb_object_agg(r, x.o -> r)
		FROM jsonb_array_elements_text(${c.p(Object.fromEntries(writes.map((w) => [w.model, w.refs])))}::jsonb -> x.c) r
		WHERE jsonb_typeof(x.o -> r) = 'string') END))`;
/**
 * One run per listening automation and verb for the rows `source` (`c`, `id`, `op`, `o`, `n`) committed, as the system
 * identity, its trigger listing what was written. Filters by `verbs`, `changed`, local `where`, and `enters`. Automations
 * with top-level `batch` collapse write bursts into one keyed run per automation over a fixed window, every model and
 * verb of it in the one list (`least(existing, new)` so it never starves).
 */
export function queue_writes(
	c: Chain,
	writes: readonly WriteTrigger[],
	now: string,
	source: string,
	depth: number,
	/** `when` and `visitor` (whether someone not signed in made the change) are SQL. */
	{
		when,
		by,
		visitor = 'false'
	}: {
		readonly when?: string;
		readonly by?: TriggerBy | undefined;
		readonly visitor?: string;
	} = {}
): void {
	if (writes.length === 0) return;
	const causedBy = `${by === undefined ? '' : ` || jsonb_build_object('by', ${c.p(by)}::jsonb)`} || ${visitorMark(visitor)}`;
	const plain = writes.filter((w) => w.batch === undefined);
	const batched = writes.filter((w) => w.batch !== undefined);
	const plainSelects = plain.map((w) => {
		const autoParam = c.p(w.automation);
		return `SELECT ${autoParam}::text AS automation,'{}'::jsonb AS input,${now} AS due_at,
	'write'::text AS cause,${c.p(depth)}::int AS depth,
	jsonb_build_object('kind','system','cause','write','changes',jsonb_agg(${written(c, [w])} ORDER BY x.id))${causedBy} AS trigger
	FROM ${source} x WHERE ${writeTriggerPredicate(w, c)} AND NOT ${isDisabledSql(`${autoParam}::text`)} GROUP BY x.c,x.op`;
	});
	const byAutomation = new Map<string, WriteTrigger[]>();
	for (const w of batched) {
		const list = byAutomation.get(w.automation) ?? [];
		list.push(w);
		byAutomation.set(w.automation, list);
	}
	const batchedSelects = [...byAutomation.entries()].map(([automation, rules]) => {
		const predicates = rules.map((w) => writeTriggerPredicate(w, c)).join(' OR ');
		const windowMs = rules[0]?.batch ?? 0;
		const dueExpr = windowMs > 0 ? `(${now} + interval '${windowMs} milliseconds')` : now;
		const autoParam = c.p(automation);
		return `SELECT ${autoParam}::text AS automation,'{}'::jsonb AS input,${dueExpr} AS due_at,
	${c.p(writeKey(automation))}::text AS key,'write'::text AS cause,${c.p(depth)}::int AS depth,
	${windowTrigger(`jsonb_agg(${written(c, rules)})`)}${causedBy} AS trigger
	FROM ${source} x WHERE (${predicates}) AND NOT ${isDisabledSql(`${autoParam}::text`)} HAVING count(*) > 0`;
	});
	if (depth > LIMITS.writeDepth) {
		// Only batched listeners project a key. The depth guard needs only their existence.
		const probes = [...plainSelects, ...batchedSelects].map(
			(sql) => `SELECT 1 FROM (${sql}) queued`
		);
		refuseDeep(c, probes.join(' UNION ALL '), when ?? 'true');
		return;
	}
	if (plainSelects.length > 0)
		enqueue(c, { select: plainSelects.join(' UNION ALL ') }, when === undefined ? {} : { when });
	if (batchedSelects.length > 0)
		enqueue(
			c,
			{ select: batchedSelects.join(' UNION ALL ') },
			{ ...(when === undefined ? {} : { when }), conflict: 'batch_write' }
		);
}

/**
 * The closing decision releases frozen jobs atomically, or discards them when the change is rejected. A standing
 * change supplies both pre-approval (`o` from checkpoint) and standing committed (`n` from live table) images so
 * write triggers (`changed`, `where`, `enters`) and time triggers (`fus_timer`) fire cleanly upon approval.
 */
export function settleApprovalEffects(
	m: EngineManifest,
	c: Chain,
	request: string,
	stands: boolean,
	now: string,
	depth: number,
	writtenZones?: ReadonlyMap<string, ReadonlySet<string>>
): void {
	const released = c.cte(
		'ap_released_effects',
		`DELETE FROM fus_approval_effect WHERE request=${c.p(request)}::uuid
		AND EXISTS (SELECT 1 FROM up) AND ${GATED} RETURNING *`
	);
	if (!stands) return;
	enqueue(c, {
		select: `SELECT automation,input,due_at,'effect'::text AS cause,
		depth,actor,starter,state,error,finished_at FROM ${released}`
	});
	const { writes } = triggers_of(m);
	const timers = compileTimers(m);
	const neededModels = new Set<string>([
		...writes.map((w) => w.model),
		...timers.time.map((t) => t.model),
		...timers.time.flatMap((t) => (t.zone.kind === 'path' ? t.zone.hops.map((h) => h.table) : [])),
		...timers.dynamicCrons.map((d) => d.model)
	]);
	if (neededModels.size === 0) return;
	// each held row's live image by its key, one lookup per model (`OFFSET 0` keeps it one): a join may hash the whole model
	const cat = catalog_of(m);
	const live = [...neededModels].map((model, index) => {
		const pg = cat.models.get(model)?.fields.get('id')?.pg;
		return {
			alias: `t${index}`,
			model,
			on: `t${index}.id${pg === undefined ? '::text' : ''} = CASE WHEN r.c = ${c.p(model)} THEN r.id${pg === undefined ? '' : `::${pg}`} END`
		};
	});
	// Both keys are required. Use an independent key set so carried writes
	// are never rescanned for every record released by the decision.
	const approvedSource = c.cte(
		'ap_settled_rows',
		`SELECT r.c, r.id, r.op, r.o,
			CASE WHEN r.op = 'delete' THEN NULL::jsonb ELSE coalesce(${live.map(({ alias }) => `CASE WHEN ${alias}.id IS NULL THEN NULL::jsonb ELSE to_jsonb(${alias}) END`).join(', ')}) END AS n
		FROM (SELECT e->>'collection' AS c, e->>'id' AS id, e->>'op' AS op,
			CASE WHEN jsonb_typeof(e->'o') = 'object' THEN e->'o' ELSE NULL::jsonb END AS o
			FROM fus_approvals a CROSS JOIN LATERAL jsonb_array_elements(a.records) e WHERE a.id IN (SELECT id FROM up)) r
		${live.map(({ alias, model, on }) => `LEFT JOIN LATERAL (SELECT * FROM ${q(model)} ${alias} WHERE ${on} OFFSET 0) ${alias} ON true`).join('\n\t\t')}
		WHERE (r.c, r.id) NOT IN (SELECT c, id FROM allp)`
	);
	if (writes.length > 0)
		queue_writes(c, writes, `${c.p(now)}::timestamptz`, approvedSource, depth, { when: GATED });
	armTimers(m, c, now, approvedSource, {
		when: GATED,
		...(writtenZones === undefined ? {} : { writtenZones })
	});
}
