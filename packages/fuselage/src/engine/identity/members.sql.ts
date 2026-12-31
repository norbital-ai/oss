// Member administration's statements (`members.ts`), each built whole from its inputs and described against the schema by
// `members.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { EngineActor } from '../contracts.ts';
import { capturePiece, type Commit } from '../db/captured.ts';
import type { WriteTrigger } from '../runs/queue.ts';
import { Chain } from '../write/sql.ts';
import type { Address } from './address.ts';
import type { InviteInput } from './members.ts';
import {
	acceptPieces,
	identityHistory,
	identityPiece,
	IdentityStatement,
	jsonb,
	SIGNUP_KEY,
	type Invitation
} from './session.ts';

/** A commit whose chain keeps the actor its audit names. */
type IdentityCommit = Commit & { readonly chain: IdentityStatement };
/** Who writes, as history names them (`by`), when, how deep the write is, and the automations listening to it. */
type Written = {
	readonly now: Date;
	readonly by: string;
	readonly depth: number;
	readonly writes: readonly WriteTrigger[] | undefined;
};

/** A batch of new invitations, all open until `expiresAt`. */
export const inviteCommit = (
	people: readonly {
		readonly input: InviteInput;
		readonly to: readonly Address[];
		readonly id: string;
	}[],
	invitedBy: string | null,
	expiresAt: Date,
	{ now, by, depth, writes }: Written
): IdentityCommit => {
	const s = new IdentityStatement();
	const values = people.map(
		({
			input,
			to,
			id
		}) => `(${s.p(id)}, ${s.p(to.find((a) => a.kind === 'email')?.value ?? null)}, ${s.p(to.find((a) => a.kind === 'phone')?.value ?? null)},
		${s.p(input.team ?? null)}, ${s.p(input.external === true)}, ${s.p(jsonb(input.party))}::jsonb,
		${s.p(invitedBy)}, ${s.p(expiresAt.toISOString())}::timestamptz)`
	);
	identityPiece(
		s,
		'ins',
		'sys_invitation',
		`INSERT INTO sys_invitation (id, email, phone, team, external, party, invited_by, expires_at)
	VALUES ${values.join(',')}`
	);
	identityHistory(s, 'sys_invitation', 'ins', now, by, writes, depth);
	return { chain: s, select: '' };
};
/** An invitation as its link shows it. */
export const invitationSql = (id: string): Sql => ({
	text: 'SELECT email, phone, team, external, expires_at, accepted_at, revoked_at FROM sys_invitation WHERE id = $1',
	params: [id]
});
/** An invitation as its acceptance judges it. */
export const offeredSql = (id: string): Sql => ({
	text: 'SELECT id, email, phone, team, external, party, expires_at, accepted_at, revoked_at FROM sys_invitation WHERE id = $1',
	params: [id]
});
/** An active member's addresses. */
export const addressesSql = (user: string): Sql => ({
	text: 'SELECT email, phone FROM sys_user WHERE id = $1 AND active',
	params: [user]
});
/** An existing member accepts an invitation. */
export const acceptCommit = (
	inv: Invitation,
	user: string,
	now: Date,
	writes: readonly WriteTrigger[] | undefined
): IdentityCommit => {
	const s = new IdentityStatement();
	acceptPieces(s, inv, user, now, 'true', false, writes);
	return { chain: s, select: '' };
};
/** Revokes an open invitation. */
export const revokeInvitationCommit = (
	id: string,
	{ now, by, depth, writes }: Written
): IdentityCommit => {
	const s = new IdentityStatement();
	identityPiece(
		s,
		'u',
		'sys_invitation',
		`UPDATE sys_invitation SET revoked_at = ${s.p(now.toISOString())}::timestamptz, revision = revision + 1
	WHERE id = ${s.p(id)} AND accepted_at IS NULL AND revoked_at IS NULL`
	);
	identityHistory(s, 'sys_invitation', 'u', now, by, writes, depth);
	return { chain: s, select: '' };
};
/** A fresh expiry for an invitation neither accepted nor revoked, with the addresses its notice goes to. */
export const resendCommit = (
	id: string,
	expiresAt: Date,
	{ now, by, depth, writes }: Written
): IdentityCommit => {
	const s = new IdentityStatement();
	identityPiece(
		s,
		'u',
		'sys_invitation',
		`UPDATE sys_invitation SET expires_at = ${s.p(expiresAt.toISOString())}::timestamptz, revision = revision + 1
	WHERE id = ${s.p(id)} AND accepted_at IS NULL AND revoked_at IS NULL`
	);
	identityHistory(s, 'sys_invitation', 'u', now, by, writes, depth);
	return {
		chain: s,
		select:
			"(SELECT coalesce(jsonb_agg(jsonb_build_object('email', n->>'email', 'phone', n->>'phone')), '[]'::jsonb) FROM u) AS rows"
	};
};
/** Opens or closes self sign-up. */
export const signupCommit = (open: boolean): Commit => {
	const s = new IdentityStatement();
	s.cte(
		'signup',
		open
			? `DELETE FROM sys_config WHERE key = '${SIGNUP_KEY}' RETURNING key`
			: `INSERT INTO sys_config (key, value) VALUES ('${SIGNUP_KEY}', 'closed') ON CONFLICT (key) DO UPDATE SET value = 'closed' RETURNING key`
	);
	return { chain: s, select: '' };
};
/** Ends every session and push notice of one member. */
export const endSessionsCommit = (actor: EngineActor, user: string): IdentityCommit => {
	const s = new IdentityStatement(actor),
		u = s.p(user);
	capturePiece(s, 'sessions', 'sys_session', `DELETE FROM sys_session WHERE "user" = ${u}`);
	s.cte('push', `DELETE FROM fus_push_subscriptions WHERE "user" = ${u}`);
	return {
		chain: s,
		select: `EXISTS (SELECT 1 FROM sys_user WHERE id = ${u} AND kind <> 'anonymous') AS found`
	};
};
/** Ends every member's sessions and push notices, but those of the session `keepHash` names. */
export const endAllSessionsCommit = (
	actor: EngineActor,
	keepHash: string | null
): IdentityCommit => {
	const s = new IdentityStatement(actor);
	const kept = keepHash === null ? '' : ` AND token_hash <> ${s.p(keepHash)}`;
	capturePiece(
		s,
		'sessions',
		'sys_session',
		`DELETE FROM sys_session WHERE via <> 'anonymous'${kept}`
	);
	s.cte(
		'push',
		keepHash === null
			? `DELETE FROM fus_push_subscriptions`
			: `DELETE FROM fus_push_subscriptions WHERE "user" NOT IN (SELECT "user" FROM sys_session WHERE token_hash = ${s.p(keepHash)})`
	);
	return { chain: s, select: `(SELECT count(*)::int FROM sessions) AS ended` };
};
/** The language a member reads. */
export const localeSql = (user: string): Sql => ({
	text: `SELECT preferences->>'locale' AS locale FROM sys_user WHERE id = $1`,
	params: [user]
});
/** A pending email change, by its `sys_config` key. */
export const emailChangeSql = (key: string): Sql => ({
	text: 'SELECT value FROM sys_config WHERE key = $1',
	params: [key]
});
/** A member's name. */
export const memberNameSql = (user: string): Sql => ({
	text: `SELECT name FROM sys_user WHERE id = $1 AND kind <> 'anonymous'`,
	params: [user]
});
/** A member's confirmed email, and the pending change (`key`) it ends. */
export const confirmEmailCommit = (
	user: string,
	email: string,
	key: string,
	now: Date,
	writes: readonly WriteTrigger[] | undefined
): IdentityCommit => {
	const s = new IdentityStatement();
	identityPiece(
		s,
		'u',
		'sys_user',
		`UPDATE sys_user SET email = ${s.p(email)}, revision = revision + 1
		WHERE id = ${s.p(user)} AND kind <> 'anonymous'`
	);
	identityHistory(s, 'sys_user', 'u', now, `member:${user}`, writes, 0);
	s.cte(
		'clear',
		`DELETE FROM sys_config WHERE key = ${s.p(key)} AND EXISTS (SELECT 1 FROM u) RETURNING key`
	);
	return { chain: s, select: '' };
};
/** A new API key. */
export const issueKeyCommit = (
	actor: EngineActor,
	key: {
		readonly id: string;
		readonly name: string;
		readonly prefix: string;
		readonly hash: string;
		readonly team: string | null;
	}
): IdentityCommit => {
	const s = new IdentityStatement(actor);
	capturePiece(
		s,
		'issued',
		'sys_api_key',
		`INSERT INTO sys_api_key (id, name, prefix, hash, team, created_by)
	VALUES (${s.p(key.id)}, ${s.p(key.name)}, ${s.p(key.prefix)}, ${s.p(key.hash)}, ${s.p(key.team)}, ${s.p(actor.kind === 'member' ? actor.id : null)})`
	);
	return { chain: s, select: '' };
};
/** An API key's new secret. */
export const rotateKeyCommit = (
	actor: EngineActor,
	id: string,
	prefix: string,
	hash: string
): IdentityCommit => {
	const s = new IdentityStatement(actor);
	capturePiece(
		s,
		'rotated',
		'sys_api_key',
		`UPDATE sys_api_key SET prefix = ${s.p(prefix)}, hash = ${s.p(hash)}, revision = revision + 1
	WHERE id = ${s.p(id)} AND revoked_at IS NULL`
	);
	return { chain: s, select: '' };
};
/** Revokes an API key. */
export const revokeKeyCommit = (actor: EngineActor, id: string, now: Date): IdentityCommit => {
	const s = new IdentityStatement(actor);
	capturePiece(
		s,
		'revoked',
		'sys_api_key',
		`UPDATE sys_api_key SET revoked_at = ${s.p(now.toISOString())}::timestamptz, revision = revision + 1
	WHERE id = ${s.p(id)} AND revoked_at IS NULL`
	);
	return { chain: s, select: '' };
};
/** The live API key a bearer's prefix names. */
export const presentedKeySql = (prefix: string): Sql => ({
	text: 'SELECT id, hash, last_used_at FROM sys_api_key WHERE prefix = $1 AND revoked_at IS NULL',
	params: [prefix]
});
/** When an API key was last used, unless that was recorded after `since`. */
export const keyUsedCommit = (id: string, at: Date, since: Date): Commit => {
	const c = new Chain();
	capturePiece(
		c,
		'used',
		'sys_api_key',
		`UPDATE sys_api_key SET last_used_at = ${c.p(at.toISOString())}::timestamptz
	WHERE id = ${c.p(id)} AND (last_used_at IS NULL OR last_used_at <= ${c.p(since.toISOString())}::timestamptz)`
	);
	return { chain: c, select: '' };
};
