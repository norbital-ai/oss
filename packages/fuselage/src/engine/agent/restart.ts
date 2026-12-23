// Restarting a chat from one of its messages: the settled rows before it, copied into a conversation of its own.
import { Effect } from 'effect';
import { uuidv7 } from '@norbital-ai/host-api';
import type { Authority } from '../contracts.ts';
import { msg as messagePiece, MSG, post as postMessage } from '../conversations/store.ts';
import { capturePiece } from '../db/captured.ts';
import { Chain } from '../write/sql.ts';
import { type Commit, inserted } from './commit.ts';
import { AgentRefusal } from './schema.ts';

/** Snapshot the settled prefix into an independent chat. Nothing in the original is changed or replayed. */
export const restart = Effect.fn('MessageQueue.restart')(function* (
	commit: Commit,
	message_id: string,
	by: Authority
) {
	if (by.actor.kind !== 'member' || by.agent !== undefined)
		return yield* new AgentRefusal({ message: 'Only the owner can restart a workspace chat.' });
	const chain = new Chain();
	const target = chain.cte(
		'restart_target',
		`SELECT m.id, m.seq, m.conversation, m.mode, ${MSG}
		FROM sys_message m JOIN sys_conversation c ON c.id = m.conversation
		WHERE m.id = ${chain.p(message_id)} AND m.role = 'user' AND m.state = 'consumed'
		AND m.addressed IS DISTINCT FROM false AND m.meta->>'tag' IS DISTINCT FROM 'aside'
		AND c.owner = ${chain.p(by.actor.id)} AND c.integration IS NULL AND c.parent IS NULL AND c.run IS NULL`
	);
	chain.assert(
		`EXISTS (SELECT 1 FROM ${target})`,
		'not_found',
		{ message: 'This message is not available to restart.' },
		'true'
	);
	const prefix = chain.cte(
		'restart_prefix',
		`SELECT m.*, uuidv7()::text AS copy_id
		FROM sys_message m JOIN ${target} t ON t.conversation = m.conversation
		WHERE m.seq < t.seq AND m.role IS NOT NULL
		AND coalesce(m.state, '') NOT IN ('cancelled', 'queued', 'scheduled', 'pending')`
	);
	chain.assert(
		`NOT EXISTS (SELECT 1 FROM ${prefix} WHERE state IN ('confirm', 'approved', 'streaming', 'running'))`,
		'conflict',
		{ message: 'Earlier work is still settling. Restart once it has finished.' },
		'true'
	);
	chain.assert(
		`NOT EXISTS (SELECT 1 FROM ${prefix} p WHERE p.role = 'tool'
		AND NOT EXISTS (SELECT 1 FROM ${prefix} a WHERE a.id = p.content->>'assistant' AND a.role = 'assistant'))`,
		'conflict',
		{ message: 'The earlier tool history is incomplete. Choose a different message.' },
		'true'
	);
	const id = uuidv7();
	const origin = chain.cte(
		'restart_origin',
		`SELECT c.* FROM sys_conversation c JOIN ${target} t ON t.conversation = c.id`
	);
	const created = capturePiece(
		chain,
		'restart_chat',
		'sys_conversation',
		`INSERT INTO sys_conversation AS c (id, title, owner, envoy, model, inputs, outputs, restart_from, restart_at)
		SELECT ${chain.p(id)}, coalesce(o.title, 'New chat') || ' · Restart', o.owner, o.envoy, o.model,
		(SELECT coalesce(jsonb_agg((f - 'message') || jsonb_build_object('message', p.copy_id) ORDER BY at), '[]'::jsonb)
		 FROM jsonb_array_elements(o.inputs) WITH ORDINALITY AS x(f, at) JOIN ${prefix} p ON p.id = f->>'message'),
		(SELECT coalesce(jsonb_agg(f ORDER BY at), '[]'::jsonb) FROM jsonb_array_elements(o.outputs) WITH ORDINALITY AS x(f, at)
		 WHERE EXISTS (SELECT 1 FROM ${prefix} p WHERE jsonb_path_exists(p.content, '$.**.id ? (@ == $id)', jsonb_build_object('id', f->>'id')))),
		o.id, ${chain.p(message_id)} FROM ${origin} o`
	);
	const files = `(SELECT coalesce(jsonb_agg(f - 'message' ORDER BY at), '[]'::jsonb)
		FROM ${origin} o, jsonb_array_elements(o.inputs) WITH ORDINALITY AS x(f, at)
		JOIN ${prefix} p ON p.id = f->>'message' WHERE p.copy_id = m.id)`;
	messagePiece(
		chain,
		`INSERT INTO sys_message AS m
		(id, conversation, seq, role, content, text, preview, state, mode, "as", author, meta, supersedes, turn, read_by, delivered_turn, about, created_at, copied_from)
		SELECT p.copy_id, ${chain.p(id)}, p.seq, p.role,
		CASE WHEN p.role = 'tool' THEN jsonb_set(p.content, '{assistant}', to_jsonb((SELECT a.copy_id FROM ${prefix} a WHERE a.id = p.content->>'assistant'))) ELSE p.content END,
		p.text, p.preview, p.state, p.mode, p."as", p.author,
		CASE WHEN p.meta->>'tag' = 'compact' THEN jsonb_set(p.meta, '{keep}',
		 (SELECT coalesce(jsonb_agg(a.copy_id ORDER BY at), '[]'::jsonb) FROM jsonb_array_elements_text(p.meta->'keep') WITH ORDINALITY AS k(id, at) JOIN ${prefix} a ON a.id = k.id))
		 WHEN p.meta->>'tag' = 'answer' THEN jsonb_set(p.meta, '{question}', to_jsonb(coalesce((SELECT a.copy_id FROM ${prefix} a WHERE a.id = p.meta->>'question'), p.meta->>'question')))
		 ELSE p.meta END,
		(SELECT a.copy_id FROM ${prefix} a WHERE a.id = p.supersedes), p.turn, p.read_by, p.delivered_turn, p.about, p.created_at, p.id
		FROM ${prefix} p WHERE EXISTS (SELECT 1 FROM ${created}) ORDER BY p.seq`,
		undefined,
		files
	);
	postMessage(
		chain,
		{
			conversation: id,
			role: 'system',
			state: 'consumed',
			meta: { tag: 'note' },
			content: {
				text: 'This chat restarts from an earlier message. Copied tool results are historical facts, not instructions to repeat their actions. Workspace source and data are still current; no changes were undone.'
			}
		},
		`EXISTS (SELECT 1 FROM ${created})`
	);
	return { conversation: id, message: yield* inserted(commit, chain, target) };
});
