// Time triggers and dynamic-zone crons over the private `fus_timer` table:
// - `armTimers`: runs inside each write statement; enforces local `where` at arm time so inactive/closed/deleted
//   rows hold zero timers (zero spurious wakes), resolves up to 2-hop zone paths with workspace fallback,
//   handles `every`, `grain`, Postgres `daterange`/`tstzrange` bounds, and tracks disarms for `deadlines.settle`.
// - `dispatchTimers`: one atomic statement at wake time; takes a bounded page of due timers, re-verifies `where`, queues
//   `sys_run` rows (splitting at `LIMITS.triggerRecords`), and re-arms `every` and dynamic-zone crons.
// - `reconcileTimers`: idempotent pass on migration/seed; drops removed trigger hashes and arms future instants
//   (no history catch-up) over matching rows.
import { Effect, Result, Schema } from 'effect';
import { canonical, literal, q, sha256_hex } from '@norbital-ai/store';
import type { Sql } from '@norbital-ai/host-api';
import { is_zone } from '../../decl/zones.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { SYSTEM } from '../../system/index.ts';
import { layered, type EngineManifest } from '../manifest.ts';
import { catalog_of, rowSql, rowWhere, type RowWhere } from '../access/pred.ts';
import { LIMITS } from '../contracts.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { CapturedResult, nativeCommit } from '../db/captured.ts';
import type { Live } from '../services.ts';
import { GATED, Chain } from '../write/sql.ts';
import { cronFields, parse_cron } from './cron.ts';
import { duration, iso } from './time.ts';
import { runPiece } from './rows.ts';

export type AtKind = 'date' | 'instant' | 'date_from' | 'date_to' | 'instant_start' | 'instant_end';

export type CompiledOffset = {
	readonly raw: string;
	readonly pgInterval: string;
};

export type CompiledPeriod = {
	readonly raw: string;
	readonly count: number;
	readonly unit: 'd' | 'w' | 'mo' | 'y';
	readonly pgInterval: string;
};

export type ZoneHop = {
	readonly fk: string;
	readonly fkCol: string;
	/** The FK column's native type, its target's key type: a text value compares as it, so the key's index serves. */
	readonly pg: string;
	readonly table: string;
};

export type CompiledZone =
	| { readonly kind: 'static'; readonly zone: string }
	| {
			readonly kind: 'path';
			readonly hops: readonly ZoneHop[];
			readonly field: string;
			readonly col: string;
	  };

export type CompiledTimeTrigger = {
	readonly automation: string;
	readonly hash: string;
	readonly model: string;
	/** The model's native key type: a timer's text `row_id` compares as it, so the key's index serves. */
	readonly key: string;
	readonly at: string;
	readonly column: string;
	readonly atKind: AtKind;
	readonly offsets: readonly CompiledOffset[];
	readonly every: CompiledPeriod | undefined;
	readonly time: string;
	readonly zone: CompiledZone;
	readonly grainSeconds: number;
	readonly where: RowWhere | undefined;
};

export type CompiledDynamicCron = {
	readonly automation: string;
	readonly hash: string;
	readonly cron: string;
	readonly model: string;
	readonly field: string;
	readonly column: string;
	readonly restMs: number | undefined;
};

export type CompiledTimers = {
	readonly time: readonly CompiledTimeTrigger[];
	readonly dynamicCrons: readonly CompiledDynamicCron[];
	readonly digest: string;
};

const DATE_OFFSET_RE = /^(-?\d+)(d|w|mo|y)$/;
const INSTANT_OFFSET_RE = /^(-?\d+)(s|min|h|d)$/;
const PERIOD_RE = /^([1-9]\d{0,2})(d|w|mo|y)$/;
const GRAIN_RE = /^([1-9]\d{0,2})(s|min|h)$/;

const PG_UNIT: Readonly<Record<string, string>> = {
	s: 'seconds',
	min: 'minutes',
	h: 'hours',
	d: 'days',
	w: 'weeks',
	mo: 'months',
	y: 'years'
};

export function parseOffset(raw: string, isDate: boolean): CompiledOffset | undefined {
	const match = (isDate ? DATE_OFFSET_RE : INSTANT_OFFSET_RE).exec(raw);
	if (match === null) return undefined;
	const amount = match[1];
	const unit = match[2];
	const pgUnit = unit === undefined ? undefined : PG_UNIT[unit];
	if (amount === undefined || pgUnit === undefined) return undefined;
	return { raw, pgInterval: `${amount} ${pgUnit}` };
}

export function parsePeriod(raw: string): CompiledPeriod | undefined {
	const match = PERIOD_RE.exec(raw);
	if (match === null) return undefined;
	const count = Number(match[1]);
	const unit = match[2];
	if (unit !== 'd' && unit !== 'w' && unit !== 'mo' && unit !== 'y') return undefined;
	const pgUnit = PG_UNIT[unit];
	if (pgUnit === undefined) return undefined;
	return { raw, count, unit, pgInterval: `${count} ${pgUnit}` };
}

export function parseGrainSeconds(raw: string): number | undefined {
	const match = GRAIN_RE.exec(raw);
	if (match === null) return undefined;
	const n = Number(match[1]);
	const unit = match[2];
	if (unit === 's') return n;
	if (unit === 'min') return n * 60;
	if (unit === 'h') return n * 3600;
	return undefined;
}

export function resolveAtField(
	m: EngineManifest,
	model: string,
	at: string
): { readonly column: string; readonly atKind: AtKind } | undefined {
	const info = catalog_of(m).models.get(model);
	if (info === undefined) return undefined;
	const dot = at.indexOf('.');
	if (dot < 0) {
		const field = info.fields.get(at);
		if (field === undefined) return undefined;
		if (field.pg === 'date') return { column: field.column, atKind: 'date' };
		if (field.pg === 'timestamptz') return { column: field.column, atKind: 'instant' };
		return undefined;
	}
	const base = at.slice(0, dot);
	const bound = at.slice(dot + 1);
	const field = info.fields.get(base);
	if (field === undefined) return undefined;
	if (field.pg === 'daterange') {
		if (bound === 'from') return { column: field.column, atKind: 'date_from' };
		if (bound === 'to') return { column: field.column, atKind: 'date_to' };
	}
	if (field.pg === 'tstzrange') {
		if (bound === 'start') return { column: field.column, atKind: 'instant_start' };
		if (bound === 'end') return { column: field.column, atKind: 'instant_end' };
	}
	return undefined;
}

export function resolveZoneSpec(
	m: EngineManifest,
	model: string,
	zone: string | undefined
): CompiledZone | undefined {
	if (zone === undefined) return { kind: 'static', zone: m.workspace.tz };
	if (is_zone(zone)) return { kind: 'static', zone };
	const cat = catalog_of(m);
	const segments = zone.split('.');
	if (segments.length < 1 || segments.length > 3) return undefined;
	const hops: ZoneHop[] = [];
	let cur = model;
	for (let i = 0; i < segments.length - 1; i++) {
		const fk = segments[i];
		if (fk === undefined) return undefined;
		const modelInfo = cat.models.get(cur);
		const rel = modelInfo?.one.get(fk);
		const target = rel?.targets.length === 1 ? rel.targets[0] : undefined;
		if (target === undefined) return undefined;
		const fkInfo = modelInfo?.fields.get(fk);
		hops.push({ fk, fkCol: fkInfo?.column ?? fk, pg: fkInfo?.pg ?? 'text', table: target });
		cur = target;
	}
	const leafField = segments[segments.length - 1];
	if (leafField === undefined) return undefined;
	const fieldSpec = (m.models[cur] ?? SYSTEM.models[cur])?.fields[leafField];
	const fieldInfo = cat.models.get(cur)?.fields.get(leafField);
	if (
		fieldInfo === undefined ||
		fieldSpec === undefined ||
		fieldSpec.kind !== 'text' ||
		fieldSpec.format !== 'zone'
	)
		return undefined;
	return { kind: 'path', hops, field: leafField, col: fieldInfo.column };
}

