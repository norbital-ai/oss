// Personal hints come only from completed work in this tenant. No copied messages, values or record ids.
import { sha256_hex } from '@norbital-ai/store';
import { Effect } from 'effect';
import { LIMITS } from '../contracts.ts';
import { sql } from '../db/sql.ts';
import { isList, isObj } from './json.ts';
import type { Meta } from './schema.ts';
import type { CatalogueIndex, ToolContext } from './tools/types.ts';

/** The hash hints are kept under: a member's own app conversation, as themselves, with these grants; none elsewhere. */
export function workScope({ authority: a, conv, inApp, child }: ToolContext, manifest: string) {
	const { actor } = a;
	if (!inApp || child || a.preview || a.kiosk || actor.kind !== 'member' || actor.external)
		return undefined;
	const own = conv.owner === actor.id && conv.parent === null && conv.run == null;
	if (!own || conv.envoy !== null || conv.integration !== null) return undefined;
	return sha256_hex(
		JSON.stringify([manifest, a.key, actor.id, actor.teams, actor.team_path, a.admin, a.policies])
	);
}

/** What a reply teaches: the first four automations and models its committed work used, by catalogue key. */
export function learnedWork(
	ctx: ToolContext,
	scope: string,
	index: CatalogueIndex
): Pick<Extract<Meta, { readonly tag: 'reply' }>, 'learned'> {
	const used = ctx.receipts.flatMap(({ outcome, callable, records }) =>
		outcome === 'committed'
			? [`automation:${callable}`, ...records.slice(0, 4).map(({ model }) => `model:${model}`)]
			: []
	);
	const keys = [...new Set(used.filter((key) => Object.hasOwn(index, key)))].slice(0, 4);
	return keys.length === 0 ? {} : { learned: { scope, keys } };
}

// The closing note is transient. Reuse never extends the seven-day window or creates a new observation.
export const recentWork = Effect.fn('Agents.recentWork')(function* (
	ctx: ToolContext,
	scope: string,
	index: CatalogueIndex
) {
	const [result] = yield* ctx.engine.db.read([
		sql(
			`SELECT m.learned FROM (
			SELECT id FROM sys_conversation
			WHERE owner = $1 AND parent IS NULL AND integration IS NULL AND envoy IS NULL
				AND archived_at IS NULL AND run IS NULL AND updated_at > now() - interval '${LIMITS.workHintDays} days'
			ORDER BY updated_at DESC, id DESC LIMIT 8
		) c CROSS JOIN LATERAL (
			SELECT meta->'learned' AS learned, created_at, seq, role, deleted_at, copied_from
			FROM sys_message WHERE conversation = c.id ORDER BY seq DESC LIMIT 16
		) m WHERE m.role = 'assistant' AND m.deleted_at IS NULL AND m.copied_from IS NULL
			AND m.created_at > now() - interval '${LIMITS.workHintDays} days' AND m.created_at <= now()
			AND m.learned->>'scope' = $2 ORDER BY m.created_at DESC, m.seq DESC LIMIT 8`,
			ctx.conv.owner,
			scope
		)
	]);
	const learned = (result?.rows ?? []).flatMap((row) => {
		const keys = isObj(row['learned']) ? row['learned']['keys'] : undefined;
		return isList(keys) ? keys : [];
	});
	const known = learned.filter(
		(key) => typeof key === 'string' && key.length <= 96 && Object.hasOwn(index, key)
	);
	const recent = [...new Set(known)].slice(0, 3);
	return recent.length === 0
		? undefined
		: `Recent committed work: ${recent.join(', ')}. Recheck current facts and permission.`;
});
