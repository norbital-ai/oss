// The timers' own statements (`timers.ts`), each built whole from its inputs and described against the schema by
// `timers.verify.sql.ts`. What a write statement arms stays a fragment there (`armTimers`).
import { literal, q } from '@norbital-ai/store';
import type { Sql } from '@norbital-ai/host-api';
import { LIMITS } from '../contracts.ts';
import type { Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { Chain } from '../write/sql.ts';
import { isDisabledSql } from './disabled.ts';
import { runPiece } from './rows.ts';
import { iso } from './time.ts';
import {
	atExpr,
	currentOccurrences,
	everyLateral,
	instantExpr,
	nextCronSlot,
	rungsSource,
	T_COLS,
	TIMER_ALL,
	TIMER_COLS,
	whereSql,
	zoneLookupExpr,
	type CompiledDynamicCron,
	type CompiledTimers,
	type CompiledTimeTrigger,
	type DueGroup
} from './timers.ts';

/** The records of a timed run's trigger that are still due, in order. */
export const liveTimerRecordsSql = (id: string, attempt: number): Sql => ({
	text: `${currentOccurrences('$1', '$2')} ORDER BY e.row_id`,
	params: [id, attempt]
});

/** The groups the page of timers due at `now` falls into. */
export const dueGroupsSql = (now: string): Sql => ({
	text: `SELECT DISTINCT kind,automation,trigger,CASE WHEN kind='cron' THEN row_id END AS zone
			FROM (SELECT kind,automation,trigger,row_id FROM fus_timer WHERE due_at<=$1::timestamptz
				ORDER BY due_at LIMIT ${LIMITS.triggerRecords}) due`,
	params: [now]
});

/** One statement takes the due timers of `candidates`, queues their runs and arms what recurs. */
export const dispatchCommit = (
	m: EngineManifest,
	compiled: CompiledTimers,
	candidates: readonly DueGroup[],
	nowMs: number
): Commit => {
	const nowIso = iso(nowMs);
	const timeByKey = new Map(compiled.time.map((t) => [t.hash, t]));
	const cronByKey = new Map(compiled.dynamicCrons.map((d) => [d.hash, d]));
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
		`DELETE FROM fus_timer t USING ${take} k WHERE t.ctid=k.ctid RETURNING ${T_COLS},t.step,t.instant,t.due_at`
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
			`SELECT d.row_id,d.rung,d.step,d.instant,d.due_at,e.epoch FROM ${deletedCte} d JOIN fus_timer_epoch e ON e.trigger=d.trigger AND e.row_id=d.row_id JOIN ${q(tr.model)} r ON r.id=d.row_id::${tr.key} WHERE d.kind='time' AND d.automation=${autoParam}::text AND d.trigger=${hashParam}::text AND NOT ${isDisabledSql('d.automation')} AND (${liveWhere}) AND ${atExpr(tr, 'r')} IS NOT NULL`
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
				`SELECT d.automation,d.trigger,d.row_id AS zone,d.instant,p.next FROM ${deletedCte} d JOIN jsonb_to_recordset(${c.p(plans.map((p) => ({ automation: p.automation, trigger: p.trigger, zone: p.zone, next: p.next })))}::jsonb) AS p(automation text,trigger text,zone text,next text) ON p.automation=d.automation AND p.trigger=d.trigger AND p.zone=d.row_id WHERE d.kind='cron' AND NOT ${isDisabledSql('d.automation')} AND EXISTS (SELECT 1 FROM ${q(first.model)} r WHERE r.${q(first.column)}=d.row_id)`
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

	return {
		chain: c,
		select: `(SELECT count(*)::int FROM ${deletedCte}) AS taken,
		${insertedRunCte === undefined ? '0' : `(SELECT count(*)::int FROM ${insertedRunCte})`} AS dispatched`
	};
};

/** The distinct zones the rows of a dynamic-zone cron's model hold. */
export const cronZonesSql = (dc: CompiledDynamicCron): Sql => ({
	text: `SELECT DISTINCT ${q(dc.column)}::text AS zone FROM ${q(dc.model)} WHERE ${q(dc.column)} IS NOT NULL`,
	params: []
});

/** SQL: whether an automation (a SQL expression) is on. */
type IsOn = (automation: string) => string;
const unlessOff: IsOn = (automation) => `NOT ${isDisabledSql(automation)}`;

/** Arms a time trigger over the rows that match it now, each at its instants still to come; an armed one stays as it is. */
const armTime = (
	c: Chain,
	m: EngineManifest,
	tr: CompiledTimeTrigger,
	nowIso: string,
	isOn: IsOn
): string => {
	const nowExpr = `${c.p(nowIso)}::timestamptz`;
	const wsTz = () => c.shared('ws_tz', m.workspace.tz);
	const rungsParam = c.p(tr.offsets.map((o) => o.pgInterval));
	const liveWhere = whereSql(tr, 'r', c);
	const rDue = atExpr(tr, 'r');
	const rZone = zoneLookupExpr(tr, 'r', c);
	const autoParam = c.p(tr.automation);
	const from = `${q(tr.model)} r CROSS JOIN (${rungsSource(rungsParam)}) g`,
		on = `(${liveWhere}) AND ${rDue} IS NOT NULL AND ${isOn(`${autoParam}::text`)}`,
		timer = `INSERT INTO fus_timer (${TIMER_ALL}) SELECT 'time',${autoParam}::text,${c.p(tr.hash)}::text,r.id::text,g.rung`,
		kept = `ON CONFLICT (${TIMER_COLS}) DO NOTHING`;
	return tr.every !== undefined
		? `${timer},occ.k,occ.instant,occ.instant FROM ${from} ${everyLateral(tr, tr.every, `(${rDue}+g.step)`, rZone, nowExpr, wsTz)} WHERE ${on} ${kept}`
		: `${timer},NULL,i.at,i.at FROM ${from} CROSS JOIN LATERAL (SELECT ${instantExpr(tr, rDue, 'g.step', rZone, wsTz)} AS at) i WHERE ${on} AND i.at>=${nowExpr} ${kept}`;
};

/** Arms a dynamic-zone cron's next slot in each of the zones its model's rows hold; none that has a slot: nothing. */
const armCron = (
	c: Chain,
	dc: CompiledDynamicCron,
	zones: readonly { readonly zone: string }[],
	nowMs: number,
	isOn: IsOn
): string | undefined => {
	const entries: { readonly zone: string; readonly next: string }[] = [];
	for (const { zone } of zones) {
		const next = nextCronSlot(dc.cron, zone, nowMs);
		if (next !== null) entries.push({ zone, next });
	}
	if (entries.length === 0) return undefined;
	const autoParam = `${c.p(dc.automation)}::text`;
	return `INSERT INTO fus_timer (${TIMER_ALL})
					SELECT 'cron', ${autoParam}, ${c.p(dc.hash)}::text, v.zone, 0, NULL, v.next::timestamptz, v.next::timestamptz
					FROM jsonb_to_recordset(${c.p(entries)}::jsonb) AS v(zone text, next text)
					WHERE ${isOn(autoParam)}
					ON CONFLICT (${TIMER_COLS}) DO NOTHING`;
};

/** Gives each record a time trigger of `timers` (SQL: `trigger`, `row_id`) was armed for its generation, where it has none. */
const keepEpochs = (timers: string): string => `INSERT INTO fus_timer_epoch (trigger,row_id,epoch)
				SELECT DISTINCT trigger,row_id,pg_current_xact_id()::text::bigint FROM ${timers}
				ON CONFLICT (trigger,row_id) DO NOTHING`;

/**
 * Arms what `compiled` declares in the statement that turns its automations on, which itself still reads them as off.
 * Answers the pieces that armed something (`due_at`).
 */
export const armTurnedOn = (
	c: Chain,
	m: EngineManifest,
	compiled: Pick<CompiledTimers, 'time' | 'dynamicCrons'>,
	/** Each dynamic-zone cron's zones (`cronZonesSql`), in the crons' order. */
	zones: readonly (readonly { readonly zone: string }[])[],
	nowIso: string
): readonly string[] => {
	const turnedOn: IsOn = () => 'true';
	const time = compiled.time.map((tr, i) =>
		c.cte(
			`armed_time_${i}`,
			`${armTime(c, m, tr, nowIso, turnedOn)} RETURNING trigger,row_id,due_at`
		)
	);
	if (time.length > 0)
		c.cte(
			'armed_epochs',
			keepEpochs(
				`(${time.map((name) => `SELECT trigger,row_id FROM ${name}`).join(' UNION ALL ')}) a`
			)
		);
	const crons = compiled.dynamicCrons.flatMap((dc, i) => {
		const arm = armCron(c, dc, zones[i] ?? [], Date.parse(nowIso), turnedOn);
		return arm === undefined ? [] : [c.cte(`armed_cron_${i}`, `${arm} RETURNING due_at`)];
	});
	return [...time, ...crons];
};

/** A reconcile's statements: `drop` retires what the manifest no longer declares, `arms` arm what it does. */
export const reconcileSql = (
	m: EngineManifest,
	compiled: CompiledTimers,
	/** Each dynamic-zone cron's zones (`cronZonesSql`), in the crons' order. */
	zones: readonly (readonly { readonly zone: string }[])[],
	nowIso: string
): { readonly drop: Sql; readonly arms: readonly Sql[] } => {
	const activeTimeKeys = compiled.time.map((t) => `${t.automation}:${t.hash}`);
	const activeCronKeys = compiled.dynamicCrons.map((d) => `${d.automation}:${d.hash}`);

	// Retire removed trigger hashes and any timers belonging to disabled automations. A single statement for workspaces with no timers to arm.
	const drop: Sql = {
		text: `WITH expired AS (
			DELETE FROM fus_timer_epoch WHERE trigger NOT IN (SELECT jsonb_array_elements_text($3::jsonb))
		) DELETE FROM fus_timer
			WHERE ${isDisabledSql('automation')}
			   OR (kind = 'time' AND NOT ((automation || ':' || trigger) IN (SELECT jsonb_array_elements_text($1::jsonb))))
			   OR (kind = 'cron' AND NOT ((automation || ':' || trigger) IN (SELECT jsonb_array_elements_text($2::jsonb))))`,
		params: [
			JSON.stringify(activeTimeKeys),
			JSON.stringify(activeCronKeys),
			JSON.stringify(compiled.time.map((tr) => tr.hash))
		]
	};
	// each over the rows and zones there now; none of them arms an automation that is off
	const arms: Sql[] = [];
	for (const tr of compiled.time) {
		const c = new Chain();
		arms.push({ text: armTime(c, m, tr, nowIso, unlessOff), params: c.params });
	}
	for (const [index, dc] of compiled.dynamicCrons.entries()) {
		const c = new Chain(),
			text = armCron(c, dc, zones[index] ?? [], Date.parse(nowIso), unlessOff);
		if (text !== undefined) arms.push({ text, params: c.params });
	}

	// Keep existing generations on an idempotent reconcile, including already dispatched work.
	if (compiled.time.length > 0)
		arms.push({ text: keepEpochs(`fus_timer WHERE kind='time'`), params: [] });
	return { drop, arms };
};

/** The earliest due instant across queued runs and timers. */
export const branchNextDueSql = (): Sql => ({
	text: `SELECT least(
			(SELECT min(due_at) FROM sys_run WHERE state = 'queued'),
			(SELECT min(due_at) FROM fus_timer)
		)::text AS next`,
	params: []
});