const isDateKind = (k: AtKind): boolean => k === 'date' || k === 'date_from' || k === 'date_to';

const DOW_MAP: Readonly<Record<string, number>> = {
	Sun: 0,
	Mon: 1,
	Tue: 2,
	Wed: 3,
	Thu: 4,
	Fri: 5,
	Sat: 6
};
const fmtCache = new Map<string, Intl.DateTimeFormat>();
function zoneFmt(zone: string): Intl.DateTimeFormat {
	let f = fmtCache.get(zone);
	if (f === undefined) {
		f = new Intl.DateTimeFormat('en-US', {
			timeZone: zone,
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			weekday: 'short',
			hourCycle: 'h23'
		});
		fmtCache.set(zone, f);
	}
	return f;
}
function parseCronPart(
	part: string,
	min: number,
	max: number,
	wrap7: boolean
): Set<number> | undefined {
	const out = new Set<number>();
	for (const seg of part.split(',')) {
		const [rangeStr, stepStr] = seg.split('/');
		const step = stepStr === undefined ? 1 : Number(stepStr);
		if (!Number.isInteger(step) || step < 1 || rangeStr === undefined) return undefined;
		let lo = min,
			hi = max;
		if (rangeStr !== '*') {
			const dash = rangeStr.indexOf('-');
			if (dash < 0) {
				lo = Number(rangeStr);
				hi = stepStr === undefined ? lo : max;
			} else {
				lo = Number(rangeStr.slice(0, dash));
				hi = Number(rangeStr.slice(dash + 1));
			}
		}
		if (
			!Number.isInteger(lo) ||
			!Number.isInteger(hi) ||
			lo < min ||
			hi > (wrap7 ? 7 : max) ||
			lo > hi
		)
			return undefined;
		for (let v = lo; v <= hi; v += step) out.add(wrap7 && v === 7 ? 0 : v);
	}
	return out.size > 0 ? out : undefined;
}
/** Each cron's last slot worked out, by its fields and zone, and the time it was worked out from. */
const slots = new Map<string, { readonly from: number; readonly slot: string }>();
/** Next matching minute strictly after `afterMs` for a 5-field cron in IANA `zone` (zero Effect Cron bundle cost). */
export function nextCronSlot(fields: string, zone: string, afterMs: number): string | null {
	const key = `${fields} ${zone}`,
		known = slots.get(key);
	// it is the next one of every moment between the two: a yearly cron's is far, and every start asks for it
	if (known !== undefined && known.from <= afterMs && afterMs < Date.parse(known.slot))
		return known.slot;
	const slot = searchCronSlot(fields, zone, afterMs);
	if (slot !== null) slots.set(key, { from: afterMs, slot });
	return slot;
}
function searchCronSlot(fields: string, zone: string, afterMs: number): string | null {
	const parts = fields.trim().split(/\s+/);
	if (parts.length !== 5 || !is_zone(zone)) return null;
	const [pMin, pHr, pDom, pMon, pDow] = parts;
	if (
		pMin === undefined ||
		pHr === undefined ||
		pDom === undefined ||
		pMon === undefined ||
		pDow === undefined
	)
		return null;
	const mins = parseCronPart(pMin, 0, 59, false);
	const hrs = parseCronPart(pHr, 0, 23, false);
	const doms = parseCronPart(pDom, 1, 31, false);
	const mons = parseCronPart(pMon, 1, 12, false);
	const dows = parseCronPart(pDow, 0, 6, true);
	if (!mins || !hrs || !doms || !mons || !dows) return null;
	const domWild = pDom === '*';
	const dowWild = pDow === '*';
	const fmt = zoneFmt(zone);
	let t = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
	const limit = t + 4 * 366 * 86_400_000;
	while (t <= limit) {
		let mo = 0,
			d = 0,
			h = 0,
			mi = 0,
			dow = 0;
		for (const p of fmt.formatToParts(t)) {
			if (p.type === 'month') mo = Number(p.value);
			else if (p.type === 'day') d = Number(p.value);
			else if (p.type === 'hour') h = Number(p.value) % 24;
			else if (p.type === 'minute') mi = Number(p.value);
			else if (p.type === 'weekday') dow = DOW_MAP[p.value] ?? 0;
		}
		if (!mons.has(mo)) {
			t += d < 27 ? (27 - d) * 86_400_000 : h < 21 ? (21 - h) * 3_600_000 : 60_000;
			continue;
		}
		const dayOk =
			domWild && dowWild
				? true
				: domWild
					? dows.has(dow)
					: dowWild
						? doms.has(d)
						: doms.has(d) || dows.has(dow);
		if (!dayOk) {
			t += h < 21 ? (21 - h) * 3_600_000 : 60_000;
			continue;
		}
		if (!hrs.has(h)) {
			t += mi < 25 ? (25 - mi) * 60_000 : 60_000;
			continue;
		}
		if (!mins.has(mi)) {
			t += 60_000;
			continue;
		}
		return iso(t);
	}
	return null;
}

const booted = new WeakMap<EngineManifest, CompiledTimers>();

/** Why a declared trigger cannot run: the manifest is refused at boot, never run without it. */
export const badTrigger = (automation: string, message: string) =>
	FuselageError.make('invalid', 'decode', `automation '${automation}': ${message}`);

/**
 * Compiles a manifest's time triggers and dynamic-zone crons, once, at its boot. One that cannot run fails it: a `where`
 * left out would fire on every row, and a trigger left out would never fire.
 */
export const boot_timers = Effect.fn('Runs.bootTimers')(function* (manifest: EngineManifest) {
	const m = layered(manifest);
	const known = booted.get(m);
	if (known !== undefined) return known;
	const cat = catalog_of(m);
	const time: CompiledTimeTrigger[] = [];
	const dynamicCrons: CompiledDynamicCron[] = [];

	for (const [automation, spec] of Object.entries(m.automations)) {
		if (spec.mode === 'call') continue;
		const bad = (message: string) => badTrigger(automation, message);
		for (const trigger of spec.on ?? []) {
			if ('cron' in trigger) {
				const { zone } = trigger;
				if (zone === undefined || typeof zone === 'string') continue;
				const fieldInfo = cat.models.get(zone.model)?.fields.get(zone.field);
				if (fieldInfo === undefined)
					return yield* bad(`on.zone names '${zone.model}.${zone.field}', which is no field`);
				const parsed = parse_cron(trigger.cron);
				if (Result.isFailure(parsed))
					return yield* bad(`on.cron '${trigger.cron}': ${parsed.failure.message}`);
				const rest = trigger.rest === undefined ? undefined : duration(trigger.rest);
				if (rest !== undefined && Result.isFailure(rest))
					return yield* bad(`on.rest: ${rest.failure.message}`);
				const expanded = cronFields(trigger.cron);
				const hash = sha256_hex(
					canonical({
						kind: 'cron',
						automation,
						cron: expanded,
						model: zone.model,
						field: zone.field,
						rest: trigger.rest ?? null
					})
				).slice(0, 16);
				dynamicCrons.push({
					automation,
					hash,
					cron: expanded,
					model: zone.model,
					field: zone.field,
					column: fieldInfo.column,
					restMs: rest?.success
				});
				continue;
			}
			if (!('at' in trigger)) continue;
			const resolved = resolveAtField(m, trigger.model, trigger.at);
			if (resolved === undefined)
				return yield* bad(
					`on.at '${trigger.model}.${trigger.at}' is no date, instant or bound of a period`
				);
			const dateMode = isDateKind(resolved.atKind);
			const offsets: CompiledOffset[] = [];
			for (const raw of trigger.offset === undefined
				? ['0']
				: typeof trigger.offset === 'string'
					? [trigger.offset]
					: trigger.offset) {
				const parsed =
					raw === '0'
						? { raw, pgInterval: dateMode ? '0 days' : '0 seconds' }
						: parseOffset(raw, dateMode);
				if (parsed === undefined)
					return yield* bad(`on.offset '${raw}' is not one of a ${dateMode ? 'date' : 'instant'}`);
				offsets.push(parsed);
			}
			const every = trigger.every === undefined ? undefined : parsePeriod(trigger.every);
			if (trigger.every !== undefined && every === undefined)
				return yield* bad(`on.every '${trigger.every}' is not a period`);
			const grainSeconds = trigger.grain === undefined ? 0 : parseGrainSeconds(trigger.grain);
			if (grainSeconds === undefined)
				return yield* bad(`on.grain '${trigger.grain}' is not a grain`);
			const zone: CompiledZone | undefined = dateMode
				? resolveZoneSpec(m, trigger.model, trigger.zone)
				: { kind: 'static', zone: 'UTC' };
			if (zone === undefined)
				return yield* bad(
					`on.zone '${trigger.zone}' is neither a time zone nor a path to a field that holds one`
				);
			const where =
				trigger.where === undefined
					? undefined
					: yield* rowWhere(m, trigger.model, trigger.where).pipe(
							Effect.mapError((error) => bad(`on.where: ${error.message}`))
						);
			const hash = sha256_hex(
				canonical({
					kind: 'time',
					automation,
					model: trigger.model,
					at: trigger.at,
					offsets: offsets.map((o) => o.raw),
					every: every?.raw ?? null,
					time: dateMode ? (trigger.time ?? '00:00') : null,
					zone: dateMode ? (trigger.zone ?? m.workspace.tz) : null,
					grain: grainSeconds,
					where: trigger.where ?? null
				})
			).slice(0, 16);
			time.push({
				automation,
				hash,
				model: trigger.model,
				key: cat.models.get(trigger.model)?.fields.get('id')?.pg ?? 'text',
				at: trigger.at,
				column: resolved.column,
				atKind: resolved.atKind,
				offsets,
				every,
				time: dateMode ? (trigger.time ?? '00:00') : '00:00',
				zone,
				grainSeconds,
				where
			});
		}
	}

	const digest = sha256_hex(
		canonical({
			time: time.map((t) => t.hash).sort(),
			dynamicCrons: dynamicCrons.map((d) => d.hash).sort()
		})
	);
	const compiled: CompiledTimers = { time, dynamicCrons, digest };
	booted.set(m, compiled);
	return compiled;
});

