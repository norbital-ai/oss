// A refused script's type errors, said by what the call takes where each stands: the compiler's own words are its types
// spelled out, which neither name the mistake nor show what to write instead.
import {
	Port,
	type PortFailure,
	type ScriptDiagnostic,
	type TypingPort
} from '@norbital-ai/host-api';
import { Effect } from 'effect';
import type { InputType } from './code-mode-scope.ts';

/** The declarations a script is checked under, and the type one call takes there (`inputType`). */
export type CallTypes = {
	readonly scopeDts: string;
	readonly fallbackNames?: string;
	readonly inputOf: (path: string) => InputType | undefined;
	/**
	 * What a read offers at a model or a relation path below it, in the first output held or the one named, and of its
	 * fields those a total of its root may take; `undefined` for any other.
	 */
	readonly layerOf: (path: string, output?: string) =>
		| {
				readonly fields: readonly string[];
				readonly joins: readonly string[];
				readonly totals: readonly string[];
		  }
		| undefined;
	/** What a write (`orders.update`) cannot do without, and what it never sets though a read shows it. */
	readonly limitsOf: (callable: string) => { readonly needs: readonly string[]; readonly never: readonly string[] };
};
/** Said for this many errors of one script: past them the first ones explain the rest. */
const EXPLAINED = 4;
/** Past this an error shows the start, and names the look-up that shows the rest. */
const TAKES_CHARS = 1_200;

const READS = 'tools.read.';
const ACTS = 'tools.act.';
/** The call an error is in as `describe_workspace` names it, and the keys below that call's own input. */
const callOf = (
	{ at = [], names }: ScriptDiagnostic,
	layerOf: CallTypes['layerOf']
): { readonly call: string; readonly under: readonly string[] } => {
	const [tool = '', ...keys] = at;
	switch (tool) {
		case 'read': {
			// a relation nested in a request is a read of its own path
			let [, path = '', ...under] = keys;
			for (
				let [next] = under;
				next !== undefined && layerOf(path)?.joins.includes(next);
				[next] = under
			) {
				path = `${path}.${next}`;
				under = under.slice(1);
			}
			return { call: `${READS}${path}`, under };
		}
		case 'act':
			return { call: `${ACTS}${keys[1] ?? ''}`, under: keys.slice(2) };
		case 'run':
			return { call: `tools.run.${names?.[0] ?? ''}`, under: keys };
		default:
			return { call: `tools.${tool}`, under: keys };
	}
};
/** The type the compiler says was given, where it wrote it whole. */
const givenIn = (message: string) =>
	/^Type '([^']+)' is not assignable to type /.exec(message)?.[1];

/** What a layer of a read holds, said where a key names none of it. */
const joined = (joins: readonly string[]) =>
	`It joins ${joins.join(', ') || 'nothing'} and takes fields, where, order_by, limit, search and aggregate { count, sum, avg, min, max, by }. A link it does not join is only an id: read that model by it. A model with one link to it joins as a list, by that model's own name.`;

