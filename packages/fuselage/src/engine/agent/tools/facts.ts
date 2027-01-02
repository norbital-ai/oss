// What a request's first script would otherwise only find out (`briefing`): of a model, how it joins, what its writes take
// and what its rows hold, as this caller reads them (how many, the values of their states and options, the days they span
// and one row); the workspace's settings as they stand; a skill's text.
import { isJsonList, isJsonObject } from '@norbital-ai/store';
import { Effect } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { exposed } from '../../access/authority.ts';
import type { Authority, Bindings } from '../../contracts.ts';
import { layered, type EngineManifest } from '../../manifest.ts';
import { clip } from '../schema.ts';
import {
	joinedLinks,
	modelDetail,
	readFields,
	said,
	toldQueries,
	toldShapes
} from './catalogue.ts';
import { settingsLines, skillText } from './describe.ts';
import { readQueries } from './helpers.ts';
import { labelledBy, labelOf } from './labels.ts';
import { clientRead } from './read.ts';
import { shapesOf, type Declarations } from './shapes.ts';
import type { ReadToolContext, ToolContext } from './types.ts';
import { standings, waitingOn } from './under-approval.ts';

/** The kinds of catalogue key a briefing tells. */
export const MODEL = 'model:',
	SKILL = 'skill:',
	SETTINGS = 'native:settings',
	PART = 'ctx:';
/** The most fields of a kind told of one model, the most values told of one, and the most characters of its newest row. */
const FIELDS = 4,
	VALUES = 12,
	ROW_CHARS = 900,
	/** A model that links point to is told whole, by label and id, where it has no more rows than this. */
	LISTED = 25;
/** Kinds whose value is a document of its own, not something a filter names. */
const LONG: ReadonlySet<string> = new Set(['json', 'object', 'custom', 'file']);
/** Written by the engine on every row, so they tell nothing of this model. */
const STAMPS: ReadonlySet<string> = new Set([
	'id',
	'revision',
	'created_at',
	'updated_at',
	'created_by',
	'updated_by'
]);

type Asked = {
	readonly model: string;
	readonly query: string;
	/** Its states and options, and the fields that hold a day, an instant or a period. */
	readonly options: readonly string[];
	readonly days: readonly string[];
	readonly periods: readonly string[];
	/** The row it shows, and how the note calls it. */
	readonly row: {
		readonly called: 'yours' | 'newest';
		readonly node: { readonly [key: string]: Json };
	};
};

/** The one row told of a model, with the revision a change of it takes: the newest, or the person's own settings. */
const rowOf = (
	m: EngineManifest,
	a: Authority,
	model: string,
	fields: readonly string[]
): Asked['row'] =>
	model === 'sys_user' && a.actor.kind === 'member' && readQueries(m, a, model).includes('personal')
		? { called: 'yours', node: { query: 'personal', where: { id: { eq: a.actor.id } } } }
		: {
				called: 'newest',
				node: {
					fields: fields.filter((field) => !STAMPS.has(field) || field === 'revision'),
					limit: 1,
					...(fields.includes('created_at') ? { order_by: { created_at: 'desc' } } : {})
				}
			};

const askedOf = (m: EngineManifest, a: Authority, model: string, query: string): Asked => {
	const spec = layered(m).models[model]?.fields ?? {},
		fields = exposed(m, model, model, model, query),
		joined = joinedLinks(m, model, query),
		own = fields.filter((field) => !STAMPS.has(field)),
		of = (...kinds: readonly string[]) =>
			own
				.filter((field) => {
					const kind = spec[field];
					return (
						kind !== undefined &&
						kinds.includes(kind.kind) &&
						!('many' in kind && kind.many === true)
					);
				})
				.slice(0, FIELDS);
	return {
		model,
		query,
		options: of('state', 'enum', 'currency'),
		days: [...of('date', 'instant', 'period'), ...fields.filter((field) => field === 'created_at')],
		periods: of('period'),
		row: rowOf(
			m,
			a,
			model,
			// (a link the query joins is a row there: its bare id here would say otherwise)
			fields.filter((field) => !LONG.has(spec[field]?.kind ?? '') && !joined.has(field))
		)
	};
};

const pageOf = (answer: Json | undefined, model: string): { readonly [key: string]: Json } => {
	const page = isJsonObject(answer) ? answer[model] : undefined;
	return isJsonObject(page) ? page : {};
};
const rowsOf = (answer: Json | undefined, model: string): readonly Json[] => {
	const { rows } = pageOf(answer, model);
	return isJsonList(rows) ? rows : [];
};

