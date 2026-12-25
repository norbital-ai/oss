// A message: the transcript, the queue and an integration instance's conversations are these
// rows. `seq` is the database's order; the inbound (provider_id … addressed) and outbound (status … epoch) columns are
// the conversations area's. A sync's pending writes are `sys_outbox` rows, never messages. Grantable; written through the
// agent panel's actions and the conversation integrations.
import { bind_system_model } from '../../../../decl/model.ts';

export default bind_system_model('sys_message')({
	description:
		'A message in a conversation: a transcript step, a queued input, or an integration message in or out.',
	record_label: 'record.preview',
	fields: {
		created_at: { kind: 'instant', default: { var: 'now' } },
		conversation: { kind: 'text', optional: true },
		/** The integration instance it travels on; deleted with it. */
		integration: { kind: 'ref', to: 'sys_integration', optional: true, on_delete: 'cascade' },
		seq: { kind: 'int' },
		role: { kind: 'enum', values: ['user', 'assistant', 'system', 'tool'], optional: true },
		content: { kind: 'json', optional: true },
		preview: { kind: 'text', optional: true },
		text: { kind: 'text', optional: true },
		state: {
			kind: 'enum',
			values: [
				'pending',
				'queued',
				'scheduled',
				'consumed',
				'cancelled',
				'confirm',
				'approved',
				'streaming',
				'running',
				'job'
			],
			optional: true
		},
		mode: { kind: 'enum', values: ['agent', 'plan', 'compact'], optional: true },
		as: { kind: 'json', optional: true },
		author: { kind: 'text', optional: true },
		meta: { kind: 'json', optional: true },
		supersedes: { kind: 'text', optional: true },
		/** Historical message copied into a restarted chat; never a live tool control. */
		copied_from: { kind: 'text', optional: true },
		turn: { kind: 'text', optional: true },
		read_by: { kind: 'text', optional: true },
		delivered_turn: { kind: 'text', optional: true },
		about: { kind: 'json', optional: true },
		direction: { kind: 'enum', values: ['inbound', 'outbound'], optional: true },
		origin: { kind: 'enum', values: ['live', 'sync'], optional: true },
		provider_id: { kind: 'text', optional: true },
		version: { kind: 'text', optional: true },
		sender: { kind: 'text', optional: true },
		sender_name: { kind: 'text', optional: true },
		sent_at: { kind: 'instant', optional: true },
		/** Provider-authoritative receive/source instant, independent of a message's authored date. */
		source_at: { kind: 'instant', optional: true },
		invocation: { kind: 'text', optional: true },
		addressed: { kind: 'bool', optional: true },
		refused: { kind: 'text', optional: true },
		email: { kind: 'json', optional: true },
		reply_to: { kind: 'text', optional: true },
		deleted_at: { kind: 'instant', optional: true },
		edited_at: { kind: 'instant', optional: true },
		status: {
			kind: 'enum',
			values: [
				'queued',
				'sending',
				'sent',
				'uncertain',
				'deferred',
				'delivered',
				'read',
				'opened',
				'replied',
				'bounced',
				'failed',
				'complained',
				'skipped'
			],
			optional: true
		},
		attempts: { kind: 'int', default: 0 },
		next_attempt_at: { kind: 'instant', optional: true },
		claimed_at: { kind: 'instant', optional: true },
		error: { kind: 'text', optional: true },
		/** An outbound message as built (`ctx.send`, an envoy's notice, a connection notice). */
		message: { kind: 'json', optional: true },
		thread: { kind: 'text', optional: true },
		epoch: { kind: 'text', optional: true },
		/** The delivery timeline: `DeliveryEntry[]`, oldest first. */
		delivery: { kind: 'json', default: [] },
		/** When a sent message with no report yet counts as delivered, presumed (the provider's quiet window). */
		presume_at: { kind: 'instant', optional: true }
	},

	constraints: {
		directed_integration: {
			check: { or: [{ direction: { is_null: true } }, { integration: { is_null: false } }] }
		},
		delivery_status_outbound: {
			check: { or: [{ status: { is_null: true } }, { direction: { eq: 'outbound' } }] }
		},
		origin_directed: {
			check: { or: [{ origin: { is_null: true } }, { direction: { is_null: false } }] }
		}
	},
	table: {
		primary: 'text',
		identity: 'seq'
	},
	queries: { default: { fields: 'all' } },
	indexes: {
		by_work_hint_age: {
			on: ['created_at'],
			where: { role: { eq: 'assistant' }, meta: { contains: { tag: 'reply', learned: {} } } }
		},
		by_conversation_seq: { on: ['conversation', 'seq'] },
		by_integration_provider_id: { on: ['integration', 'provider_id'] },
		by_conversation: { on: ['conversation'], where: { state: { eq: 'queued' } } },
		by_conversation_2: { on: ['conversation'], where: { state: { eq: 'pending' } } },
		by_seq: { on: ['seq'], where: { status: { in: ['queued', 'sending'] } } }
	}
});