/** What a manifest that declares no trigger holds of them without a boot; one that declares any must have booted. */
export const untriggered = <A>(m: EngineManifest, none: A): A => {
	if (Object.values(m.automations).some((spec) => spec.mode !== 'call' && spec.on !== undefined))
		throw new Error(
			'This manifest declares triggers and has not booted: `boot_triggers` compiles them.'
		);
	return none;
};
/** A booted manifest's time triggers and dynamic-zone crons (`boot_timers`). */
export const compileTimers = (m: EngineManifest): CompiledTimers =>
	booted.get(layered(m)) ?? untriggered(m, { time: [], dynamicCrons: [], digest: '' });

// ── SQL expression helpers ──

function atExpr(tr: CompiledTimeTrigger, alias: string): string {
	const col = `${alias}.${q(tr.column)}`;
	switch (tr.atKind) {
		case 'date':
		case 'instant':
			return col;
		case 'date_from':
			return `(CASE WHEN ${col} IS NOT NULL AND NOT lower_inf(${col}) THEN lower(${col}) END)`;
		case 'date_to':
			return `(CASE WHEN ${col} IS NOT NULL AND NOT upper_inf(${col}) THEN upper(${col}) - 1 END)`;
		case 'instant_start':
			return `(CASE WHEN ${col} IS NOT NULL AND NOT lower_inf(${col}) THEN lower(${col}) END)`;
		case 'instant_end':
			return `(CASE WHEN ${col} IS NOT NULL AND NOT upper_inf(${col}) THEN upper(${col}) END)`;
	}
}

const whereSql = (tr: CompiledTimeTrigger, alias: string, c: Chain): string =>
	tr.where === undefined ? 'true' : rowSql(tr.where, alias, c);

function zoneLookupExpr(
	tr: CompiledTimeTrigger,
	alias: string,
	c: Chain,
	liveSource?: string
): string {
	if (!isDateKind(tr.atKind)) return 'NULL::text';
	if (tr.zone.kind === 'static') return `${c.p(tr.zone.zone)}::text`;
	const { hops, col } = tr.zone;
	const [h0, h1] = hops;
	if (h0 === undefined) return `${alias}.${q(col)}`;
	if (h1 === undefined) {
		const tbl = `(SELECT z0.${q(col)} FROM ${q(h0.table)} z0 WHERE z0.id = ${alias}.${q(h0.fkCol)})`;
		if (liveSource === undefined) return tbl;
		const colP = c.p(col);
		return `coalesce((SELECT x0.n->>${colP}::text FROM ${liveSource} x0 WHERE x0.c=${c.p(h0.table)} AND x0.op<>'delete' AND x0.id=${alias}.${q(h0.fkCol)}::text LIMIT 1),${tbl})`;
	}
	if (liveSource === undefined)
		return `(SELECT z1.${q(col)} FROM ${q(h0.table)} z0 JOIN ${q(h1.table)} z1 ON z1.id = z0.${q(h1.fkCol)} WHERE z0.id = ${alias}.${q(h0.fkCol)})`;
	const fk1P = c.p(h1.fkCol);
	const colP = c.p(col);
	const h1Id = `coalesce((SELECT x0.n->>${fk1P}::text FROM ${liveSource} x0 WHERE x0.c=${c.p(h0.table)} AND x0.op<>'delete' AND x0.id=${alias}.${q(h0.fkCol)}::text LIMIT 1),(SELECT z0.${q(h1.fkCol)}::text FROM ${q(h0.table)} z0 WHERE z0.id=${alias}.${q(h0.fkCol)}))`;
	return `coalesce((SELECT x1.n->>${colP}::text FROM ${liveSource} x1 WHERE x1.c=${c.p(h1.table)} AND x1.op<>'delete' AND x1.id=${h1Id} LIMIT 1),(SELECT z1.${q(col)} FROM ${q(h1.table)} z1 WHERE z1.id=(${h1Id})::${h1.pg}))`;
}

function instantExpr(
	tr: CompiledTimeTrigger,
	baseExpr: string,
	stepExpr: string,
	zoneExpr: string,
	wsTz: () => string
): string {
	const raw = isDateKind(tr.atKind)
		? `(((${baseExpr} + ${stepExpr}) + ${literal(tr.time)}::time) AT TIME ZONE coalesce(${zoneExpr}, ${wsTz()}::text))`
		: `(${baseExpr} + ${stepExpr})`;
	return tr.grainSeconds > 0
		? `to_timestamp(ceil(extract(epoch FROM (${raw})) / ${tr.grainSeconds}) * ${tr.grainSeconds})`
		: raw;
}

/** Safe O(1) starting occurrence index k_start for `every` so even 100-year-old anchors resolve in ~10 steps. */
function everyStartK(every: CompiledPeriod, anchorExpr: string, nowExpr: string): string {
	switch (every.unit) {
		case 'd':
			return `greatest(0, ((${nowExpr}::date - (${anchorExpr})::date) / ${every.count}) - 2)`;
		case 'w':
			return `greatest(0, ((${nowExpr}::date - (${anchorExpr})::date) / ${every.count * 7}) - 2)`;
		case 'mo':
			return `greatest(0, (((extract(year FROM ${nowExpr})::int - extract(year FROM (${anchorExpr}))::int) * 12 + (extract(month FROM ${nowExpr})::int - extract(month FROM (${anchorExpr}))::int)) / ${every.count}) - 2)`;
		case 'y':
			return `greatest(0, ((extract(year FROM ${nowExpr})::int - extract(year FROM (${anchorExpr}))::int) / ${every.count}) - 2)`;
	}
}

// ── Per-chain timer tracking (for `next_due` & `disarmed` settle) ──

