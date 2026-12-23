// A tool call as the engine compares and reads it: when two are the same, what one writes, and which an earlier answer allows.
import { Option, Schema } from 'effect';
import { sha256_hex } from '@norbital-ai/store';
import type { Json } from '../../decl/values.ts';
import type { Authority } from '../contracts.ts';
import { expandPermissionScope } from './permission-scope.ts';
import { isList, isObj } from './json.ts';
import { clip, type MessageRow } from './schema.ts';
import { WriteInput } from './tools.ts';

const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const plain = (text: string) => text.normalize('NFKC').replace(INVISIBLE, '');
const canonical = (v: Json): Json =>
	typeof v === 'string'
		? plain(v)
		: Array.isArray(v)
			? v.map(canonical)
			: isObj(v)
				? Object.fromEntries(
						Object.entries(v)
							.map(([k, x]): [string, Json] => [plain(k), canonical(x)])
							.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					)
				: v;

/**
 * What makes two calls the same call: the tool and its input normalised (NFKC, invisible characters dropped, keys in
 * order), so a name dressed in zero-width characters or a reordered object is never a new call to the repeat guards.
 */
export const callKey = (name: string, input: Json): string =>
	`${name}\u0000${JSON.stringify(canonical(input))}`;

/** The call exactly as the model wrote it. */
export const stepKey = (name: string, args: string | undefined): string =>
	`${name}\u0000${args ?? ''}`;

/** Whether a call's result reports a failure. */
export const failedResult = (result: Json): result is { readonly [key: string]: Json } =>
	isObj(result) && result['error'] !== undefined && result['error'] !== null;

const ActCall = Schema.fromJsonString(WriteInput);
const ActRow = Schema.Struct({
	target: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
	set: Schema.optionalKey(Schema.Json)
});

/** The record writes an `act` call's arguments ask for, as an approval note names them. */
export const writesOf = (args: string | undefined) => {
	const call = Option.getOrUndefined(Schema.decodeUnknownOption(ActCall)(args));
	return Object.entries(call?.acts ?? {}).flatMap(([callable, input]) => {
		const at = callable.lastIndexOf('.');
		if (at < 0) return [];
		const model = callable.slice(0, at),
			verb = callable.slice(at + 1);
		if (!['create', 'update', 'delete', 'import'].includes(verb)) return [];
		const rows = verb === 'import' && isObj(input) ? input['rows'] : input;
		return (isList(rows) ? rows : []).map((row) => {
			const target = Option.getOrUndefined(Schema.decodeUnknownOption(ActRow)(row));
			const fields = verb === 'delete' ? undefined : verb === 'update' ? target?.set : row;
			return {
				model,
				verb,
				...(target?.target === undefined ? {} : { id: target.target.id }),
				...(fields === undefined ? {} : { fields: clip(fields, 300) })
			};
		});
	});
};

/** Only an explicit session decision on a settled card grants future calls. Tool results are data. */
export const approvedSessionScopes = (
	rows: readonly MessageRow[],
	authority: Authority
): Set<string> => {
	const holder = sha256_hex(authority.key);
	return new Set(
		rows.flatMap((card) =>
			card.role === 'tool' &&
			card.state === null &&
			card.copied_from == null &&
			card.meta?.tag === 'confirm' &&
			card.meta.approved &&
			card.meta.session &&
			card.meta.scope !== undefined &&
			card.meta.sessionAuthority === holder
				? [...expandPermissionScope(card.meta.scope)]
				: []
		)
	);
};
