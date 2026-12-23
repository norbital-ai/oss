// A conversation: an in-app agent thread, a sub-agent's, one chat or mail thread of an
// integration instance (`integration`, deleted with it), or an automation run's inference transcript (`run`). Grantable;
// written through the agent panel's actions.
import { bind_system_model } from '../../../../decl/model.ts';

export default bind_system_model('sys_conversation')({
	description:
		"A conversation: an agent thread or an integration's chat or mail thread, with its status and plan.",
	record_label: 'record.title',
	fields: {
		created_at: { kind: 'instant', default: { var: 'now' } },
		title: { kind: 'text', optional: true },
		owner: { kind: 'text', optional: true },
		envoy: { kind: 'text', optional: true },
		thread: { kind: 'text', optional: true },
		kind: { kind: 'enum', values: ['dm', 'group', 'email', 'task'], optional: true },
		/** The integration instance a chat or mail thread travels on. */
		integration: { kind: 'ref', to: 'sys_integration', optional: true, on_delete: 'cascade' },
		/** Provider membership for personal sync, shared by the conversation rather than copied into every message. */
		participants: { kind: 'json', optional: true },
		parent: { kind: 'text', optional: true },
		/** Restart lineage is evidence, not ownership: deleting the original must not delete the new chat. */
		restart_from: { kind: 'text', optional: true },
		restart_at: { kind: 'text', optional: true },
		/** An automation run's inference (`ctx.ai.sys_2.infer`): its transcript, read-only, for administrators. */
		run: { kind: 'text', optional: true },
		/**
		 * Every upload: the files posted or received in it, oldest first, each naming its `message` (a stored file has its
		 * `sys_file` id; a received one too large to store has none). A message's files are these; its row holds none.
		 */
		inputs: { kind: 'json', default: [] },
		/**
		 * What its work made: downloads, screenshots, generated and sandbox files, oldest first. A browser download is at
		 * most 20 MiB; a host-fetched public media URL at most 100 MiB and kept only if its first bytes are media; a
		 * `run_js` file is classified by its bytes, and an executable or unrecognized binary is refused.
		 */
		outputs: { kind: 'json', default: [] },
		status: { kind: 'enum', values: ['idle', 'running', 'stopped'], default: 'idle' },
		/** Nothing reads or writes it: a turn holds no lease. It goes with this model's next schema change. */
		lease_until: { kind: 'instant', optional: true },
		/** Only this turn writes to a running conversation; none, and the turn stopped with its generation. */
		lease_turn: { kind: 'text', optional: true },
		/** Archived by its owner: off the conversation list until unarchived; nothing else about it changes. */
		archived_at: { kind: 'instant', optional: true },
		model: { kind: 'text', default: 'default' },
		plan: { kind: 'json', optional: true },
		revision: { kind: 'int', default: 1 },
		updated_at: { kind: 'instant', default: { var: 'now' } }
	},
	table: { primary: 'text' },
	indexes: {
		by_personal_activity: {
			on: ['owner', 'updated_at', 'id'],
			where: {
				parent: { is_null: true },
				integration: { is_null: true },
				envoy: { is_null: true },
				archived_at: { is_null: true },
				run: { is_null: true }
			}
		},
		// a boot finds the conversations in flight, a few among every one kept, and a turn its running children; keyed by
		// what a lease renewal leaves alone
		by_running: { on: ['parent'], where: { status: { eq: 'running' } } }
	},
	outputs: { default: { fields: 'all' } }
});
