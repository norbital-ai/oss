Grant only declared verbs. Read filters never limit writes. Scope each verb and related row. `where` checks the new row on create and the old row on update/delete. Restrict editable fields or check the new scope in a verdict. Any granting policy can allow a write. Preview the policy across two scopes, including reassignment.

```ts
// src/access_control/policy/+<policy>.policy.ts
import { policy } from '@norbital-ai/fuselage';

const where = { <owner>: { eq: { var: 'actor.id' } } } as const;
export default policy({
	audience: 'member', // or 'external', 'visitor', 'kiosk'; an automation holds 'system' policies only
	description: '<what holders may do>',
	grants: {
		<model>: {
			queries: { default: { where } },
			create: { where },
			update: { where, fields: ['<editable>', '<state>'], moves: { <state>: ['<from>-><to>'] } }
		},
		<child>: { queries: { default: { where: { <parent>: { is: where } } } } } // rows its record screen lists
	}
});
```

Every state a record can leave needs a policy whose `moves` names the way out. Approval steps can name users, teams, a policy with `no_approver`, or parallel `all`. Administrators assign policies to `sys_team` rows. Read team IDs at runtime.
