// Norbius's memory: one titled note it keeps across chats. A note with an `owner` is that member's, read by them and
// managed by administrators in the command center; one without is the workspace's, read by every staff member and changed
// by administrators. The upkeep pass (`engine/agent/memory-upkeep.ts`) records what each note is about and retires one a
// newer note supersedes or that is no longer relevant: a retired note stays, out of Norbius's way, until someone restores
// or removes it. Engine only: not exposed, so no page, policy or generic read names it (`engine/agent/memory.ts` owns every
// access).
import { bind_system_model } from '../../../../decl/model.ts';

/** The embedding its title and text are kept in, and a lookup's question is asked in. */
export const MEMORY_EMBEDDING = { model: 'default', dim: 1536 } as const;

export default bind_system_model('sys_memory')({
	description: "A note Norbius keeps across chats: a member's own, or the workspace's.",
	record_label: 'record.title',
	fields: {
		/** The member whose personal note it is, deleted with them; none: the workspace's. */
		owner: { kind: 'ref', to: 'sys_user', optional: true, on_delete: 'cascade' },
		/** What it is about: the term, person or habit it is looked up by. One note per title and owner. */
		title: { kind: 'text', max: 120 },
		text: { kind: 'text', max: 2000 },
		saved_by: { kind: 'ref', to: 'sys_user', optional: true, on_delete: 'set_null' },
		created_at: { kind: 'instant', default: { var: 'now' } },
		updated_at: { kind: 'instant', default: { var: 'now' } },
		revision: { kind: 'int', default: 1 },
		/** The concepts it is about, as the upkeep pass named them: searched with the note. */
		concepts: { kind: 'text', many: true, default: [] },
		/** `current`: Norbius uses it. `superseded`: a newer note replaces it. `obsolete`: no longer relevant. */
		status: { kind: 'enum', values: ['current', 'superseded', 'obsolete'], default: 'current' },
		/**
		 * The id of the note of the same owner that replaced it, while that note is kept (a private model is no ref target:
		 * `memory.ts` clears it with the removal of that note).
		 */
		superseded_by: { kind: 'text', optional: true },
		/** The revision the upkeep pass last reviewed; none: not yet. */
		reviewed: { kind: 'int', optional: true }
	},
	constraints: {
		title: { unique: ['owner', 'title'] },
		replaced: {
			check: { or: [{ superseded_by: { is_null: true } }, { status: { eq: 'superseded' } }] }
		}
	},
	indexes: {
		// beside its title (the record label)
		search: { text: ['text', 'concepts'] },
		semantic: { semantic: { fields: ['title', 'text'], ...MEMORY_EMBEDDING } },
		// a lookup's date range walks one owner's notes and the workspace's by the date it names
		by_owner_updated: { on: ['owner', 'updated_at'] },
		by_owner_created: { on: ['owner', 'created_at'] }
	},
	table: { primary: 'uuid' }
});
