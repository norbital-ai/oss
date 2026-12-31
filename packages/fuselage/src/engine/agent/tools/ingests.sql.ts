// The statements of a conversation's ingests (`ingests.ts`), each built whole from its inputs and described against the
// schema by `ingests.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { type Commit, capturePiece } from '../../db/captured.ts';
import { Chain } from '../../write/sql.ts';

/** A conversation's outputs. */
export const outputsSql = (conversation: string): Sql => ({
	text: 'SELECT outputs FROM sys_conversation WHERE id = $1',
	params: [conversation]
});

/** Changes the entry of `output`: its own fields by `patch`, its ingest's by `state`. */
export const patchIngestCommit = (
	conversation: string,
	output: string,
	patch: Json,
	state: Json
): Commit => {
	const chain = new Chain();
	capturePiece(
		chain,
		'patched',
		'sys_conversation',
		`UPDATE sys_conversation SET outputs = (SELECT jsonb_agg(CASE WHEN e->'ingest'->>'output' = ${chain.p(output)}
			THEN (e || ${chain.p(JSON.stringify(patch))}::jsonb) || jsonb_build_object('ingest', (e->'ingest') || ${chain.p(JSON.stringify(state))}::jsonb) ELSE e END ORDER BY n)
			FROM jsonb_array_elements(outputs) WITH ORDINALITY AS t(e, n)) WHERE id = ${chain.p(conversation)}`
	);
	return { chain, select: '' };
};

/** Adds the entry of an ingest that starts, under the conversation's next output name. */
export const addIngestCommit = (conversation: string, entry: Json, state: Json): Commit => {
	const chain = new Chain();
	capturePiece(
		chain,
		'added',
		'sys_conversation',
		`UPDATE sys_conversation SET outputs = outputs || jsonb_build_array(${chain.p(JSON.stringify(entry))}::jsonb || jsonb_build_object('ingest',
			${chain.p(JSON.stringify(state))}::jsonb || jsonb_build_object('output', 'o' || (1 + (SELECT count(*) FROM jsonb_array_elements(outputs) e WHERE e ? 'ingest')))))
			WHERE id = ${chain.p(conversation)}`,
		{ returning: (_before, after) => `${after}.outputs->-1->'ingest'->>'output' AS output` }
	);
	return { chain, select: '(SELECT output FROM added) AS output' };
};