/** A field a joined record or a named output does not offer (what a model offers by default is on its card). */
const NOT_OFFERED = /^'[^']+' is no field of ((\S+?)(?: \(output '([^']+)'\))?) you may read\.$/;
/** A name a total cannot be grouped by, of a link. */
const NOT_GROUPED = /^'([^'.]+)\.([^'.]+)' is no field of (\S+) you may group by/;
/** A total or a grouping by `<link>.<field>` that link does not offer to the read at `path`. */
const linkOffers = (path: string, link: string, field: string, layerOf: CallTypes['layerOf']): string | undefined => {
	const offered = layerOf(`${path}.${link}`)?.totals;
	return offered === undefined || offered.includes(field)
		? undefined
		: `'${link}.${field}' is no field a total takes. ${link} offers it only ${offered.join(', ')}.`;
};
/** The first wrong field of each joined record and named output, with the fields it does offer. */
const sayWhatIsOffered = (
	found: readonly ScriptDiagnostic[],
	layerOf: CallTypes['layerOf']
): readonly ScriptDiagnostic[] => {
	const told = new Set<string>();
	return found.map((error) => {
		const [, link, field = '', model = ''] = NOT_GROUPED.exec(error.message) ?? [],
			grouped = link === undefined ? undefined : linkOffers(model, link, field, layerOf);
		if (grouped !== undefined) return { ...error, message: grouped };
		const [, at = '', path = '', output] = NOT_OFFERED.exec(error.message) ?? [],
			layer =
				told.has(at) || (output === undefined && !path.includes('.'))
					? undefined
					: layerOf(path, output);
		if (layer === undefined) return error;
		told.add(at);
		return {
			...error,
			message: `${error.message} There it offers only ${layer.fields.join(', ')}.`
		};
	});
};

/** A total by `<link>.<field>` the link does not offer: its type is only a pattern, which this fits. */
const sayWhatLinkOffers = (message: string, call: string, layerOf: CallTypes['layerOf']) => {
	for (const [, link = '', field = ''] of (givenIn(message) ?? '').matchAll(/"([^".]+)\.([^".]+)"/g)) {
		const offered = linkOffers(call.slice(READS.length), link, field, layerOf);
		if (offered !== undefined) return offered;
	}
	return undefined;
};

export const sayWhatFits = Effect.fnUntraced(function* (
	refused: readonly ScriptDiagnostic[],
	typing: TypingPort,
	{ inputOf, layerOf, limitsOf, scopeDts: preamble, ...names }: CallTypes
): Effect.fn.Return<readonly ScriptDiagnostic[], PortFailure> {
	const found = sayWhatIsOffered(refused, layerOf);
	const asked = found
		.filter(({ at }) => at !== undefined)
		.slice(0, EXPLAINED)
		.flatMap((error) => {
			const { call, under } = callOf(error, layerOf),
				input = inputOf(call);
			return input === undefined ? [] : [{ error, call, under, input }];
		});
	if (asked.length === 0) return found;
	const here = (input: string, keys: readonly string[]) =>
		`import('@norbital-ai/fuselage').CodeModeAt<${input}, ${JSON.stringify(keys)}>`;
	const answers = yield* Port.attempt('typing', (signal) =>
		typing.describe_types(
			{
				preamble,
				...names,
				expressions: asked.flatMap(({ error, under, input }) => [
					here(input.shown, under),
					here(input.shown, under.slice(0, -1)),
					`[${givenIn(error.message) ?? 'unknown'}] extends [${here(input.exact, under)}] ? 'fits' : 'other'`
				])
			},
			signal
		)
	);
	const shown = (at: number) => {
		const answer = answers[at];
		return answer?.ok === true && answer.type !== 'never' ? answer.type : undefined;
	};
	const said = new Map<ScriptDiagnostic, readonly ScriptDiagnostic[]>();
	for (const [n, { error, call, under }] of asked.entries()) {
		const takes = shown(n * 3),
			around = takes ?? shown(n * 3 + 1),
			key = under.at(-1),
			above = [call, ...under.slice(0, -1)].join('.'),
			joins =
				takes === undefined && call.startsWith(READS)
					? layerOf(above.slice(READS.length))?.joins
					: undefined;
		if (key !== undefined && joins !== undefined) {
			said.set(error, [{ ...error, message: `${above} has no '${key}'. ${joined(joins)}` }]);
			continue;
		}
		const offered =
			call.startsWith(READS) && under.includes('aggregate')
				? sayWhatLinkOffers(error.message, call, layerOf)
				: undefined;
		if (offered !== undefined) {
			said.set(error, [{ ...error, message: offered }]);
			continue;
		}
		if (around === undefined || key === undefined) continue;
		// one wrong key makes the compiler refuse those beside it too: only the wrong one is said
		if (shown(n * 3 + 2) === '"fits"') {
			said.set(error, []);
			continue;
		}
		// (what a read shows of the model itself, which this write leaves to the workspace)
		const unset =
			takes === undefined && call.startsWith(ACTS) && (under.length === 1 || (under.length === 2 && under[0] === 'set'))
				? limitsOf(call.slice(ACTS.length)).never.find((field) => field.split(' ')[0] === key)
				: undefined;
		const { names: used, ...one } = error,
			whole = around.length <= TAKES_CHARS,
			type = whole
				? around
				: `${around.slice(0, TAKES_CHARS)}… (all of it: describe_workspace { names: [${JSON.stringify(call)}] })`,
			message =
				takes === undefined ? `${unset === undefined ? `${above} has no '${key}'.` : `${call} never sets ${unset}: leave it out, and say so if you were asked for it.`} It takes ${type}` : `${key} takes ${type}${givenIn(error.message) === 'null' ? ', and is never empty' : ''}`;
		// (the names bring their cards, which a whole answer leaves nothing for)
		said.set(error, [{ ...one, message, ...(whole || used === undefined ? {} : { names: used }) }]);
	}
	const kept = found.flatMap((error) => said.get(error) ?? [error]);
	return kept.length === 0 ? found : kept;
});