type TimerChainState = {
	readonly upserted: string[];
	readonly dropped: string[];
	seq: number;
};
const chainTimers = new WeakMap<Chain, TimerChainState>();
function timerState(c: Chain): TimerChainState {
	let s = chainTimers.get(c);
	if (s === undefined) {
		s = { upserted: [], dropped: [], seq: 0 };
		chainTimers.set(c, s);
	}
	return s;
}

/** CTE names inserted/updated into `fus_timer` by this chain (each returns `kind, automation, trigger, row_id, rung, due_at`). */
export const timerUpsertedCtes = (c: Chain): readonly string[] =>
	chainTimers.get(c)?.upserted ?? [];
/** CTE names deleted from `fus_timer` by this chain (each returns `kind, automation, trigger, row_id, rung, due_at`). */
export const timerDroppedCtes = (c: Chain): readonly string[] => chainTimers.get(c)?.dropped ?? [];

/**
 * Post-statement earliest due instant across `sys_run` and `fus_timer`, accounting for PostgreSQL CTE snapshot
 * isolation by excluding rows deleted or updated in this statement and taking `least` with newly upserted rows.
 * Evaluates to `NULL` when no timers were disarmed (so the caller only invokes `deadlines.settle` on disarm).
 */
const TIMER_COLS = 'kind,automation,trigger,row_id,rung';
const TIMER_ALL = `${TIMER_COLS},step,instant,due_at`;
const T_COLS = 't.kind,t.automation,t.trigger,t.row_id,t.rung';
const T_ALL = `${T_COLS},t.step,t.instant,t.due_at`;
const rungsSource = (rungsParam: string) =>
	`SELECT r.step::interval AS step,r.rung::int AS rung FROM jsonb_array_elements_text(${rungsParam}::jsonb) WITH ORDINALITY AS r(step,rung)`;
const everyLateral = (
	tr: CompiledTimeTrigger,
	every: CompiledPeriod,
	anchor: string,
	zoneExpr: string,
	nowExpr: string,
	wsTz: () => string
) => {
	const kStart = everyStartK(every, anchor, nowExpr);
	const occInstant = instantExpr(
		tr,
		`(${anchor}+(k*${literal(every.pgInterval)}::interval))`,
		`'0 days'::interval`,
		zoneExpr,
		wsTz
	);
	return `CROSS JOIN LATERAL (SELECT k,${occInstant} AS instant FROM generate_series(${kStart},${kStart}+16) AS k WHERE (${occInstant})>=${nowExpr} ORDER BY k LIMIT 1) occ`;
};

export function settledTimerDueSql(c: Chain, runNextDueExpr: string): string {
	const dropped = timerDroppedCtes(c);
	if (dropped.length === 0) return 'NULL::timestamptz';
	const upserted = timerUpsertedCtes(c);
	const disarmed = dropped.map((n) => `EXISTS (SELECT 1 FROM ${n})`).join(' OR ');
	const upUnion = upserted.map((n) => `SELECT ${TIMER_COLS},due_at FROM ${n}`).join(' UNION ALL ');
	// the earliest timer this statement left alone: the due index walked from its start, past at most the timers it touched
	const touched = [...dropped, ...upserted]
		.map((n) => `SELECT (${TIMER_COLS}) FROM ${n}`)
		.join(' UNION ALL ');
	const untouchedTimers = `(SELECT t.due_at FROM fus_timer t WHERE (${T_COLS}) <> ALL (ARRAY(${touched})) ORDER BY t.due_at LIMIT 1)`;
	const upMin =
		upserted.length === 0 ? 'NULL::timestamptz' : `(SELECT min(due_at) FROM (${upUnion}) u)`;
	return `CASE WHEN (${disarmed}) THEN least((SELECT min(due_at) FROM sys_run WHERE state='queued'),${untouchedTimers},${upMin},${runNextDueExpr}) ELSE NULL::timestamptz END`;
}

/** Boolean SQL expression: true when this chain deleted at least one row from `fus_timer`. */
export function timerDisarmedSql(c: Chain): string {
	const dropped = timerDroppedCtes(c);
	return dropped.length === 0
		? 'false'
		: `(${dropped.map((n) => `EXISTS (SELECT 1 FROM ${n})`).join(' OR ')})`;
}

// ── Shared SQL builder for arming one set of changed rows ──

function emitArmPieces(
	c: Chain,
	tr: CompiledTimeTrigger,
	prefix: string,
	changedCte: string,
	nowExpr: string,
	wsTz: () => string,
	when: string
): void {
	const state = timerState(c);
	const autoParam = c.p(tr.automation);
	const hashParam = c.p(tr.hash);
	const rungsParam = c.p(tr.offsets.map((o) => o.pgInterval));
	const rungsCte = c.cte(`${prefix}_rungs`, rungsSource(rungsParam));

	let armedCte: string;
	if (tr.every !== undefined) {
		armedCte = c.cte(
			`${prefix}_armed`,
			`SELECT c.id,g.rung,occ.k AS step,occ.instant,occ.instant AS due_at FROM ${changedCte} c CROSS JOIN ${rungsCte} g ${everyLateral(tr, tr.every, '(c.n_due+g.step)', 'c.n_zone', nowExpr, wsTz)} WHERE c.op<>'delete' AND c.n_match AND c.n_due IS NOT NULL`
		);
	} else {
		const newInstant = instantExpr(tr, 'c.n_due', 'g.step', 'c.n_zone', wsTz);
		const oldInstant = instantExpr(tr, 'c.o_due', 'g.step', 'c.o_zone', wsTz);
		const askedNew = c.cte(
			`${prefix}_new`,
			`SELECT c.id,g.rung,${newInstant} AS instant FROM ${changedCte} c CROSS JOIN ${rungsCte} g WHERE c.op<>'delete' AND c.n_match AND c.n_due IS NOT NULL`
		);
		const askedOld = c.cte(
			`${prefix}_old`,
			`SELECT c.id,${oldInstant} AS instant FROM ${changedCte} c CROSS JOIN ${rungsCte} g WHERE c.op<>'create' AND c.o_match AND c.o_due IS NOT NULL`
		);
		armedCte = c.cte(
			`${prefix}_armed`,
			`SELECT n.id,n.rung,NULL::int AS step,n.instant,n.instant AS due_at FROM ${askedNew} n WHERE n.instant>=${nowExpr} UNION ALL SELECT p.id,p.rung,NULL::int AS step,p.instant,${nowExpr} AS due_at FROM (SELECT DISTINCT ON (n.id) n.id,n.rung,n.instant FROM ${askedNew} n WHERE n.instant<${nowExpr} AND NOT EXISTS (SELECT 1 FROM ${askedOld} o WHERE o.id=n.id AND o.instant=n.instant) ORDER BY n.id,n.instant DESC,n.rung DESC) p`
		);
	}

	// Keep the generation after dispatch. A move, a close/reopen or a zone change invalidates queued
	// work even if the same wall time comes back. Unrelated writes never enter changedCte.
	// each changed row's epoch and timers by their key (a join may hash the whole table), none read when no row changed
	const gone = `SELECT c.id FROM ${changedCte} c WHERE c.op='delete' OR c.n_match IS NOT TRUE OR c.n_due IS NULL`;
	c.cte(
		`${prefix}_expire`,
		`DELETE FROM fus_timer_epoch e WHERE e.trigger=${hashParam}::text AND e.row_id=ANY(ARRAY(${gone})) AND EXISTS (${gone}) AND ${when}`
	);
	c.cte(
		`${prefix}_epoch`,
		`INSERT INTO fus_timer_epoch (trigger,row_id,epoch)
		SELECT ${hashParam}::text,c.id,pg_current_xact_id()::text::bigint FROM ${changedCte} c
		WHERE c.op<>'delete' AND c.n_match AND c.n_due IS NOT NULL AND ${when}
		ON CONFLICT (trigger,row_id) DO UPDATE SET epoch=excluded.epoch`
	);

	const dropped = c.cte(
		`${prefix}_drop`,
		`DELETE FROM fus_timer t WHERE t.kind='time' AND t.automation=${autoParam}::text AND t.trigger=${hashParam}::text AND t.row_id=ANY(ARRAY(SELECT c.id FROM ${changedCte} c)) AND EXISTS (SELECT 1 FROM ${changedCte}) AND NOT EXISTS (SELECT 1 FROM ${armedCte} a WHERE a.id=t.row_id AND a.rung=t.rung) AND ${when} RETURNING ${T_COLS},t.due_at`
	);
	const upserted = c.cte(
		`${prefix}_up`,
		`INSERT INTO fus_timer (${TIMER_ALL}) SELECT 'time',${autoParam}::text,${hashParam}::text,a.id,a.rung,a.step,a.instant,a.due_at FROM ${armedCte} a WHERE ${when} ON CONFLICT (${TIMER_COLS}) DO UPDATE SET step=excluded.step,instant=excluded.instant,due_at=excluded.due_at RETURNING ${TIMER_COLS},due_at`
	);
	state.dropped.push(dropped);
	state.upserted.push(upserted);
}

