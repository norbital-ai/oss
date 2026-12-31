// Statement cases of `members.sql.ts`: each of member administration's statements, described against the reference schema.
import type { EngineActor } from '../contracts.ts';
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import type { WriteTrigger } from '../runs/queue.ts';
import {
	acceptCommit,
	addressesSql,
	confirmEmailCommit,
	emailChangeSql,
	endAllSessionsCommit,
	endSessionsCommit,
	invitationSql,
	inviteCommit,
	issueKeyCommit,
	keyUsedCommit,
	localeSql,
	memberNameSql,
	offeredSql,
	presentedKeySql,
	resendCommit,
	revokeInvitationCommit,
	revokeKeyCommit,
	rotateKeyCommit,
	signupCommit
} from './members.sql.ts';

const NOW = new Date('2026-09-25T10:00:00.000Z');
const LATER = new Date('2026-10-25T10:00:00.000Z');
const USER = '0192e5b0-0000-7000-8000-000000000001';
const ID = '0192e5b0-0000-7000-8000-000000000002';
const HASH = 'a'.repeat(64);
const ADMIN: EngineActor = {
	kind: 'member',
	id: USER,
	email: 'mei@example.com',
	phone: null,
	external: false,
	teams: [],
	team_path: [],
	admin: true,
	party: null
};
const EMAIL = { kind: 'email', value: 'mei@example.com' } as const;
const PHONE = { kind: 'phone', value: '+6581234567' } as const;
const INVITATION = {
	id: ID,
	email: EMAIL.value,
	phone: null,
	team: null,
	external: false,
	party: null
};
/** An automation listening to each identity table: its runs queue in the statement that writes one. */
const LISTENING: readonly WriteTrigger[] = ['sys_user', 'sys_invitation'].map((model) => ({
	automation: 'welcome',
	model,
	verbs: ['create', 'update', 'delete'],
	refs: []
}));
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (_m: EngineManifest) => [
	...[undefined, LISTENING].flatMap((writes) => {
		const how = writes === undefined ? '' : ', with listeners',
			written = { now: NOW, by: `member:${USER}`, depth: 0, writes };
		return [
			{
				name: `one invitation${how}`,
				statement: committed(
					inviteCommit(
						[{ input: { email: EMAIL.value }, to: [EMAIL], id: ID }],
						USER,
						LATER,
						written
					)
				)
			},
			{
				name: `several invitations${how}`,
				statement: committed(
					inviteCommit(
						[
							{ input: { email: EMAIL.value }, to: [EMAIL], id: ID },
							{
								input: {
									phone: PHONE.value,
									team: ID,
									external: true,
									party: { model: 'orders', id: ID }
								},
								to: [PHONE],
								id: USER
							}
						],
						null,
						LATER,
						written
					)
				)
			},
			{
				name: `an invitation accepted${how}`,
				statement: committed(acceptCommit(INVITATION, USER, NOW, writes))
			},
			{
				name: `an invitation revoked${how}`,
				statement: committed(revokeInvitationCommit(ID, written))
			},
			{
				name: `an invitation sent again${how}`,
				statement: committed(resendCommit(ID, LATER, written))
			},
			{
				name: `an email change confirmed${how}`,
				statement: committed(
					confirmEmailCommit(USER, EMAIL.value, `email_change:${USER}`, NOW, writes)
				)
			}
		];
	}),
	{ name: 'an invitation inspected', statement: invitationSql(ID) },
	{ name: 'an invitation offered', statement: offeredSql(ID) },
	{ name: 'a member’s addresses', statement: addressesSql(USER) },
	{ name: 'sign-up opened', statement: committed(signupCommit(true)) },
	{ name: 'sign-up closed', statement: committed(signupCommit(false)) },
	{ name: 'a member’s sessions ended', statement: committed(endSessionsCommit(ADMIN, USER)) },
	{ name: 'every session ended', statement: committed(endAllSessionsCommit(ADMIN, null)) },
	{ name: 'every session ended but one', statement: committed(endAllSessionsCommit(ADMIN, HASH)) },
	{ name: 'a member’s language', statement: localeSql(USER) },
	{ name: 'a pending email change', statement: emailChangeSql(`email_change:${USER}`) },
	{ name: 'a member’s name', statement: memberNameSql(USER) },
	{
		name: 'a key issued',
		statement: committed(
			issueKeyCommit(ADMIN, { id: ID, name: 'Export', prefix: 'abc', hash: HASH, team: null })
		)
	},
	{ name: 'a key rotated', statement: committed(rotateKeyCommit(ADMIN, ID, 'abc', HASH)) },
	{ name: 'a key revoked', statement: committed(revokeKeyCommit(ADMIN, ID, NOW)) },
	{ name: 'a presented key', statement: presentedKeySql('abc') },
	{ name: 'a key used', statement: committed(keyUsedCommit(ID, LATER, NOW)) }
];
