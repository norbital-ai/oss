// Statement cases of `settings.sql.ts`: both statements over each row a settings change is reviewed against, described
// against the reference schema.
import { revisionSql, unchangedSql } from './settings.sql.ts';
import { targetOf } from './settings.ts';

const ID = '0192e5b0-0000-7000-8000-000000000001';
const CHANGES = [
	{ op: 'setSignup', input: { open: true } },
	{ op: 'revokeInvitation', input: { id: ID } },
	{ op: 'revokeKey', input: { id: ID } },
	{ op: 'endSessions', input: { id: ID } }
] as const;

export const cases = () =>
	CHANGES.flatMap((change) => {
		const target = targetOf(change);
		return target === undefined
			? []
			: [
					{ name: `${change.op}: unchanged since reviewed`, statement: unchangedSql(target, '1') },
					{ name: `${change.op}: the revision reviewed`, statement: revisionSql(target) }
				];
	});
