// What a request's first script would otherwise only find out (`briefing`): of a model, how it joins, what its writes take
// and what its rows hold, as this caller reads them (how many, the values of their states and options, the days they span
// and one row); the workspace's settings as they stand; a skill's text.
import { Effect } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { exposed } from '../../access/authority.ts';
import type { Authority } from '../../contracts.ts';
import { layered, type EngineManifest } from '../../manifest.ts';
import { isList, isObj } from '../json.ts';
import { clip } from '../schema.ts';
import { modelDetail, said } from './catalogue.ts';
import { settingsNow, skillText } from './describe.ts';
import { readOutputs } from './helpers.ts';
import { labelledBy, labelOf } from './labels.ts';
import type { readTool } from './read.ts';
import type { ReadToolContext, ToolContext } from './types.ts';

/** The kinds of catalogue key a briefing tells. */
export const MODEL = 'model:',
	SKILL = 'skill:',
	SETTINGS = 'native:settings';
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
	readonly output: string;
	/** Its states and options, and the fields that hold a day or an instant. */
	readonly options: readonly string[];
	readonly days: readonly string[];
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
	model === 'sys_user' && a.actor.kind === 'member' && readOutputs(m, a, model).includes('personal')
		? { called: 'yours', node: { output: 'personal', where: { id: { eq: a.actor.id } } } }
		: {
				called: 'newest',
				node: {
					fields: fields.filter((field) => !STAMPS.has(field) || field === 'revision'),
					limit: 1,
					...(fields.includes('created_at') ? { order_by: { created_at: 'desc' } } : {})
				}
			};

const askedOf = (m: EngineManifest, a: Authority, model: string, output: string): Asked => {
	const spec = layered(m).models[model]?.fields ?? {},
		fields = exposed(m, model, model, model, output),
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
		output,
		options: of('state', 'enum', 'currency'),
		days: [...of('date', 'instant'), ...fields.filter((field) => field === 'created_at')],
		row: rowOf(
			m,
			a,
			model,
			fields.filter((field) => !LONG.has(spec[field]?.kind ?? ''))
		)
	};
};

const pageOf = (answer: Json | undefined, model: string): { readonly [key: string]: Json } => {
	const page = isObj(answer) ? answer[model] : undefined;
	return isObj(page) ? page : {};
};
const rowsOf = (answer: Json | undefined, model: string): readonly Json[] => {
	const { rows } = pageOf(answer, model);
	return isList(rows) ? rows : [];
};

/** `kind: invoice 14205, receipt 6001`, the commonest first. */
const valuesLine = (field: string, rows: readonly Json[]): string => {
	const counted = rows
		.flatMap((row) =>
			isObj(row) && isObj(row['key']) ? [[row['key'][field], Number(row['count'])] as const] : []
		)
		.toSorted((a, b) => b[1] - a[1]);
	const told = counted
		.slice(0, VALUES)
		.map(([value, count]) => `${value === null ? '(none)' : String(value)} ${count}`);
	return `${field}: ${told.join(', ')}${counted.length > VALUES ? ', …' : ''}`;
};
const spanLine = (field: string, totals: { readonly [key: string]: Json }): readonly string[] => {
	const at = (end: 'min' | 'max') => {
		const ends = totals[end];
		return isObj(ends) ? ends[field] : undefined;
	};
	const [from, to] = [at('min'), at('max')];
	return typeof from === 'string' && typeof to === 'string' ? [`${field}: ${from} to ${to}`] : [];
};
/** A row without what it leaves empty. */
const filled = (row: Json | undefined): string =>
	isObj(row)
		? clip(
				Object.fromEntries(
					Object.entries(row).filter(([, value]) => value !== null && value !== '')
				),
				ROW_CHARS
			)
		: '';

/** Each model's facts, a line each; a model with no rows says only that. */
const rowFacts = Effect.fn('AgentTool.rowFacts')(function* (
	{ engine: { manifest }, authority }: ReadToolContext,
	read: ReturnType<typeof readTool>,
	models: readonly string[]
) {
	const asked = models.flatMap((model) => {
		const [output] = readOutputs(manifest, authority, model);
		return output === undefined ? [] : [askedOf(manifest, authority, model, output)];
	});
	if (read === undefined || asked.length === 0) return new Map<string, readonly string[]>();
	const answerOf = (
		of: readonly Asked[],
		node: (one: Asked) => { readonly [key: string]: Json }
	) =>
		of.length === 0
			? Effect.succeed(undefined)
			: read
					.run({
						request: Object.fromEntries(
							of.map((one) => [one.model, { output: one.output, ...node(one) }])
						)
					})
					.pipe(Effect.map((answer) => ('result' in answer ? answer.result : undefined)));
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
	return new Map(
		asked.map(({ model, options, days, row }): readonly [string, readonly string[]] => {
			const total = pageOf(totals, model),
				count = Number(total['count'] ?? 0);
			if (count === 0) return [model, ['no rows']];
			return [
				model,
				[
					`${count} ${count === 1 ? 'row' : 'rows'}`,
					...options.map((field, at) => valuesLine(field, rowsOf(counts[at], model))),
					...days.flatMap((field) => spanLine(field, total)),
					`${row.called}: ${filled(rowsOf(one, model)[0])}`
				]
			];
		})
	);
});

/** The rows a write of `models` may link to, by label and id: `customers: Company A 019b…, Company B 019b…`. */
const linkRows = Effect.fn('AgentTool.linkRows')(function* (
	{ engine: { manifest }, authority }: ReadToolContext,
	read: ReturnType<typeof readTool>,
	models: readonly string[]
) {
	const targets = Object.entries(layered(manifest).relationships)
		.filter(([link]) => models.includes(link.slice(0, link.indexOf('.'))))
		.flatMap(([, { to }]) => to);
	const asked = [...new Set(targets)].flatMap(
		(model) => labelledBy(manifest, authority, model) ?? []
	);
	if (read === undefined || asked.length === 0) return [];
	const answer = yield* read.run({
		request: Object.fromEntries(
			asked.map(({ model, output, fields }) => [model, { output, fields, limit: LISTED }])
		)
	});
	const result = 'result' in answer ? answer.result : undefined;
	const lines = asked.flatMap((one) => {
		const rows = rowsOf(result, one.model).filter(isObj),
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

/** What the catalogue's line of each of these keys leaves out. `changes`: the request writes, so a model tells its writes too. */
export const briefing = Effect.fn('AgentTool.briefing')(function* (
	x: ToolContext,
	read: ReturnType<typeof readTool>,
	keys: readonly string[],
	changes: boolean
) {
	const { [MODEL]: models = [], [SKILL]: named = [] } = Object.groupBy(keys, (key) =>
			key.slice(0, key.indexOf(':') + 1)
		),
		nameOf = (key: string) => key.slice(key.indexOf(':') + 1),
		facts = yield* rowFacts(x, read, models.map(nameOf)),
		links = changes ? yield* linkRows(x, read, models.map(nameOf)) : [];
	return [
		...models
			.map(nameOf)
			.flatMap((model) => [
				`${model}: ${aboutModel(x.engine.manifest, model)}${(facts.get(model) ?? ['not yours to read']).join('\n  ')}`,
				...modelDetail(x.engine.manifest, x.authority, model, changes)
			]),
		...links,
		...(keys.includes(SETTINGS) ? yield* settingsNow(x.engine.db) : []),
		...named.map(nameOf).flatMap((name) => {
			const skill = x.skills[name];
			return skill === undefined ? [] : [`\n[Skill ${name}]`, skillText(skill)];
		})
	];
});
