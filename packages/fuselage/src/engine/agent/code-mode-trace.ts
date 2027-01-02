// What a step's trace keeps of each call a script made: a clip of its arguments, how long it took and what came of it.
import { isJsonList, isJsonObject } from '@norbital-ai/store';
import type { Json } from '../../decl/values.ts';
import type { ScriptTraceEntry } from '../../protocol/schema.ts';
import { given } from './json.ts';

const ARGS_CHARS = 400;
/** A call's arguments, clipped; an empty input shows none. */
const argsOf = (input: Json): string | undefined => {
	const raw = JSON.stringify(input);
	if (raw === '{}' || raw === 'null') return undefined;
	return raw.length > ARGS_CHARS ? `${raw.slice(0, ARGS_CHARS)}…` : raw;
};

type Fields = { readonly [field: string]: Json };
const textIn = (value: Json | undefined) => (typeof value === 'string' ? value : undefined);
const plural = (count: number, one: string) => `${one}${count === 1 ? '' : 's'}`;
/** `what`, and how many `units` it holds when that is told. */
const counted = (what: Json | undefined, count: Json | undefined, units: string) =>
	typeof what === 'string' && typeof count === 'number'
		? `${what} (${count} ${units})`
		: textIn(what);
/** What a tool's result says was done, by tool: counted from the result itself, never a script's own account. */
const RESULT: { readonly [tool: string]: (result: Fields, input: Json) => string | undefined } = {
	query: ({ rows, total }, input) => {
		const model = isJsonObject(input) ? textIn(input['model']) : undefined;
		if (model === undefined) return undefined;
		// (one row of totals is no page)
		if (!isJsonList(rows)) return `${model}: totals`;
		const of = typeof total === 'number' && total > rows.length ? ` of ${total}` : '';
		return `${model}: ${rows.length}${of} ${plural(rows.length, 'row')}`;
	},
	act: ({ kind, records }) => {
		const done = textIn(kind) ?? 'done';
		const written = (isJsonList(records) ? records : []).flatMap((record) =>
			isJsonObject(record) && typeof record['model'] === 'string' ? [record['model']] : []
		);
		const detail = [...Map.groupBy(written, (model) => model)].map(
			([model, all]) => `${all.length} ${model}`
		);
		return detail.length === 0 ? done : `${done} (${detail.join(', ')})`;
	},
	workspace_read: ({ path, lines }) => counted(path, lines, 'lines'),
	workspace_diagnose: ({ failing }) => {
		const errors = typeof failing === 'number' ? failing : 0;
		return `${errors} ${plural(errors, 'error')}`;
	},
	workspace_verify: ({ ok, specs }) =>
		typeof ok === 'boolean'
			? ok
				? counted('verified', specs, 'specs')
				: 'verification failed'
			: undefined
};
/** What a tool that only looks something up was asked for. */
const ASKED: { readonly [tool: string]: (input: Fields) => string | undefined } = {
	describe_workspace: ({ names }) =>
		(isJsonList(names) ? names : []).filter((name) => typeof name === 'string').join(', ') ||
		undefined,
	skill: ({ name }) => textIn(name)
};
const summaryOf = (tool: string, fields: Json, of: typeof RESULT, input: Json) =>
	isJsonObject(fields) && Object.hasOwn(of, tool) ? of[tool]?.(fields, input) : undefined;

/** The error a call's result reports, in the tool's own words. */
export const errorIn = (result: Json): string | undefined =>
	isJsonObject(result) ? textIn(result['error']) : undefined;
/** What a tool call came to, in a few words from its own input and result. */
export const summarizeCrossing = (tool: string, input: Json, result: Json): string | undefined =>
	errorIn(result)?.slice(0, 140) ??
	summaryOf(tool, result, RESULT, input) ??
	summaryOf(tool, input, ASKED, input);

/** The runs a call started (`output.ids` of its receipt), or its write queued (`runs` of what it left beside). */
export const runsIn = (result: Json, more: Json | undefined): readonly string[] | undefined => {
	const output =
			isJsonObject(result) && result['kind'] === 'committed' ? result['output'] : undefined,
		started = isJsonObject(output) ? output['ids'] : undefined,
		queued = isJsonObject(more) ? more['runs'] : undefined;
	const ids = [
		...(isJsonList(started) ? started : []),
		...(isJsonList(queued) ? queued : []).map((run) => (isJsonObject(run) ? run['id'] : undefined))
	].filter((id) => typeof id === 'string');
	return ids.length === 0 ? undefined : ids;
};

/** A call's entry, the next after those `before` it. */
export const crossing = (
	before: readonly ScriptTraceEntry[],
	call: { readonly name: string; readonly input: Json },
	came: {
		readonly ms: number;
		readonly ok: boolean;
		readonly summary: string | undefined;
		readonly runs: readonly string[] | undefined;
	}
): ScriptTraceEntry =>
	given({
		seq: before.length + 1,
		tool: call.name,
		args: argsOf(call.input),
		ms: Math.max(0, came.ms),
		ok: came.ok,
		summary: came.summary,
		runs: came.runs
	});