/** `kind: invoice 14205, receipt 6001`, the commonest first. */
const valuesLine = (field: string, rows: readonly Json[]): string => {
	const counted = rows
		.flatMap((row) =>
			isJsonObject(row) && isJsonObject(row['key'])
				? [[row['key'][field], Number(row['count'])] as const]
				: []
		)
		.toSorted((a, b) => b[1] - a[1]);
	const told = counted
		.slice(0, VALUES)
		.map(([value, count]) => `${value === null ? '(none)' : String(value)} ${count}`);
	return `${field}: ${told.join(', ')}${counted.length > VALUES ? ', …' : ''}`;
};
/** The days a field spans, a period by its starts, and whether the last of them is behind: a state read alone does not say so. */
const spanLine = (
	field: string,
	totals: { readonly [key: string]: Json },
	{ now, today }: Bindings,
	period: boolean
): readonly string[] => {
	const at = (end: 'min' | 'max') => {
		const ends = totals[end];
		return isJsonObject(ends) ? ends[field] : undefined;
	};
	const [from, to] = [at('min'), at('max')];
	if (typeof from !== 'string' || typeof to !== 'string') return [];
	const behind = to.length === today.length ? to < today : Date.parse(to) < Date.parse(now);
	// (a period that began may still run)
	return [
		`${field}: ${period ? 'starts ' : ''}${from} to ${to}${!behind || STAMPS.has(field) ? '' : period ? ', none upcoming' : ', all past'}`
	];
};
/** A row without what it leaves empty. */
const filled = (row: Json | undefined): string =>
	isJsonObject(row)
		? clip(
				Object.fromEntries(
					Object.entries(row).filter(
						([, value]) =>
							value !== null &&
							value !== '' &&
							!(isJsonObject(value) && Object.keys(value).length === 0)
					)
				),
				ROW_CHARS
			)
		: '';

/** What a read of the briefing answers; a request stands without a briefing that could not be read. */
const told = (x: ReadToolContext, request: { readonly [model: string]: Json }) =>
	clientRead(x, 'view', [request]).pipe(
		Effect.tapCause(Effect.logWarning),
		Effect.orElseSucceed((): Json => null)
	);

/** Each model's facts, a line each; a model with no rows says only that. */
const rowFacts = Effect.fn('AgentTool.rowFacts')(function* (
	x: ToolContext,
	models: readonly string[]
) {
	const { engine, authority } = x,
		asked = models.flatMap((model) => {
			const [query] = readQueries(engine.manifest, authority, model);
			return query === undefined ? [] : [askedOf(engine.manifest, authority, model, query)];
		});
	if (asked.length === 0) return new Map<string, readonly string[]>();
	const answerOf = (
		of: readonly Asked[],
		node: (one: Asked) => { readonly [key: string]: Json }
	) =>
		of.length === 0
			? Effect.succeed(null)
			: told(
					x,
					Object.fromEntries(of.map((one) => [one.model, { query: one.query, ...node(one) }]))
				);
	const [totals, one, ...counts] = yield* Effect.all(
		[
			answerOf(asked, ({ days }) => ({
				aggregate: { count: true, ...(days.length === 0 ? {} : { min: days, max: days }) }
			})),
			answerOf(asked, ({ row }) => row.node),
			// a request names a model once, so each of its fields is a read of its own
			...Array.from({ length: FIELDS }, (_, at) =>
				answerOf(
					asked.filter(({ options }) => options[at] !== undefined),
					({ options }) => ({ aggregate: { count: true, by: options.slice(at, at + 1) } })
				)
			)
		],
		{ concurrency: 'unbounded' }
	);
	const held = yield* standings(
		x,
		asked.flatMap(({ model }) => waitingOn(rowsOf(one, model)[0]) ?? [])
	).pipe(
		Effect.tapCause(Effect.logWarning),
		Effect.orElseSucceed(() => new Map<string, string>())
	);
	return new Map(
		asked.map(({ model, options, days, periods, row }): readonly [string, readonly string[]] => {
			const total = pageOf(totals, model),
				count = Number(total['count'] ?? 0);
			if (count === 0) return [model, ['empty, 0 rows: no need to read it']];
			const [shown] = rowsOf(one, model),
				waits = held.get(waitingOn(shown) ?? '');
			return [
				model,
				[
					`${count} ${count === 1 ? 'row' : 'rows'}`,
					...options.map((field, at) => valuesLine(field, rowsOf(counts[at], model))),
					...days.flatMap((field) => spanLine(field, total, x.bindings, periods.includes(field))),
					`${row.called}: ${filled(shown)}`,
					...(waits === undefined ? [] : [waits])
				]
			];
		})
	);
});