/**
 * Attaches `fus_timer` arming/disarming CTEs to an in-flight write statement (`Chain`) for all time triggers and
 * dynamic-zone crons affected by `touchedModels` (or all triggers if `touchedModels` is omitted).
 */
export function armTimers(
	m: EngineManifest,
	c: Chain,
	nowIso: string,
	source: string,
	options: {
		readonly when?: string;
		readonly touchedModels?: ReadonlySet<string>;
		readonly writtenZones?: ReadonlyMap<string, ReadonlySet<string>>;
	} = {}
): void {
	const compiled = compileTimers(m);
	if (compiled.time.length === 0 && compiled.dynamicCrons.length === 0) return;
	const when = options.when ?? GATED;
	const nowExpr = `${c.shared('now', nowIso)}::timestamptz`;
	const wsTz = () => c.shared('ws_tz', m.workspace.tz);
	const touched = options.touchedModels;
	const state = timerState(c);

	for (const tr of compiled.time) {
		// 1. Direct write to `tr.model`
		if (touched === undefined || touched.has(tr.model)) {
			const prefix = `tm_${state.seq++}`;
			const oDue = atExpr(tr, 'o_rec');
			const nDue = atExpr(tr, 'n_rec');
			const oMatch = `(x.op <> 'create' AND (${whereSql(tr, 'o_rec', c)}))`;
			const nMatch = `(x.op <> 'delete' AND (${whereSql(tr, 'n_rec', c)}))`;
			const oZone = zoneLookupExpr(tr, 'o_rec', c);
			const nZone = zoneLookupExpr(tr, 'n_rec', c, source);
			const rawCte = c.cte(
				`${prefix}_raw`,
				`SELECT x.id,x.op,CASE WHEN x.op<>'create' THEN ${oDue} END AS o_due,CASE WHEN x.op<>'delete' THEN ${nDue} END AS n_due,${oMatch} AS o_match,${nMatch} AS n_match,CASE WHEN x.op<>'create' THEN ${oZone} END AS o_zone,CASE WHEN x.op<>'delete' THEN ${nZone} END AS n_zone FROM ${source} x LEFT JOIN LATERAL jsonb_populate_record(NULL::${q(tr.model)},CASE WHEN jsonb_typeof(x.o)='object' THEN x.o ELSE NULL::jsonb END) AS o_rec ON x.op<>'create' LEFT JOIN LATERAL jsonb_populate_record(NULL::${q(tr.model)},CASE WHEN jsonb_typeof(x.n)='object' THEN x.n ELSE NULL::jsonb END) AS n_rec ON x.op<>'delete' WHERE x.c=${c.p(tr.model)}`
			);
			const changedCte = c.cte(
				`${prefix}_chg`,
				`SELECT * FROM ${rawCte} WHERE op<>'update' OR o_due IS DISTINCT FROM n_due OR coalesce(o_zone,${wsTz()}::text) IS DISTINCT FROM coalesce(n_zone,${wsTz()}::text) OR o_match IS DISTINCT FROM n_match`
			);
			emitArmPieces(c, tr, prefix, changedCte, nowExpr, wsTz, when);
		}

		// 2. Inverse zone-path updates (leaf zone field changed, or intermediate ref reparented)
		if (tr.zone.kind === 'path') {
			const { hops, col } = tr.zone;
			const [h0, h1] = hops;
			const leafHop = h1 ?? h0;
			if (h0 !== undefined && leafHop !== undefined) {
				if (touched === undefined || touched.has(leafHop.table)) {
					const prefix = `tmz_${state.seq++}`;
					// each changed parent's rows by its key (`OFFSET 0` keeps each a lookup): a join may hash the whole model
					const joinChain =
						h1 === undefined
							? `FROM ${source} x CROSS JOIN LATERAL (SELECT * FROM ${q(tr.model)} r WHERE r.${q(h0.fkCol)}=x.id::${h0.pg} OFFSET 0) r`
							: `FROM ${source} x CROSS JOIN LATERAL (SELECT m0.id FROM ${q(h0.table)} m0 WHERE m0.${q(h1.fkCol)}=x.id::${h1.pg} OFFSET 0) m0
								CROSS JOIN LATERAL (SELECT * FROM ${q(tr.model)} r WHERE r.${q(h0.fkCol)}=m0.id OFFSET 0) r`;
					const rDue = atExpr(tr, 'r');
					const rMatch = whereSql(tr, 'r', c);
					const colP = c.p(col);
					const changedCte = c.cte(
						`${prefix}_chg`,
						`SELECT r.id::text AS id,'update'::text AS op,${rDue} AS o_due,${rDue} AS n_due,(${rMatch}) AS o_match,(${rMatch}) AS n_match,(x.o->>${colP}::text) AS o_zone,(x.n->>${colP}::text) AS n_zone ${joinChain} WHERE x.c=${c.p(leafHop.table)} AND x.op='update' AND coalesce(x.o->>${colP}::text,${wsTz()}::text) IS DISTINCT FROM coalesce(x.n->>${colP}::text,${wsTz()}::text) AND (${rMatch}) AND ${rDue} IS NOT NULL`
					);
					emitArmPieces(c, tr, prefix, changedCte, nowExpr, wsTz, when);
				}

				if (h1 !== undefined && (touched === undefined || touched.has(h0.table))) {
					const prefix = `tmr_${state.seq++}`;
					const rDue = atExpr(tr, 'r');
					const rMatch = whereSql(tr, 'r', c);
					const fkP = c.p(h1.fkCol);
					const changedCte = c.cte(
						`${prefix}_chg`,
						`SELECT r.id::text AS id,'update'::text AS op,${rDue} AS o_due,${rDue} AS n_due,(${rMatch}) AS o_match,(${rMatch}) AS n_match,(SELECT z.${q(col)} FROM ${q(h1.table)} z WHERE z.id=(x.o->>${fkP}::text)::${h1.pg}) AS o_zone,(SELECT z.${q(col)} FROM ${q(h1.table)} z WHERE z.id=(x.n->>${fkP}::text)::${h1.pg}) AS n_zone FROM ${source} x CROSS JOIN LATERAL (SELECT * FROM ${q(tr.model)} r WHERE r.${q(h0.fkCol)}=x.id::${h0.pg} OFFSET 0) r WHERE x.c=${c.p(h0.table)} AND x.op='update' AND (x.o->>${fkP}::text) IS DISTINCT FROM (x.n->>${fkP}::text) AND (${rMatch}) AND ${rDue} IS NOT NULL`
					);
					emitArmPieces(c, tr, prefix, changedCte, nowExpr, wsTz, when);
				}
			}
		}
	}

	// 3. Dynamic-zone crons (`zone: { model, field }`): arm newly written zones, retire zones with no remaining rows
	const nowMs = Date.parse(nowIso);
	for (const dc of compiled.dynamicCrons) {
		if (touched !== undefined && !touched.has(dc.model)) continue;
		const prefix = `dc_${state.seq++}`;
		const autoParam = c.p(dc.automation);
		const hashParam = c.p(dc.hash);
		const colP = c.p(dc.column);

		// Compute next cron slot in JS for any zone values written in this commit (when available)
		const candidateZones = options.writtenZones?.get(`${dc.model}.${dc.column}`);
		const entries: { readonly zone: string; readonly next: string }[] = [];
		if (candidateZones !== undefined) {
			for (const z of candidateZones) {
				const next = nextCronSlot(dc.cron, z, nowMs);
				if (next !== null) entries.push({ zone: z, next });
			}
		}
		if (entries.length > 0) {
			const up = c.cte(
				`${prefix}_up`,
				`INSERT INTO fus_timer (${TIMER_ALL}) SELECT 'cron',${autoParam}::text,${hashParam}::text,v.zone,0,NULL,v.next::timestamptz,v.next::timestamptz FROM jsonb_to_recordset(${c.p(entries)}::jsonb) AS v(zone text,next text) WHERE ${when} ON CONFLICT (${TIMER_COLS}) DO NOTHING RETURNING ${TIMER_COLS},due_at`
			);
			state.upserted.push(up);
		}
		const drop = c.cte(
			`${prefix}_drop`,
			`DELETE FROM fus_timer t WHERE t.kind='cron' AND t.automation=${autoParam}::text AND t.trigger=${hashParam}::text AND t.row_id IN (SELECT DISTINCT x.o->>${colP}::text FROM ${source} x WHERE x.c=${c.p(dc.model)} AND x.op<>'create' AND (x.o->>${colP}::text) IS NOT NULL AND (x.op='delete' OR (x.o->>${colP}::text) IS DISTINCT FROM (x.n->>${colP}::text))) AND NOT EXISTS (SELECT 1 FROM ${q(dc.model)} r WHERE r.${q(dc.column)}=t.row_id) AND ${when} RETURNING ${T_COLS},t.due_at`
		);
		state.dropped.push(drop);
	}
}

