// A tool call as the engine compares it: when two are the same, and which an earlier answer allows.
import { sha256_hex } from '@norbital-ai/store';
import type { Json } from '../../decl/values.ts';
import type { Authority } from '../contracts.ts';
import { expandPermissionScope } from './permission-scope.ts';
import { isList, isObj } from './json.ts';
import type { MessageRow } from './schema.ts';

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