/** The rows a write of `models` may link to, by label and id: `customers: Company A 019b…, Company B 019b…`. */
const linkRows = Effect.fn('AgentTool.linkRows')(function* (
	x: ReadToolContext,
	models: readonly string[]
) {
	const { engine, authority } = x,
		targets = Object.entries(layered(engine.manifest).relationships)
			.filter(([link]) => models.includes(link.slice(0, link.indexOf('.'))))
			.flatMap(([, { to }]) => to),
		asked = [...new Set(targets)].flatMap(
			(model) => labelledBy(engine.manifest, authority, model) ?? []
		);
	if (asked.length === 0) return [];
	const result = yield* told(
		x,
		Object.fromEntries(
			asked.map(({ model, query, fields }) => [model, { query, fields, limit: LISTED }])
		)
	);
	const lines = asked.flatMap((one) => {
		const rows = rowsOf(result, one.model).filter(isJsonObject),
			total = Number(pageOf(result, one.model)['total'] ?? 0);
		if (total === 0) return [];
		return total > rows.length
			? [`  ${one.model}: ${total} rows, too many to list: read the one a name means`]
			: [`  ${one.model}: ${rows.map((row) => `${labelOf(one, row)} ${row['id']}`).join(', ')}`];
	});
	return lines.length === 0
		? []
		: ['What a link may point to, each row with its id, nothing to look up:', ...lines];
});

const aboutModel = (m: EngineManifest, model: string): string => {
	const key = m.models[model]?.description;
	return key === undefined ? '' : `${said(m, key)} `;
};

/** How one request reads these models, in their own names: the nearest pattern is the one a script copies. */
const howToRead = (
	m: EngineManifest,
	a: Authority,
	models: readonly string[]
): readonly string[] => {
	const reads = models.flatMap((model) =>
			toldQueries(m, a, model)
				.slice(0, 1)
				.map((query) => ({ model, query }))
		),
		[first] = reads;
	if (first === undefined) return [];
	const read = ({ model, query }: { readonly model: string; readonly query: string }) =>
			`ctx.query.${model}({ name: ${JSON.stringify(query)} })`,
		fields = layered(m).models[first.model]?.fields ?? {},
		kind = readFields(m, a, first.model).find((field) =>
			['enum', 'state'].includes(fields[field]?.kind ?? '')
		);
	return [
		`return await Promise.all([${reads.map((one) => read(one)).join(', ')}]); A figure: aggregate: { count: true } beside name.${kind === undefined ? '' : ` By group: aggregate: { count: true, by: [${JSON.stringify(kind)}] }.`}`
	];
};

/** What the catalogue's line of each of these keys leaves out. `changes`: the request writes, so a model tells its writes too. */
export const briefing = Effect.fn('AgentTool.briefing')(function* (
	x: ToolContext,
	declared: Declarations,
	keys: readonly string[],
	changes: boolean,
	part: (name: string) => string | undefined
) {
	const {
			[MODEL]: models = [],
			[SKILL]: named = [],
			[PART]: parts = []
		} = Object.groupBy(keys, (key) => key.slice(0, key.indexOf(':') + 1)),
		nameOf = (key: string) => key.slice(key.indexOf(':') + 1),
		asked = models.map(nameOf),
		{ manifest } = x.engine,
		[facts, links, shapes] = yield* Effect.all(
			[
				rowFacts(x, asked),
				changes ? linkRows(x, asked) : Effect.succeed([]),
				shapesOf(x.typeService, declared, changes ? toldShapes(manifest, x.authority, asked) : [])
			],
			{ concurrency: 'unbounded' }
		);
	return [
		...howToRead(manifest, x.authority, asked),
		...asked.flatMap((model) => [
			`${model}: ${aboutModel(manifest, model)}${(facts.get(model) ?? ['not yours to read']).join('\n  ')}`,
			...modelDetail(manifest, x.authority, model, changes, shapes)
		]),
		...links,
		...parts.flatMap((key) => part(nameOf(key)) ?? []),
		...(keys.includes(SETTINGS)
			? yield* settingsLines({ db: x.engine.db, signup: manifest.workspace.signup })
			: []),
		...named.map(nameOf).flatMap((name) => {
			const skill = x.skills[name];
			return skill === undefined ? [] : [`\n[Skill ${name}]`, skillText(skill)];
		})
	];
});
