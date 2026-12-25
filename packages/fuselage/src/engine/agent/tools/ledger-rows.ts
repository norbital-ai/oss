// A ledger asked as a model's records are: `where`, `{ status: { ne: 'queued' } }`, `search` and an order. What the ledger
// finds by itself is asked of it; the rest is found among its rows, page by page, newest first.
import { AuditQuery, filterWord, saysFilled } from '@norbital-ai/host-api';
import { DateTime, Effect, Struct } from 'effect';
import type { AuditLedgerRow, LogLedgerRow, RunLedgerRow } from '../../../decl/code-mode.ts';
import type { Json } from '../../../decl/values.ts';
import {
	ApprovalStatus,
	ApprovalViewSchema,
	type ApprovalView
} from '../../../protocol/approval-view.ts';
import type { ToolAnswer } from '../ai.ts';
import type { Ledger } from '../code-mode-sdk.ts';
import { startOfDate } from '../../query/eval.ts';
import { isList, isObj } from '../json.ts';
import { err } from './helpers.ts';
import { jobFailed } from './jobs.ts';

type Row = { readonly [name: string]: Json };
type Test = (row: Row) => boolean;
type Ask = {
	/** What the ledger takes itself. */
	readonly own: { readonly [key: string]: Json };
	/** What is left to find among its rows. */
	readonly tests: readonly Test[];
};

type LedgerRows = {
	readonly $runs: RunLedgerRow;
	readonly $approvals: ApprovalView;
	readonly $logs: LogLedgerRow;
	readonly $audit: AuditLedgerRow;
};
/** What each ledger finds rows by itself, what its rows hold, when they are of, and by which of its keys it finds a text. */
const LEDGERS: {
	readonly [L in Ledger]: {
		readonly own: ReadonlySet<string>;
		/** What it takes beside those that no field of its rows says. */
		readonly itself: ReadonlySet<string>;
		readonly fields: readonly (keyof LedgerRows[L])[];
		readonly time: string;
		readonly text?: string;
		readonly page?: number;
	};
} = {
	$runs: {
		own: new Set(['id', 'automation', 'status', 'cause']),
		itself: new Set(['since', 'until', 'limit', 'after']),
		fields: [
			'id',
			'automation',
			'status',
			'cause',
			'due',
			'alive_at',
			'finished',
			'attempt_count',
			'error',
			'progress'
		],
		time: 'due',
		page: 100
	},
	$approvals: {
		own: new Set(['model']),
		itself: new Set(['ids', 'all', 'limit']),
		fields: Struct.keys(ApprovalViewSchema.fields),
		time: 'at'
	},
	$logs: {
		own: new Set(['by', 'person', 'automation', 'envoy', 'connection', 'run', 'conversation']),
		itself: new Set(['level', 'text', 'since', 'until', 'limit', 'after']),
		fields: [
			'id',
			'at',
			'level',
			'event',
			'by',
			'person',
			'automation',
			'envoy',
			'connection',
			'run',
			'conversation',
			'invocation',
			'attributes'
		],
		time: 'at',
		text: 'text',
		page: 200
	},
	$audit: {
		own: new Set(['id', 'category', 'action', 'status', 'model', 'record', 'run', 'actor_id']),
		itself: new Set([...Struct.keys(AuditQuery.fields), 'after']),
		fields: [
			'id',
			'operation_id',
			'at',
			'category',
			'action',
			'status',
			'actor',
			'run',
			'approval',
			'transaction',
			'invocation',
			'model',
			'record',
			'revision'
		],
		time: 'at',
		text: 'text',
		page: 200
	}
};
/** The most pages one question looks through, and one that counts them. */
const PAGES = 10,
	COUNTED = 50;
