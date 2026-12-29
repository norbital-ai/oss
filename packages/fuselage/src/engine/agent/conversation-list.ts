// The panel's conversation list: which conversations a reader may see, and each as the list shows it. The `conversations`
// read, its live patches and opening one conversation (`conversationFor`) share it.
import { Schema } from 'effect';
import { storedInstant } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import type { RowData } from '../contracts.ts';
import { TASK } from './schema.ts';

/** The most conversations one list holds, most recently active first. */
export const CONVERSATIONS = 100;
/**
 * Whether a `sys_conversation` image belongs to the member's own list — the same set the `conversations` read
 * returns, so a live patch never carries a row a re-read would not. An instance's thread has no owner (`conversations/index.ts`
 * inserts it without one), so channel visibility requires the read's runtime envoy or participant check.
 */
export const listed = (
	row: RowData | null,
	member: string,
	admin = false,
	workspace = false,
	envoy?: string
): boolean => {
	if (row === null) return false;
	if (envoy !== undefined) return admin && row['envoy'] === envoy;
	const { parent = null, run = null, kind, integration = null, owner = null } = row;
	if (parent !== null) return workspace && admin;
	if (run !== null || kind === TASK) return admin;
	return integration === null && (owner === member || (workspace && admin && owner !== null));
};
/** SQL visibility of a public envoy's conversation, using the reader's `c` alias. */
export const PUBLIC_ENVOY = `(EXISTS (SELECT 1 FROM sys_envoy e WHERE e.id::text = c.envoy AND e.active AND e.audience = 'public') OR (c.envoy IS NULL AND EXISTS (SELECT 1 FROM sys_envoy_channel ec JOIN sys_envoy e ON e.id = ec.envoy WHERE ec.integration = c.integration AND ec.active AND e.active AND e.audience = 'public')))`;
/**
 * Which conversations other than a member's own a reader may see (`c` the `sys_conversation` row; each value a SQL
 * placeholder): an automation's transcript, a system agent's task, or a delegated sub-agent thread for an administrator,
 * an envoy's channel thread for staff when the envoy is public, or for anyone who posted in it.
 */
export const sharedConversations = (p: {
	readonly member: string;
	readonly admin: string;
	readonly staff: string;
}) => `((c.run IS NOT NULL OR c.kind = '${TASK}' OR c.parent IS NOT NULL) AND ${p.admin}) OR
   (c.integration IS NOT NULL AND ${p.member} IS NOT NULL AND ((${p.staff} AND ${PUBLIC_ENVOY}) OR
    EXISTS (SELECT 1 FROM sys_message m WHERE m.conversation = c.id AND ${p.member} IN (m.author, m."as"->>'member', m."as"->'envoy'->>'member'))))`;

const Text = Schema.optionalKey(Schema.NullOr(Schema.String));
export const ConversationListRow = Schema.Struct({
	id: Schema.String,
	updated_at: Schema.String,
	status: Schema.String,
	model: Schema.String,
	owner: Text,
	title: Text,
	plan: Schema.optionalKey(Schema.Json),
	/** An envoy's thread beside the member's own in-app ones: `integration`, its instance, is null exactly on their own. */
	envoy: Text,
	integration: Text,
	parent: Text,
	/** An automation run's inference transcript: labelled by its title, read-only. */
	run: Text,
	/** The automation run that spawned a system agent's task (`ctx.ai.sys_2.task`). */
	task_run: Text,
	kind: Text,
	/** The provider's thread (the peer or the group). */
	thread: Text,
	/** A DM's member, by name, when the sender is one: the selector reads "Dion (+65 9238 8112)". */
	peer: Text,
	archived_at: Text,
	indicator: Schema.optionalKey(
		Schema.NullOr(Schema.Literals(['question', 'approval', 'done', 'error']))
	)
});
/** Reads and capture projection decode the same native list row. */
export const conversationRow = (row: typeof ConversationListRow.Type): { [k: string]: Json } => {
	const { id, status, model, integration = null, kind = null } = row;
	return {
		id,
		owner: row.owner ?? null,
		title: row.title ?? null,
		at: storedInstant(row.updated_at),
		status,
		model,
		plan: row.plan ?? null,
		envoy: row.envoy ?? null,
		integration,
		parent: row.parent ?? null,
		run: row.run ?? null,
		task_run: row.task_run ?? null,
		// a system agent's conversation (`task`), or an instance thread's own: a direct message or a group chat
		kind: integration === null && kind !== TASK ? null : kind,
		thread: row.thread ?? null,
		peer: row.peer ?? null,
		// a live list drops it, the archived list shows it
		archived: row.archived_at != null,
		...(row.indicator === undefined ? {} : { indicator: row.indicator })
	};
};
