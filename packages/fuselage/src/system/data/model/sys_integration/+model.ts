// An integration instance: one external account of one definition (a number, a mailbox, a bot, a database, a calendar
// account). Every account is a durable runtime row; `owner` makes it personal (sync only).
// `state` is how it stands in one word (`ConnectionState`), worked out of `active` and the host's `status`, which keeps
// the details (`ConnectionStatus`: durable transitions only); `epoch` is the host's link fence and never readable.
// `listen` is an optional connection-level capture scope (`ListeningScope`) on
// conversation integrations: messages outside it are not ingested. `notifies` offers a workspace conversation account to
// its members as a channel for their notices. A member owns at most one instance of each definition.
// Envoys attach through `sys_envoy_channel` so one paired conversation channel may serve multiple scoped envoys.
// Managed through ordinary grants (admins bypass them): the engine checks each write against its definition
// (`engine/integrations/instances.ts`).
import { bind_system_model } from '../../../../decl/model.ts';
import { ConnectionState } from '../../../../decl/runtime/connection.ts';

export default bind_system_model('sys_integration')({
	description: 'An integration instance: one external account of one integration definition.',
	record_label: 'record.name',
	fields: {
		integration: { kind: 'text' },
		name: { kind: 'text' },
		/** The member a personal instance belongs to. */
		owner: { kind: 'ref', to: 'sys_user', optional: true },
		active: { kind: 'bool', default: true },
		configuration: { kind: 'json', default: {} },
		import_start: { kind: 'json', optional: true },
		/** Connection-level capture scope (`ListeningScope`) for conversation integrations; null captures all. */
		listen: { kind: 'json', optional: true },
		/** What gets through a conversation integration (`ClassifierConfig`), for its envoys and automations alike; null lets everything through. */
		classifier: { kind: 'json', optional: true },
		/** Whether members may have their notices sent on this workspace conversation account (Settings → Notifications). */
		notifies: { kind: 'bool', default: false },
		status: { kind: 'json', optional: true },
		state: {
			kind: 'enum',
			values: ConnectionState.literals,
			computed: "active ? coalesce(json_text(status, 'state'), 'unpaired') : 'paused'"
		},
		epoch: { kind: 'text', optional: true },
		revision: { kind: 'int', default: 1 },
		/** The last committed edit; host status transitions leave it, so a sync's initialization generation follows edits only. */
		updated_at: { kind: 'instant', default: { var: 'now' } }
	},
	constraints: {
		one_per_member: {
			unique: ['owner', 'integration'],
			where: { owner: { is_null: false }, integration: { ne: 'personal_mcp' } }
		}
	},
	table: { primary: 'text' },
	queries: {
		default: {
			fields: [
				'integration',
				'name',
				'owner',
				'active',
				'state',
				'configuration',
				'import_start',
				'listen',
				'classifier',
				'notifies',
				'status',
				'revision'
			]
		}
	},
	create: {
		fields: ['integration', 'name', 'owner', 'configuration', 'listen', 'classifier', 'notifies']
	},
	update: {
		fields: ['name', 'active', 'configuration', 'import_start', 'listen', 'classifier', 'notifies']
	},
	delete: {}
});