/** When a ledger's rows are of, by the names other tables, and other logs, have for it. */
const TIMES: ReadonlySet<string> = new Set([
	'at',
	'created_at',
	'updated_at',
	'time',
	'timestamp',
	'date',
	'when',
	'due',
	'due_at',
	'start',
	'started',
	'started_at',
	'queued_at',
	'occurred_at',
	'happened_at',
	'logged_at',
	'requested_at',
	'submitted_at'
]);
/** A ledger's other fields by those names: the first of these it has. */
const NAMED: { readonly [name: string]: readonly string[] } = {
	severity: ['level'],
	state: ['status'],
	message: ['event', 'error'],
	name: ['automation'],
	error_message: ['error'],
	actor: ['actor_id', 'person', 'by'],
	person: ['actor_id', 'requester'],
	user: ['person', 'actor_id'],
	user_id: ['person', 'actor_id'],
	actor_id: ['person'],
	run: ['id'],
	run_id: ['run', 'id'],
	record_id: ['record'],
	entity_id: ['record'],
	target_id: ['record'],
	row_id: ['record'],
	kind: ['category', 'cause'],
	entity: ['model'],
	entity_type: ['model'],
	target: ['model'],
	table: ['model'],
	event: ['action'],
	verb: ['action'],
	requested_by: ['requester'],
	finished_at: ['finished'],
	ended_at: ['finished'],
	completed_at: ['finished'],
	trigger: ['cause'],
	attempts: ['attempt_count']
};
/** The words a text is searched by, within a filter as beside it. */
const WORDS: ReadonlySet<string> = new Set(['search', '$search', 'text', 'q', 'contains']);
/** How a row stands, in others' words. */
const STATUS: { readonly [L in Ledger]?: { readonly [word: string]: string } } = {
	$runs: {
		completed: 'succeeded',
		complete: 'succeeded',
		success: 'succeeded',
		ok: 'succeeded',
		done: 'succeeded',
		error: 'failed',
		errored: 'failed',
		failure: 'failed',
		canceled: 'cancelled',
		pending: 'queued',
		in_progress: 'running'
	},
	$approvals: {
		open: 'Pending',
		waiting: 'Pending',
		requested: 'Pending',
		in_review: 'Pending',
		changes_requested: 'ChangesRequested',
		...Object.fromEntries(ApprovalStatus.literals.map((status) => [status.toLowerCase(), status]))
	}
};
/** Where a request still stands for a decision: what `$approvals` lists unless `all` are asked for. */
const OPEN: ReadonlySet<Json> = new Set(['Pending', 'ChangesRequested']);

const like = (pattern: string) =>
	new RegExp(
		`^${pattern
			.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
			.replaceAll('%', '.*')
			.replaceAll('_', '.')}$`,
		'is'
	);
const order = (a: Json, b: Json): number => {
	if (typeof a === 'number' && typeof b === 'number') return a - b;
	const [one, other] = [a, b].map((value) =>
		typeof value === 'string' && /^\d{4}-\d\d-\d\d/.test(value) ? Date.parse(value) : Number.NaN
	);
	if (one !== undefined && other !== undefined && !Number.isNaN(one) && !Number.isNaN(other))
		return one - other;
	return String(a).localeCompare(String(b));
};
/** Whether what a row holds fits what a filter asks, by the filter's operator. */
export const HOLDS: { readonly [op: string]: (held: Json, asked: Json) => boolean } = {
	eq: (held, asked) => held === asked,
	ne: (held, asked) => held !== asked,
	in: (held, asked) => isList(asked) && asked.includes(held),
	not_in: (held, asked) => isList(asked) && !asked.includes(held),
	like: (held, asked) => typeof held === 'string' && like(String(asked)).test(held),
	contains: (held, asked) => typeof held === 'string' && held.toLowerCase().includes(String(asked).toLowerCase()),
	is_null: (held, asked) => (held === null) === asked,
	gt: (held, asked) => held !== null && order(held, asked) > 0,
	gte: (held, asked) => held !== null && order(held, asked) >= 0,
	lt: (held, asked) => held !== null && order(held, asked) < 0,
	lte: (held, asked) => held !== null && order(held, asked) <= 0
};

/** Whether a row holds `words` anywhere in it. */
const tells = (row: Row, words: string): boolean =>
	JSON.stringify(row).toLowerCase().includes(words.trim().toLowerCase());

/** The field of a ledger's rows `name` is, or that they have none. */
const fieldOf = (root: Ledger, name: string): { readonly field: string } | string => {
	const { own, fields, time } = LEDGERS[root],
		has = (one: string) => own.has(one) || fields.some((field) => field === one),
		field = has(name)
			? name
			: TIMES.has(name)
				? time
				: (Object.hasOwn(NAMED, name) ? NAMED[name] : undefined)?.find(has);
	return field !== undefined
		? { field }
		: `${root}: its rows have no '${name}'. They have ${fields.join(', ')}.`;
};

