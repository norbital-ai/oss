// Personal hints come only from completed work in this tenant. No copied messages, values or record ids.
import { sha256_hex } from '@norbital-ai/store';
import { Effect } from 'effect';
import { LIMITS } from '../contracts.ts';
import { sql } from '../db/sql.ts';
import { isObj } from './json.ts';
import type { CatalogueIndex, ToolContext } from './tools/types.ts';

export function workScope({ authority: a, conv, inApp, child }: ToolContext, manifest: string) {
	if (
		!inApp ||
		child ||
		a.preview ||
		a.kiosk ||
		a.actor.kind !== 'member' ||
		a.actor.external ||
		conv.owner !== a.actor.id ||
		conv.parent !== null ||
		conv.envoy !== null ||
		conv.integration !== null ||
		conv.run != null
	)
		return undefined;
	return sha256_hex(JSON.stringify([manifest, a.key, a.actor.id, a.actor.teams, a.actor.team_path, a.admin, a.policies]));
}

export function learnedWork(ctx: ToolContext, scope: string, index: CatalogueIndex) {
	const keys = new Set<string>();
	for (const receipt of ctx.receipts) {
		if (receipt.outcome !== 'committed') continue;
		const automation = 'automation:' + receipt.callable;
		if (Object.hasOwn(index, automation)) keys.add(automation);
		for (const { model } of receipt.records.slice(0, 4)) {
			if (Object.hasOwn(index, 'model:' + model)) keys.add('model:' + model);
		}
		if (keys.size >= 4) break;
	}
	return keys.size ? { learned: { scope, keys: [...keys].slice(0, 4) } } : {};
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
	const seen = new Set<string>();
	for (const row of result?.rows ?? []) {
		const learned = row['learned'];
		if (!isObj(learned) || !Array.isArray(learned['keys'])) continue;
		for (const key of learned['keys']) {
			if (typeof key === 'string' && key.length <= 96 && Object.hasOwn(index, key)) seen.add(key);
			if (seen.size === 3) break;
		}
		if (seen.size === 3) break;
	}
	return seen.size
		? 'Recent committed work: ' + [...seen].join(', ') + '. Recheck current facts and permission.'
		: undefined;
});
