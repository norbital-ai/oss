// An approval request: the readable face of an approval — the record it holds, who asked, its status, the step it waits
// on, the names of every step, and the teams and members that decide. Read by its participants; written by the approvals
// engine. At most one open request per record: the lock refuses a second. `record` names one row; a read attaches
// `$records`, every row of `model` the request holds (an act of several rows is one request), read from its ledger.
import { bind_system_model } from '../../../../decl/model.ts';
import { ApprovalStatus } from '../../../../protocol/approval-view.ts';

const names = { kind: 'json', shape: { kind: 'text', many: true } } as const;

export default bind_system_model('approval_request')({
	description:
		'An approval request on a record: its status, its steps, and the teams and members that approve or supersede.',
	fields: {
		model: { kind: 'text', was: 'collection_name' },
		record: { kind: 'text', was: 'record_id' },
		action: { kind: 'enum', values: ['create', 'update', 'delete'] },
		/** Who asked: the member's `sys_user` id, else the actor (`envoy:…`, `system:…`). */
		requester: { kind: 'text' },
		status: { kind: 'enum', values: ApprovalStatus.literals },
		/** The step it waits on (0-based), of `steps`. */
		step: { kind: 'int' },
		steps: { kind: 'int' },
		/** Every step's name, in order. */
		step_names: names,
		/** The current step's approving `sys_team` ids. */
		approver_teams: names,
		/** The current step's approving members (`sys_user` ids). */
		approver_users: names,
		/** The `sys_team` ids that may decide in any step's place. */
		superseder_teams: names,
		closed_at: { kind: 'instant', optional: true },
		closed_by: { kind: 'text', optional: true },
		revision: { kind: 'int', default: 1 },
		created_at: { kind: 'instant' }
	},
	constraints: {
		one_pending_request: {
			unique: ['model', 'record'],
			where: { status: { eq: 'Pending' } }
		}
	},
	table: { primary: 'uuid' },
	// Target labels are searched through `model` and `record` by the query catalogue.
	outputs: { default: { fields: 'all' } },
	indexes: { find: { text: ['model'] } }
});