/** `name: asked` of a ledger's rows: what the ledger is asked for it, and what is left to test. */
const condition = (root: Ledger, name: string, asked: Json): Ask | string => {
	const { text, time: when } = LEDGERS[root];
	// (`where: { gte: '…' }`: of the time each row is of)
	if (!isObj(asked) && /^(?:gte?|lte?)$/.test(filterWord(name) ?? name)) return condition(root, when, { [name]: asked });
	if (name === 'since' || name === 'until')
		return condition(
			root,
			when,
			isObj(asked) ? asked : { [name === 'since' ? 'gte' : 'lt']: asked }
		);
	// (a log line names a record only in its words)
	const told = isObj(asked) ? asked['eq'] : asked;
	if (root === '$logs' && (name === 'record' || name === 'record_id') && typeof told === 'string')
		return condition(root, 'text', told);
	if (WORDS.has(name) && typeof asked === 'string')
		return text === undefined
			? { own: {}, tests: [(row) => tells(row, asked)] }
			: { own: { [text]: asked }, tests: [] };
	const found = fieldOf(root, name);
	if (typeof found === 'string') return found;
	const { own: keys, itself, time } = LEDGERS[root],
		{ field } = found,
		word = (value: Json): Json =>
			field === 'status' && typeof value === 'string'
				? (STATUS[root]?.[value.toLowerCase()] ??
					(root === '$approvals' ? value : value.toLowerCase()))
				: value;
	const own: { [key: string]: Json } = {},
		tests: Test[] = [];
	for (const [said, given] of Object.entries(isObj(asked) ? asked : { eq: asked })) {
		// (`{ not: null }`, `{ not: 'failed' }`, `{ not: { in: […] } }`)
		if (filterWord(said) === 'not') {
			const same = condition(root, name, isList(given) ? { in: given } : given === null ? { is_null: true } : given);
			if (typeof same === 'string') return same;
			const held = Object.entries(same.own);
			tests.push(
				(row) =>
					!(held.every(([key, value]) => key === 'all' || key === 'since' || key === 'until' || row[key] === value) && same.tests.every((test) => test(row)))
			);
			if (root === '$approvals' && field === 'status') own['all'] = true;
			continue;
		}
		const op = saysFilled(said) ? 'is_null' : (filterWord(said) ?? said),
			value = saysFilled(said) ? given === false : given,
			holds = HOLDS[op];
		if (holds === undefined)
			return `${root}: '${said}' is no comparison: ${Object.keys(HOLDS).join(', ')}`;
		const wanted = isList(value) ? value.map(word) : word(value);
		// (those decided are listed only where all are asked for)
		if (
			root === '$approvals' &&
			field === 'status' &&
			!((op === 'eq' || op === 'in') && [wanted].flat().every((one: Json) => OPEN.has(one)))
		)
			own['all'] = true;
		if (op === 'eq' && keys.has(field)) own[field] = wanted;
		else {
			if (
				field === time &&
				itself.has('since') &&
				typeof value === 'string' &&
				!Number.isNaN(Date.parse(value))
			) {
				if (op === 'gt' || op === 'gte') own['since'] = value;
				if (op === 'lt') own['until'] = value;
			}
			tests.push((row) => holds(row[field] ?? null, wanted));
		}
	}
	return { own, tests };
};

/** `where` of a ledger's rows; what stands under `or` and `not` is left to test whole. */
const conditions = (root: Ledger, where: Row): Ask | string => {
	const own: { [key: string]: Json } = {},
		tests: Test[] = [];
	const whole = (one: Json): Test | string => {
		const asked = isObj(one)
			? conditions(root, one)
			: `${root}: where takes { <field>: { <op>: <value> } }`;
		if (typeof asked === 'string') return asked;
		const { since, until, all, ...same } = asked.own,
			{ text } = LEDGERS[root];
		if (all === true) own['all'] = all;
		return (row) =>
			Object.entries(same).every(([key, value]) =>
				key === text ? tells(row, String(value)) : row[key] === value
			) && asked.tests.every((test) => test(row));
	};
	for (const [said, asked] of Object.entries(where)) {
		const joint = filterWord(said),
			name = joint === 'and' || joint === 'or' || joint === 'not' ? joint : said;
		if (name === 'or' || name === 'not') {
			const each = [asked].flat().map(whole),
				wrong = each.find((one) => typeof one === 'string');
			if (wrong !== undefined) return wrong;
			const held = each.filter((one) => typeof one !== 'string');
			tests.push((row) =>
				name === 'or' ? held.some((test) => test(row)) : !held.some((test) => test(row))
			);
			continue;
		}
		for (const each of name === 'and' && isList(asked) ? asked : [{ [name]: asked }]) {
			const one =
				name === 'and'
					? isObj(each)
						? conditions(root, each)
						: `${root}: and takes a list of filters`
					: condition(root, name, asked);
			if (typeof one === 'string') return one;
			Object.assign(own, one.own);
			tests.push(...one.tests);
		}
	}
	return { own, tests };
};