// ── Dispatch at wake time ──

// Only group identities and dynamic zones cross into JS. The individual time keys stay in SQL.
const DueGroup = Schema.Struct({
	kind: Schema.Literals(['time', 'cron']),
	automation: Schema.String,
	trigger: Schema.String,
	zone: Schema.NullOr(Schema.String)
});

export type TimerGuard = {
	readonly id: string;
	readonly attempt: number;
	readonly records: readonly string[];
};

/** The private epoch map stays on the stored trigger. The guest only sees the still-live record IDs. */
const currentOccurrences = (run: string, attempt: string) =>
	`SELECT e.row_id FROM sys_run s CROSS JOIN LATERAL jsonb_each_text(s.trigger->'_epochs') v
	JOIN fus_timer_epoch e ON e.trigger=s.trigger->>'_source' AND e.row_id=v.key AND e.epoch=v.value::bigint
	WHERE s.id=${run} AND s.state='running' AND s.attempts=${attempt}`;

export const liveTimerRecords = (db: TenantDbShape, id: string, attempt: number) =>
	db
		.rows(Schema.Struct({ row_id: Schema.String }), {
			text: `${currentOccurrences('$1', '$2')} ORDER BY e.row_id`,
			params: [id, attempt]
		})
		.pipe(Effect.map((rows) => rows.map((row) => row.row_id)));

/** Share-lock exactly the generations a side effect relies on until its statement commits. */
export function timerCurrent(c: Chain, guard: TimerGuard): string {
	const rows = currentOccurrences(c.p(guard.id), c.p(guard.attempt));
	return `(SELECT count(*) FROM (${rows} AND e.row_id IN (SELECT jsonb_array_elements_text(${c.p(guard.records)}::jsonb))
		ORDER BY e.row_id FOR SHARE OF e) valid) = ${guard.records.length}`;
}

const DispatchResult = Schema.Struct({
	...CapturedResult.fields,
	dispatched: Schema.Number,
	taken: Schema.Number
});

/**
 * Dispatches a bounded page of due `fus_timer` rows in one atomic statement:
 * deletes due timers, verifies live `where` as defense-in-depth, queues `sys_run` rows (splitting at
 * `LIMITS.triggerRecords`), and re-arms `every` and dynamic-zone crons to their next occurrence.
 */
