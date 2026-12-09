// A notice: one row per inbox member it reaches, or one per notice on another channel. `once`
// dedupes (an `on conflict` arbiter). Its native writer queues delivery and push jobs in the same captured statement.
// A member's inbox; effects and automations write notices through `ctx.notify`.
// The built-in retention pass (`engine/runs/retention.ts`) deletes inbox rows read past their retention; unread ones stay.
import { bind_system_model } from '../../../../decl/model.ts';

export default bind_system_model('sys_notification')({
	description:
		'A notification: its recipient, title, body, attachments and link, and when its member read it.',
	record_label: 'record.title',
	fields: {
		/** Who is speaking: an app of the workspace, or the platform running it (`engine/notifications/workspace.ts`). */
		source: { kind: 'enum', values: ['app', 'workspace'], default: 'app' },
		recipient: { kind: 'json' },
		title: { kind: 'text' },
		body: { kind: 'text', optional: true },
		link: { kind: 'json', optional: true },
		/** Its files: `FileRef`s, and documents (`{ document, to, name }`) converted at delivery. */
		attachments: { kind: 'json', default: [] },
		once: { kind: 'text', optional: true },
		at: { kind: 'instant' },
		member: { kind: 'text', optional: true },
		read_at: { kind: 'instant', optional: true }
	},
	constraints: { once: { unique: ['once'] } },
	table: {
		primary: 'text'
	},
	outputs: { default: { fields: 'all' } },
	indexes: { by_member_at: { on: ['member', 'at'], where: { member: { is_null: false } } } }
});