/** The order asked of rows that come newest first: each field with its direction. */
const ordered = (
	root: Ledger,
	asked: Json | undefined
): readonly (readonly [field: string, way: number])[] | string => {
	const ways: (readonly [string, number])[] = [];
	for (const [name, way] of [asked ?? []]
		.flat()
		.flatMap((one: Json): (readonly [string, Json])[] =>
			isObj(one)
				? Object.entries(one)
				: [
						/^-/.test(String(one))
							? [String(one).slice(1), 'desc']
							: (([name = '', way = 'asc']) => [name, way.toLowerCase()] as const)(
									String(one).split(' ')
								)
					]
		)) {
		const found = fieldOf(root, name);
		if (typeof found === 'string') return found;
		ways.push([found.field, way === 'desc' ? -1 : 1]);
	}
	return ways;
};

type Totals = (rows: readonly Row[]) => Json;
/** The first day of the unit a day is in, or its hour. */
const UNITS: { readonly [unit: string]: (day: string, hour: number) => string } = {
	hour: (day, hour) => `${day}T${String(hour).padStart(2, '0')}:00`,
	day: (day) => day,
	week: (day) => startOfDate({ unit: 'week' }, day),
	month: (day) => startOfDate({ unit: 'month' }, day),
	quarter: (day) => startOfDate({ unit: 'quarter' }, day),
	year: (day) => startOfDate({ unit: 'year' }, day)
};
/** `aggregate` of a ledger's rows: how many, and the least and greatest of a field, in all or for each group. */
const totalled = (root: Ledger, asked: Row, tz: string): Totals | string => {
	const { count: _count, by, ...measures } = asked,
		wrong = Object.keys(measures).find((name) => name !== 'min' && name !== 'max');
	if (wrong !== undefined)
		return `${root}: aggregate takes count, min, max and by, not '${wrong}'.`;
	const groups: { readonly name: string; readonly of: (row: Row) => Json }[] = [];
	for (const one of [by ?? []].flat()) {
		// (`by: ['day']`, of rows that are of a time each)
		const alone = typeof one === 'string' && Object.hasOwn(UNITS, one),
			[unit, name] = isObj(one)
				? (Object.entries(one)[0] ?? [])
				: [alone ? one : undefined, alone ? LEDGERS[root].time : one],
			found =
				typeof name === 'string'
					? fieldOf(root, name)
					: `${root}: by takes a field, { hour | day | week | month | quarter | year: <time> }, or a list of these.`;
		if (typeof name !== 'string' || typeof found === 'string')
			return typeof found === 'string' ? found : `${root}: by takes names.`;
		const cut = unit === undefined ? undefined : UNITS[unit];
		if (unit !== undefined && cut === undefined)
			return `${root}: by takes { hour | day | week | month | quarter | year: <time> }, not '${unit}'.`;
		groups.push({
			name: alone ? one : name,
			of: (row) => {
				const held = row[found.field] ?? null;
				if (cut === undefined || typeof held !== 'string') return held;
				const at = DateTime.makeZonedUnsafe(new Date(held), { timeZone: tz });
				return cut(DateTime.formatIsoDate(at), DateTime.toParts(at).hour);
			}
		});
	}
	const ends: { readonly measure: string; readonly name: string; readonly field: string }[] = [];
	for (const measure of ['min', 'max'])
		for (const name of [measures[measure] ?? []].flat()) {
			const found = fieldOf(root, String(name));
			if (typeof found === 'string') return found;
			ends.push({ measure, name: String(name), field: found.field });
		}
	const measured = (rows: readonly Row[]): Row => ({
		count: rows.length,
		...Object.fromEntries(
			['min', 'max'].flatMap((measure) => {
				const each = ends
					.filter((one) => one.measure === measure)
					.map(({ name, field }): [string, Json] => {
						const held = rows
							.map((row) => row[field] ?? null)
							.filter((value) => value !== null)
							.sort(order);
						return [name, held.at(measure === 'min' ? 0 : -1) ?? null];
					});
				return each.length === 0 ? [] : [[measure, Object.fromEntries(each)]];
			})
		)
	});
	if (by === undefined) return measured;
	return (rows) => {
		const key = (row: Row): Row =>
			Object.fromEntries(groups.map(({ name, of }) => [name, of(row)]));
		return {
			rows: [...Map.groupBy(rows, (row) => JSON.stringify(key(row))).values()].map((each) => ({
				key: key(each[0] ?? {}),
				...measured(each)
			})),
			next: null
		};
	};
};