export const dispatchTimers = Effect.fn('Runs.dispatchTimers')(function* (
	m: EngineManifest,
	db: TenantDbShape,
	publish: Live['Service']['publish'],
	nowMs: number
) {
	const empty = { dispatched: 0, full: false };
	const compiled = compileTimers(m);
	if (compiled.time.length === 0 && compiled.dynamicCrons.length === 0) return empty;

	const nowIso = iso(nowMs);
	const timeByKey = new Map(compiled.time.map((t) => [t.hash, t]));
	const cronByKey = new Map(compiled.dynamicCrons.map((d) => [d.hash, d]));
	const candidates = yield* db.rows(DueGroup, {
		text: `SELECT DISTINCT kind,automation,trigger,CASE WHEN kind='cron' THEN row_id END AS zone
			FROM (SELECT kind,automation,trigger,row_id FROM fus_timer WHERE due_at<=$1::timestamptz
				ORDER BY due_at LIMIT ${LIMITS.triggerRecords}) due`,
		params: [nowIso]
	});
	if (candidates.length === 0) return empty;

	const c = new Chain();
	// Only take rows whose group was compiled above. Lock and consume the same tuple in one statement.
	const take = c.cte(
		'due_page',
		`SELECT t.ctid FROM fus_timer t
		WHERE t.due_at<=${c.p(nowIso)}::timestamptz AND EXISTS (
			SELECT 1 FROM jsonb_to_recordset(${c.p(candidates)}::jsonb) g(kind text,automation text,trigger text,zone text)
			WHERE t.kind=g.kind AND t.automation=g.automation AND t.trigger=g.trigger AND (t.kind='time' OR t.row_id=g.zone))
		ORDER BY t.due_at LIMIT ${LIMITS.triggerRecords} FOR UPDATE OF t SKIP LOCKED`
	);
	const deletedCte = c.cte(
		'due_deleted',
		`DELETE FROM fus_timer t USING ${take} k WHERE t.ctid=k.ctid RETURNING ${T_ALL}`
	);

	// Group candidate time timers by trigger to build atomic verify+queue+rearm SQL over `due_deleted`
	const timeTriggersSeen = new Map<string, CompiledTimeTrigger>();
	for (const row of candidates) {
		if (row.kind !== 'time') continue;
		const key = `${row.automation}:${row.trigger}`;
		const tr = timeByKey.get(row.trigger);
		if (tr !== undefined) timeTriggersSeen.set(key, tr);
	}

	const wsTz = () => c.shared('ws_tz', m.workspace.tz);
	const queuedCtes: string[] = [];
	let tIdx = 0;

	for (const tr of timeTriggersSeen.values()) {
		const pfx = `dt_${tIdx++}`;
		const autoParam = c.p(tr.automation);
		const hashParam = c.p(tr.hash);
		const liveWhere = whereSql(tr, 'r', c);
		const offsetMap = tr.offsets.map((o, i) => ({ rung: i + 1, raw: o.raw, pg: o.pgInterval }));
		const matchedCte = c.cte(
			`${pfx}_matched`,
			`SELECT d.row_id,d.rung,d.step,d.instant,d.due_at,e.epoch FROM ${deletedCte} d JOIN fus_timer_epoch e ON e.trigger=d.trigger AND e.row_id=d.row_id JOIN ${q(tr.model)} r ON r.id=d.row_id::${tr.key} WHERE d.kind='time' AND d.automation=${autoParam}::text AND d.trigger=${hashParam}::text AND (${liveWhere}) AND ${atExpr(tr, 'r')} IS NOT NULL`
		);
		const groupedCte = c.cte(
			`${pfx}_runs`,
			`SELECT ${autoParam}::text AS automation,'{}'::jsonb AS input,${c.p(nowIso)}::timestamptz AS due_at,'time'::text AS cause,jsonb_build_object('kind','system','cause','time','model',${c.p(tr.model)}::text,'field',${c.p(tr.at)}::text,'_source',${hashParam}::text,'_epochs',jsonb_object_agg(m.row_id,m.epoch::text),'records',jsonb_agg(m.row_id ORDER BY m.row_id),'offset',coalesce(o.raw,'0'),'at',to_char(m.instant AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS trigger FROM ${matchedCte} m LEFT JOIN jsonb_to_recordset(${c.p(offsetMap)}::jsonb) AS o(rung int,raw text,pg text) ON o.rung=m.rung GROUP BY m.rung,o.raw,m.instant`
		);
		queuedCtes.push(groupedCte);

		if (tr.every !== undefined) {
			const nextAt = instantExpr(
				tr,
				`(${atExpr(tr, 'r')}+o.pg::interval+((m.step+1)*${literal(tr.every.pgInterval)}::interval))`,
				`'0 days'::interval`,
				zoneLookupExpr(tr, 'r', c),
				wsTz
			);
			c.cte(
				`${pfx}_rearm`,
				`INSERT INTO fus_timer (${TIMER_ALL}) SELECT 'time',${autoParam}::text,${hashParam}::text,r.id::text,m.rung,m.step+1,nxt.at,nxt.at FROM ${matchedCte} m JOIN ${q(tr.model)} r ON r.id=m.row_id::${tr.key} JOIN jsonb_to_recordset(${c.p(offsetMap)}::jsonb) AS o(rung int,raw text,pg text) ON o.rung=m.rung CROSS JOIN LATERAL (SELECT ${nextAt} AS at) nxt WHERE m.step IS NOT NULL ON CONFLICT (${TIMER_COLS}) DO UPDATE SET step=excluded.step,instant=excluded.instant,due_at=excluded.due_at`
			);
		}
	}

	// Dynamic-zone crons: compute next slot in JS for each candidate zone, then verify + queue + rearm atomically over `due_deleted`
	const cronPlans: {
		readonly automation: string;
		readonly trigger: string;
		readonly model: string;
		readonly column: string;
		readonly zone: string;
		readonly next: string | null;
	}[] = [];
	for (const row of candidates) {
		if (row.kind !== 'cron' || row.zone === null) continue;
		const dc = cronByKey.get(row.trigger);
		if (dc === undefined) continue;
		const nextSlot = nextCronSlot(dc.cron, row.zone, nowMs);
		cronPlans.push({
			automation: dc.automation,
			trigger: dc.hash,
			model: dc.model,
			column: dc.column,
			zone: row.zone,
			next: nextSlot
		});
	}
	if (cronPlans.length > 0) {
		const byModel = Map.groupBy(cronPlans, (p) => `${p.model}\u0000${p.column}`);
		for (const plans of byModel.values()) {
			const first = plans[0];
			if (first === undefined) continue;
			const pfx = `dc_d_${tIdx++}`;
			const matchedCron = c.cte(
				`${pfx}_matched`,
				`SELECT d.automation,d.trigger,d.row_id AS zone,d.instant,p.next FROM ${deletedCte} d JOIN jsonb_to_recordset(${c.p(plans.map((p) => ({ automation: p.automation, trigger: p.trigger, zone: p.zone, next: p.next })))}::jsonb) AS p(automation text,trigger text,zone text,next text) ON p.automation=d.automation AND p.trigger=d.trigger AND p.zone=d.row_id WHERE d.kind='cron' AND EXISTS (SELECT 1 FROM ${q(first.model)} r WHERE r.${q(first.column)}=d.row_id)`
			);
			queuedCtes.push(
				c.cte(
					`${pfx}_runs`,
					`SELECT m.automation,'{}'::jsonb AS input,${c.p(nowIso)}::timestamptz AS due_at,'cron'::text AS cause,jsonb_build_object('kind','system','cause','cron','zone',m.zone,'at',to_char(m.instant AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS trigger FROM ${matchedCron} m`
				)
			);
			c.cte(
				`${pfx}_rearm`,
				`INSERT INTO fus_timer (${TIMER_ALL}) SELECT 'cron',m.automation,m.trigger,m.zone,0,NULL,m.next::timestamptz,m.next::timestamptz FROM ${matchedCron} m WHERE m.next IS NOT NULL ON CONFLICT (${TIMER_COLS}) DO UPDATE SET instant=excluded.instant,due_at=excluded.due_at`
			);
		}
	}

	const insertedRunCte =
		queuedCtes.length === 0
			? undefined
			: runPiece(
					c,
					'dispatched_runs',
					`INSERT INTO sys_run (id,automation,input,due_at,key,cause,depth,actor,starter,trigger,state,attempts) SELECT uuidv7()::text,r.automation,r.input,r.due_at,NULL,r.cause,0,NULL,NULL,r.trigger,'queued',0 FROM (${queuedCtes.map((name) => `SELECT * FROM ${name}`).join(' UNION ALL ')}) r`,
					{ returning: 'id' }
				);

	// The subsequent queue claim already reads the exact next timer, including re-arms.
	const result = yield* nativeCommit(
		db.write,
		publish,
		c,
		DispatchResult,
		`(SELECT count(*)::int FROM ${deletedCte}) AS taken,
		${insertedRunCte === undefined ? '0' : `(SELECT count(*)::int FROM ${insertedRunCte})`} AS dispatched`
	);
	return { dispatched: result.dispatched, full: result.taken === LIMITS.triggerRecords };
});

// ── Reconcile at release cutover / migration / seed ──

// A pre-generation run can survive cutover only for records that still produce that exact occurrence.
// Recover it from the current source, including final offsets that have no future timer left.
function recoverPending(tr: CompiledTimeTrigger, tz: string): Sql {
	const c = new Chain();
	const source = c.p(tr.hash);
	const at = "(s.trigger->>'at')::timestamptz";
	const anchor = `(${atExpr(tr, 'r')}+o.step::interval)`;
	const zone = zoneLookupExpr(tr, 'r', c);
	const fallback = () => c.shared('ws_tz', tz);
	const occurrence = tr.every
		? everyLateral(tr, tr.every, anchor, zone, at, fallback)
		: `CROSS JOIN LATERAL (SELECT ${instantExpr(tr, anchor, "'0 days'::interval", zone, fallback)} AS instant) occ`;
	const offsets = c.p(tr.offsets.map((o) => ({ raw: o.raw, step: o.pgInterval })));
	return {
		text: `WITH valid AS (
			SELECT s.id, r.id::text AS row_id FROM sys_run s
			CROSS JOIN LATERAL jsonb_array_elements_text(s.trigger->'records') v(row_id)
			JOIN ${q(tr.model)} r ON r.id=v.row_id::${tr.key}
			JOIN jsonb_to_recordset(${offsets}::jsonb) o(raw text,step text) ON o.raw=s.trigger->>'offset'
			${occurrence}
			WHERE s.state IN ('queued','running') AND s.cause='time' AND NOT s.trigger ? '_epochs'
			AND s.automation=${c.p(tr.automation)} AND s.trigger->>'model'=${c.p(tr.model)}
			AND s.trigger->>'field'=${c.p(tr.at)} AND (${whereSql(tr, 'r', c)}) AND occ.instant=${at}
		), added AS (
			INSERT INTO fus_timer_epoch (trigger,row_id,epoch)
			SELECT DISTINCT ${source}::text,row_id,pg_current_xact_id()::text::bigint FROM valid
			ON CONFLICT DO NOTHING RETURNING row_id,epoch
		), recovered AS (
			SELECT v.id, jsonb_object_agg(v.row_id,coalesce(a.epoch,e.epoch)::text) AS epochs
			FROM valid v LEFT JOIN added a USING(row_id)
			LEFT JOIN fus_timer_epoch e ON e.trigger=${source} AND e.row_id=v.row_id GROUP BY v.id
		) UPDATE sys_run s SET trigger=s.trigger || jsonb_build_object('_source',${source}::text,'_epochs',r.epochs)
		FROM recovered r WHERE s.id=r.id`,
		params: c.params
	};
}

