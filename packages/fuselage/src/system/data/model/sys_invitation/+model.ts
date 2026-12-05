// An invitation: the team a member receives on acceptance. It names the person by their
// email, their mobile number, or both; either proves it. Administrators read it; no grant.
// Created at once; acceptance follows address proof and creates or links the `sys_user` with the invitation's team.
// Identity writes are native administrator operations; like any write they start the automations listening to the
// model (`on: [{ model, verbs }]`). A bulk invite validates and commits
// every row together, then delivers each, answering the ids that failed for resending. An expired invitation can be
// resent; the daily prune removes an unreferenced one 90 days after its expiry, acceptance or revocation.
import { bind_system_model } from '../../../../decl/model.ts';

export default bind_system_model('sys_invitation')({
	description: 'An invitation to join the workspace.',
	record_label: 'record.email',
	fields: {
		email: { kind: 'text', optional: true },
		/** A mobile number in international form. */
		phone: { kind: 'text', optional: true },
		external: { kind: 'bool', default: false },
		/** Who sent it. */
		invited_by: { kind: 'ref', to: 'sys_user', optional: true },
		/** The team the member receives. */
		team: { kind: 'ref', to: 'sys_team', optional: true, on_delete: 'restrict' },
		party: { kind: 'json', optional: true },
		expires_at: { kind: 'instant' },
		accepted_at: { kind: 'instant', optional: true },
		revoked_at: { kind: 'instant', optional: true },
		revision: { kind: 'int', default: 1 }
	},
	constraints: {
		addressed: { check: { or: [{ email: { is_null: false } }, { phone: { is_null: false } }] } },
		exclusive_outcome: {
			check: { or: [{ accepted_at: { is_null: true } }, { revoked_at: { is_null: true } }] }
		}
	},
	table: { primary: 'text' },
	outputs: { default: { fields: 'all' } },
	indexes: { by_expression: { on: [{ lower: 'email' }] }, by_phone: { on: ['phone'] } }
});