/** `read`, a ledger by its own filters, asked as a model's records are; its days are of the zone `tz`. */
export const askedAsRecords =
	(root: Ledger, tz: string, read: (node: Json) => Effect.Effect<ToolAnswer>) =>
	(asked: Json): Effect.Effect<ToolAnswer> =>
		Effect.gen(function* () {
			if (!isObj(asked)) return yield* read(asked);
			const { where = {}, search: sought, order_by, aggregate, fields: _whole, ...given } = asked,
				search = sought ?? (LEDGERS[root].text === undefined ? given['text'] : undefined),
				flat = Object.fromEntries(
					Object.entries(given).filter(
						([key]) => key !== 'text' || LEDGERS[root].text !== undefined
					)
				),
				{ time, text, page } = LEDGERS[root],
				ways = ordered(root, order_by);
			if (typeof ways === 'string') return err(ways);
			const totals = isObj(aggregate) ? totalled(root, aggregate, tz) : undefined;
			if (typeof totals === 'string') return err(totals);
			// (newest first, as every ledger is)
			const sorted =
				ways.length === 0 || (ways.length === 1 && ways[0]?.[0] === time && ways[0][1] === -1)
					? undefined
					: ways;
			// (its own filters are asked of the ledger; a comparison, or what only its rows hold, as `where` is)
			const { own: keys, itself } = LEDGERS[root],
				compared = Object.fromEntries(
					Object.entries(flat).filter(
						([key, value]) =>
							isObj(value) || key === 'status' || !(keys.has(key) || itself.has(key))
					)
				),
				held = conditions(root, { ...(isObj(where) ? where : {}), ...compared });
			if (typeof held === 'string') return err(held);
			const tests = [...held.tests],
				rest = Object.fromEntries(
					Object.entries(flat).filter(([key]) => !Object.hasOwn(compared, key))
				),
				words = typeof search === 'string' && search.trim() !== '' ? search.trim() : undefined;
			if (words !== undefined && text === undefined) tests.push((row) => tells(row, words));
			const own: Row = {
				...rest,
				...held.own,
				...(text === undefined || words === undefined ? {} : { [text]: words })
			};
			if (tests.length === 0 && sorted === undefined && totals === undefined)
				return yield* read(own);
			const { limit: most, after: from, ...filters } = own,
				limit =
					totals !== undefined ? Number.POSITIVE_INFINITY : typeof most === 'number' ? most : 50,
				rows: Row[] = [];
			let after: Json | undefined = from,
				looked = 0,
				back: Json = null;
			for (let pages = 0; pages < (totals === undefined ? PAGES : COUNTED); pages++) {
				const answer = yield* read({
					...filters,
					...(page === undefined ? {} : { limit: page }),
					...(after === undefined ? {} : { after })
				});
				if (
					!('result' in answer) ||
					!isObj(answer.result) ||
					jobFailed(answer.result) !== undefined
				)
					return answer;
				const { rows: found, next } = answer.result,
					each = isList(found) ? found.filter(isObj) : [];
				looked += each.length;
				back = each.at(-1)?.[time] ?? back;
				rows.push(...each.filter((row) => tests.every((test) => test(row))));
				after = next ?? undefined;
				if (after === undefined || rows.length >= limit) break;
			}
			const all = after === undefined;
			if (sorted !== undefined)
				rows.sort((a, b) =>
					sorted.reduce(
						(so, [field, way]) => (so === 0 ? way * order(a[field] ?? null, b[field] ?? null) : so),
						0
					)
				);
			return {
				result:
					totals === undefined
						? { rows: rows.slice(0, limit), total: all ? rows.length : null, next: null }
						: totals(rows),
				...(all
					? {}
					: {
							notes: [
								`${root}: ${totals === undefined ? 'found' : 'counted'} among its newest ${looked} rows, back to ${String(back)}. It has older ones: say since and until to look at those`
							]
						})
			};
		});
