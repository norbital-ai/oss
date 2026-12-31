// Statement cases of `session.sql.ts`: each session and sign-in statement, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import type { WriteTrigger } from '../runs/queue.ts';
import {
	anonymousCommit,
	anonymousSql,
	challengeCommit,
	challengeSql,
	founderCommit,
	invitationsSql,
	memberAtSql,
	mergeCommit,
	mintCommit,
	partySql,
	presentedSql,
	recipientSql,
	refreshedCommit,
	revokedCommit,
	saveKeysSql,
	seenCommit,
	sessionSql,
	spentCommit,
	storedKeysSql,
	verifyCommit,
	signupConfigSql
} from './session.sql.ts';

const NOW = new Date('2026-09-25T10:00:00.000Z');
const LATER = new Date('2026-10-25T10:00:00.000Z');
const USER = '0192e5b0-0000-7000-8000-000000000001';
const SESSION = '0192e5b0-0000-7000-8000-000000000002';
const HASH = 'a'.repeat(64);
const EMAIL = { kind: 'email', value: 'mei@example.com' } as const;
const PHONE = { kind: 'phone', value: '+6581234567' } as const;
const CHARGES = [
	{ rule: 'session.verify_code', bucket: 'address', limit: 20, windowMs: 3_600_000 },
	{ rule: 'session.ip', bucket: 'ip', limit: 60, windowMs: 3_600_000 }
];
/** An automation listening to each identity table: its runs queue in the statement that writes one. */
const LISTENING: readonly WriteTrigger[] = ['sys_user', 'sys_invitation'].map((model) => ({
	automation: 'welcome',
	model,
	verbs: ['create', 'update', 'delete'],
	refs: []
}));
const GUESS = {
	charges: CHARGES,
	now: NOW,
	address: 'mac',
	challenge: { code_mac: HASH, attempts: 1, expires_at: LATER.toISOString() },
	unchanged: ['code_mac', 'expires_at', 'attempts']
} as const;
const INVITATION = {
	id: '0192e5b0-0000-7000-8000-000000000003',
	email: EMAIL.value,
	phone: PHONE.value,
	team: null,
	external: false,
	party: null
};
const PARTY = { model: 'orders', id: '0192e5b0-0000-7000-8000-000000000004', matched: true };
const VERIFIED = {
	a: EMAIL,
	user: undefined,
	inv: undefined,
	signup: false,
	party: null,
	upgraded: undefined,
	userId: USER,
	sessionId: SESSION,
	sessionMs: 86_400_000,
	tokenHash: HASH,
	via: 'code',
	outcomeKey: 'key',
	digest: 'digest',
	writes: undefined
};
const FOUNDER = {
	a: EMAIL,
	id: USER,
	name: 'Mei',
	now: NOW,
	outcomeKey: 'key',
	digest: 'digest',
	writes: undefined
};
const MINTED = {
	user: USER,
	agent: null,
	sessionId: SESSION,
	sessionMs: 86_400_000,
	tokenHash: HASH,
	now: NOW,
	outcomeKey: 'key',
	digest: 'digest'
};
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (m: EngineManifest) => [
	{ name: 'keys', statement: storedKeysSql() },
	{ name: 'first keys', statement: saveKeysSql(HASH, HASH) },
	{ name: 'whether sign-up is closed', statement: signupConfigSql() },
	{ name: 'invitations to an email', statement: invitationsSql(EMAIL, NOW) },
	{ name: 'invitations to a number', statement: invitationsSql(PHONE, NOW) },
	{ name: 'the recipient of an emailed code', statement: recipientSql(EMAIL) },
	{ name: 'the recipient of a texted code', statement: recipientSql(PHONE) },
	{
		name: 'a sent code',
		statement: committed(
			challengeCommit(CHARGES, NOW, 'mac', {
				code_mac: HASH,
				attempts: 0,
				expires_at: LATER.getTime()
			})
		)
	},
	{ name: 'no sign-up party', statement: partySql(undefined, EMAIL) },
	...[EMAIL, PHONE].map((a) => ({
		name: `the sign-up party at ${a.kind}`,
		statement: partySql(
			{
				via: ['email', 'phone'],
				policies: [],
				party: { model: 'orders', match: { email: 'title', phone: 'note' } }
			},
			a
		)
	})),
	{ name: 'an address’s challenge', statement: challengeSql('mac') },
	{ name: 'the member at an email', statement: memberAtSql(EMAIL) },
	{ name: 'the member at a number', statement: memberAtSql(PHONE) },
	{
		name: 'a wrong guess',
		statement: committed(spentCommit({ ...GUESS, unchanged: ['code_mac', 'expires_at'] }))
	},
	{ name: 'an anonymous user', statement: anonymousSql(USER) },
	{
		name: 'a member signs in',
		statement: committed(verifyCommit(GUESS, { ...VERIFIED, user: { kind: 'staff', party: null } }))
	},
	...[undefined, USER].flatMap((upgraded) =>
		[undefined, LISTENING].flatMap((writes) => {
			const how = `${upgraded === undefined ? '' : ', an anonymous user before'}${writes === undefined ? '' : ', with listeners'}`;
			return [
				{
					name: `an invited person signs in${how}`,
					statement: committed(
						verifyCommit(GUESS, {
							...VERIFIED,
							inv: INVITATION,
							upgraded,
							writes,
							via: 'invitation'
						})
					)
				},
				{
					name: `a newcomer signs up${how}`,
					statement: committed(
						verifyCommit(GUESS, {
							...VERIFIED,
							a: PHONE,
							signup: true,
							party: PARTY,
							upgraded,
							writes,
							via: 'signup'
						})
					)
				}
			];
		})
	),
	...[undefined, LISTENING].map((writes) => ({
		name: `a member signs in and is bound to their record${writes === undefined ? '' : ', with listeners'}`,
		statement: committed(
			verifyCommit(GUESS, {
				...VERIFIED,
				user: { kind: 'external', party: null },
				party: PARTY,
				writes
			})
		)
	})),
	...[undefined, LISTENING].flatMap((writes) => {
		const how = writes === undefined ? '' : ', with listeners';
		return [
			{
				name: `an anonymous visitor${how}`,
				statement: committed(anonymousCommit(USER, SESSION, HASH, NOW, LATER, writes))
			},
			{
				name: `an anonymous user merged${how}`,
				statement: committed(mergeCommit(m, USER, 'account', [], NOW, writes))
			},
			{
				name: `an anonymous user merged, their records moved${how}`,
				statement: committed(
					mergeCommit(
						m,
						USER,
						'account',
						[
							{
								index: 0,
								model: 'orders',
								fk: 'note',
								locks: [{ sql: 'coalesce(__row."status" = $1, false)', values: ['submitted'] }]
							},
							{ index: 1, model: 'tags', fk: 'name', locks: [] }
						],
						NOW,
						writes
					)
				)
			},
			...[EMAIL, PHONE].map((a) => ({
				name: `the founder at ${a.kind}${how}`,
				statement: committed(founderCommit({ ...FOUNDER, a, writes }))
			}))
		];
	}),
	{ name: 'a live session', statement: sessionSql(HASH, NOW) },
	{ name: 'a member seen', statement: committed(seenCommit(USER, NOW)) },
	{ name: 'a session refreshed', statement: committed(refreshedCommit(SESSION, NOW, LATER)) },
	{ name: 'a host session', statement: committed(mintCommit(MINTED)) },
	{ name: 'a presented session', statement: presentedSql(HASH) },
	{
		name: 'a session revoked',
		statement: committed(revokedCommit(SESSION, HASH, NOW, 'key', 'digest'))
	}
];
