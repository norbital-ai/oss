// Norbius's memory: one titled note it keeps across chats. A note with an `owner` is that member's alone, whom no
// administrator's read reaches; one without is the workspace's, read by every staff member and changed by administrators.
// Engine only: not exposed, so no page, policy or generic read names it (`engine/agent/memory.ts` owns every access).
import { bind_system_model } from '../../../../decl/model.ts';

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
		revision: { kind: 'int', default: 1 }
	},
	constraints: { title: { unique: ['owner', 'title'] } },
	table: { primary: 'uuid' }
});
