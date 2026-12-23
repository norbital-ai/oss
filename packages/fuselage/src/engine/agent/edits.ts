// What a person changed in a held write's record form before approving it: which rows they may replace, and what then runs.
import { canonical } from '@norbital-ai/store';
import { Effect, Option, Result, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import type { ActEdits } from '../../protocol/schema.ts';
import { SYSTEM } from '../../system/index.ts';
import { parse_callable } from '../callables/parse.ts';
import type { EngineManifest } from '../manifest.ts';
import { isList, isObj } from './json.ts';
import { AgentRefusal } from './schema.ts';
import { withFiles } from './tools/act.ts';
import type { ToolContext } from './tools/types.ts';

type Call = { readonly name: string; readonly input: Json };

const updatedRow = Schema.decodeUnknownOption(
	Schema.Struct({
		target: Schema.Struct({ id: Schema.String, revision: Schema.optionalKey(Schema.Number) }),
		set: Schema.Record(Schema.String, Schema.Json)
	}),
	{ onExcessProperty: 'error' }
);

/** The rows a held write map gives each callable; none for a call that is no write map. */
const heldActs = ({ name, input }: Call): { readonly [callable: string]: Json } => {
	const acts = name === 'act' && isObj(input) ? input['acts'] : undefined;
	return isObj(acts) ? acts : {};
};

/** Why `row` may not replace what the held call gives `callable`; none, it may. */
const refusedEdit = (
	manifest: EngineManifest,
	held: Json | undefined,
	callable: string,
	row: Json
): string | undefined => {
	if (held === undefined) return `The held call does not write '${callable}'.`;
	const parsed = Result.getOrUndefined(parse_callable(callable, manifest));
	const single =
		parsed?._tag === 'Verb' &&
		(parsed.verb === 'create' || parsed.verb === 'update') &&
		!Object.hasOwn(SYSTEM.models, parsed.model) &&
		isList(held) &&
		held.length === 1;
	if (!single) return `'${callable}' is approved as it was written.`;
	if (parsed.verb === 'create') return undefined;
	const before = Option.getOrUndefined(updatedRow(held[0])),
		after = Option.getOrUndefined(updatedRow(row));
	return before !== undefined && before.target.id === after?.target.id
		? undefined
		: `An edit of '${callable}' changes the same record.`;
};

/** Refuses an edit of anything but the one row a held single create or update writes. */
export const checkEdits = Effect.fnUntraced(function* (
	manifest: EngineManifest,
	call: Call,
	edits: ActEdits
) {
	const acts = heldActs(call);
	for (const [callable, [row]] of Object.entries(edits)) {
		const held = Object.hasOwn(acts, callable) ? acts[callable] : undefined,
			message = refusedEdit(manifest, held, callable, row);
		if (message !== undefined) return yield* new AgentRefusal({ message });
	}
});

/** The held call with the person's rows in place of its own, filed as `act` files them so its one grant matches. */
export const editedCall = Effect.fnUntraced(function* <C extends Call>(
	x: ToolContext,
	call: C,
	edits: ActEdits
) {
	const rows: Record<string, Json> = {};
	for (const [callable, given] of Object.entries(edits))
		rows[callable] = yield* withFiles(x, callable, given);
	return isObj(call.input)
		? { ...call, input: { ...call.input, acts: { ...heldActs(call), ...rows } } }
		: call;
});

/** A row without the revision its form loaded, which is no change of the person's. */
const written = (row: Json): Json =>
	isObj(row) && isObj(row['target']) ? { ...row, target: row['target']['id'] ?? null } : row;
const sameRows = (a: Json | undefined, b: Json): boolean =>
	isList(a) && isList(b) && canonical(a.map(written)) === canonical(b.map(written));

/** The writes the person changed, as approved; none when the call ran as it was written. */
export const changedActs = (held: Call, ran: Call): Readonly<Record<string, Json>> | undefined => {
	const before = heldActs(held),
		changed = Object.entries(heldActs(ran)).filter(
			([callable, rows]) => !sameRows(before[callable], rows)
		);
	return changed.length === 0 ? undefined : Object.fromEntries(changed);
};