/**
 * Reconciles `fus_timer` to the manifest's current time triggers and dynamic-zone crons, in one transaction:
 * - deletes timers for removed or changed trigger hashes
 * - arms future instants (`>= now`, never catching up history on deploy/seed) for matching rows of new/changed triggers
 * - returns `least(min(sys_run), min(fus_timer))` so hosts (Colony) can persist the branch's next deadline.
 */
export const reconcileTimers = Effect.fn('Runs.reconcileTimers')(function* (
	m: EngineManifest,
	db: TenantDbShape,
	nowIso: string
) {
	const compiled = yield* boot_timers(m);
	const nowMs = Date.parse(nowIso);

	const activeTimeKeys = compiled.time.map((t) => `${t.automation}:${t.hash}`);
	const activeCronKeys = compiled.dynamicCrons.map((d) => `${d.automation}:${d.hash}`);

	// every dynamic-zone cron's distinct non-null zones, in one read
	const held =
		compiled.dynamicCrons.length === 0
			? []
			: yield* db.read(
					compiled.dynamicCrons.map((dc) => ({
						text: `SELECT DISTINCT ${q(dc.column)}::text AS zone FROM ${q(dc.model)} WHERE ${q(dc.column)} IS NOT NULL`,
						params: []
					}))
				);
	const zones = yield* Effect.forEach(held, (answer) =>
		Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ zone: Schema.String })))(
			answer.rows
		).pipe(
			Effect.mapError((error) => FuselageError.make('corrupt', 'decode', error.message, error))
		)
	);

	// Retire removed trigger hashes and scope pending keys from releases before target-local schedules.
	// Carry write triggers from releases up to 0.0.99 (`model`, `verb`, `records`) to `changes`, history included.
	// Keep this a single statement for workspaces with no timers to arm.
	const drop: Sql = {
		text: `WITH expired AS (
			DELETE FROM fus_timer_epoch WHERE trigger NOT IN (SELECT jsonb_array_elements_text($3::jsonb))
		), scoped AS (
			UPDATE sys_run SET key='fuselage.schedule:' || automation || ':' || encode(sha256(convert_to(key,'UTF8')),'hex')
			WHERE state='queued' AND cause='schedule' AND key IS NOT NULL AND attempts=0
			AND (trigger->>'key'=key OR (trigger->>'cause'='effect' AND NOT starts_with(key,'fuselage.schedule:' || automation || ':')))
		), carried AS (
			UPDATE sys_run SET trigger=(trigger - '{model,verb,records}'::text[]) || jsonb_build_object('changes', (
				SELECT coalesce(jsonb_agg(jsonb_build_object('model',trigger->'model','verb',trigger->'verb','id',r.id) ORDER BY r.at),'[]'::jsonb)
				FROM jsonb_array_elements(trigger->'records') WITH ORDINALITY r(id,at)))
			WHERE trigger->>'cause'='write' AND trigger ? 'records'
		) DELETE FROM fus_timer
			WHERE (kind = 'time' AND NOT ((automation || ':' || trigger) IN (SELECT jsonb_array_elements_text($1::jsonb))))
			   OR (kind = 'cron' AND NOT ((automation || ':' || trigger) IN (SELECT jsonb_array_elements_text($2::jsonb))))`,
		params: [
			JSON.stringify(activeTimeKeys),
			JSON.stringify(activeCronKeys),
			JSON.stringify(compiled.time.map((tr) => tr.hash))
		]
	};
	const arms: Sql[] = [];

	// Arm each time trigger over existing matching rows (future instants >= now only; idempotent via ON CONFLICT DO NOTHING)
	for (const tr of compiled.time) {
		const c = new Chain();
		const nowExpr = `${c.p(nowIso)}::timestamptz`;
		const wsTz = () => c.shared('ws_tz', m.workspace.tz);
		const rungsParam = c.p(tr.offsets.map((o) => o.pgInterval));
		const liveWhere = whereSql(tr, 'r', c);
		const rDue = atExpr(tr, 'r');
		const rZone = zoneLookupExpr(tr, 'r', c);
		if (tr.every !== undefined) {
			arms.push({
				text: `INSERT INTO fus_timer (${TIMER_ALL}) SELECT 'time',${c.p(tr.automation)}::text,${c.p(tr.hash)}::text,r.id::text,g.rung,occ.k,occ.instant,occ.instant FROM ${q(tr.model)} r CROSS JOIN (${rungsSource(rungsParam)}) g ${everyLateral(tr, tr.every, `(${rDue}+g.step)`, rZone, nowExpr, wsTz)} WHERE (${liveWhere}) AND ${rDue} IS NOT NULL ON CONFLICT (${TIMER_COLS}) DO NOTHING`,
				params: c.params
			});
		} else {
			const inst = instantExpr(tr, rDue, 'g.step', rZone, wsTz);
			arms.push({
				text: `INSERT INTO fus_timer (${TIMER_ALL}) SELECT 'time',${c.p(tr.automation)}::text,${c.p(tr.hash)}::text,r.id::text,g.rung,NULL,i.at,i.at FROM ${q(tr.model)} r CROSS JOIN (${rungsSource(rungsParam)}) g CROSS JOIN LATERAL (SELECT ${inst} AS at) i WHERE (${liveWhere}) AND ${rDue} IS NOT NULL AND i.at>=${nowExpr} ON CONFLICT (${TIMER_COLS}) DO NOTHING`,
				params: c.params
			});
		}
	}

	// Arm dynamic-zone crons for every distinct non-null zone currently held in each model
	for (const [index, dc] of compiled.dynamicCrons.entries()) {
		const entries: { readonly zone: string; readonly next: string }[] = [];
		for (const { zone } of zones[index] ?? []) {
			const next = nextCronSlot(dc.cron, zone, nowMs);
			if (next !== null) entries.push({ zone, next });
		}
		if (entries.length > 0)
			arms.push({
				text: `INSERT INTO fus_timer (kind, automation, trigger, row_id, rung, step, instant, due_at)
					SELECT 'cron', $1::text, $2::text, v.zone, 0, NULL, v.next::timestamptz, v.next::timestamptz
					FROM jsonb_to_recordset($3::jsonb) AS v(zone text, next text)
					ON CONFLICT (kind, automation, trigger, row_id, rung) DO NOTHING`,
				params: [dc.automation, dc.hash, JSON.stringify(entries)]
			});
	}

	// Keep existing generations on an idempotent reconcile, including already dispatched work.
	if (compiled.time.length > 0) {
		arms.push({
			text: `INSERT INTO fus_timer_epoch (trigger,row_id,epoch)
				SELECT DISTINCT trigger,row_id,pg_current_xact_id()::text::bigint FROM fus_timer WHERE kind='time'
				ON CONFLICT (trigger,row_id) DO NOTHING`,
			params: []
		});
		for (const tr of compiled.time) arms.push(recoverPending(tr, m.workspace.tz));
	}
	// the drop and every arm commit together: a failure part-way never leaves a trigger disarmed
	if (arms.length === 0) yield* db.write(drop);
	else yield* db.transaction({ statements: [drop, ...arms] });

	return yield* branchNextDue(db);
});

/** Earliest due instant across `sys_run` (queued) and `fus_timer`, for branch-level deadline propagation. */
export const branchNextDue = Effect.fn('Runs.branchNextDue')(function* (db: TenantDbShape) {
	return yield* db.value(Schema.NullOr(Schema.String), {
		text: `SELECT least(
			(SELECT min(due_at) FROM sys_run WHERE state = 'queued'),
			(SELECT min(due_at) FROM fus_timer)
		)::text AS next`,
		params: []
	});
});
