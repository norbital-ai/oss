import { SvelteMap } from 'svelte/reactivity';
import type { AgentSelection } from '@norbital-ai/ui';
import { Option, Schema } from 'effect';
import { AgentRow } from '../../protocol/schema.ts';
import { readPreference, writePreference } from '../preferences.ts';

export type AgentDraft = {
	readonly text: string;
	readonly selection: AgentSelection | null;
	readonly files: readonly File[];
	readonly stored_files: NonNullable<AgentRow['files']>;
	readonly revising: AgentRow | null;
	readonly mode: 'plan' | 'compact' | null;
};

/** What survives a reload: the active draft without local files or transient record selections. */
const Stored = Schema.fromJsonString(
	Schema.Struct({
		text: Schema.String,
		stored_files: AgentRow.fields.files.schema,
		revising: Schema.NullOr(AgentRow),
		mode: Schema.NullOr(Schema.Literals(['plan', 'compact']))
	})
);
const decode = Schema.decodeUnknownOption(Stored);
const encode = Schema.encodeUnknownOption(Stored);

export type AgentDrafts = {
	/** In-session alternatives when a send fails after the person has started another draft. */
	readonly saved: SvelteMap<string | null, readonly AgentDraft[]>;
	get(conversation: string | null): AgentDraft | undefined;
	set(conversation: string | null, draft: AgentDraft): void;
	delete(conversation: string | null): void;
};

// The workspace client outlives its panel. A different client (including sign-in) owns different drafts. With a
// member's storage key, each conversation's draft is also kept in `localStorage`, so a reload restores it.
const clients = new WeakMap<object, Map<string | undefined, AgentDrafts>>();
export function agent_drafts(client: object, member_key?: string): AgentDrafts {
	let members = clients.get(client);
	if (members === undefined) {
		members = new Map();
		clients.set(client, members);
	}
	const existing = members.get(member_key);
	if (existing !== undefined) return existing;
	const held = new Map<string | null, AgentDraft>();
	const key = (conversation: string | null) =>
		member_key === undefined ? undefined : `${member_key}:draft:${conversation ?? 'new'}`;
	const drafts: AgentDrafts = {
		saved: new SvelteMap(),
		get: (conversation) =>
			held.get(conversation) ??
			Option.getOrUndefined(
				Option.map(decode(readPreference(key(conversation))), (saved) => ({ ...saved, files: [], selection: null }))
			),
		set: (conversation, draft) => {
			held.set(conversation, draft);
			const { files: _files, selection: _selection, ...stored } = draft;
			writePreference(key(conversation), Option.getOrNull(encode(stored)));
		},
		delete: (conversation) => {
			held.delete(conversation);
			writePreference(key(conversation), null);
		}
	};
	members.set(member_key, drafts);
	return drafts;
}
