// Session and sign-in statements (`session.ts`), each built whole from its inputs and described against the schema by
// `session.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { catalog_of, rowSql } from '../access/pred.ts';
import { ratePiece, type Charge } from '../access/rate.ts';
import { capturePiece, type Commit } from '../db/captured.ts';
import { storedRowSql } from '../db/stored.ts';
import type { EngineManifest } from '../manifest.ts';
import type { WriteTrigger } from '../runs/queue.ts';
import { answer, Chain, GATED, gate } from '../write/sql.ts';
import { member_column, member_value, type Address } from './address.ts';
import {
	acceptPieces,
	ANONYMOUS,
	defaultName,
	identityHistory,
	identityPiece,
	IdentityStatement,
	jsonb,
	openInvitation,
	SIGNUP_KEY,
	type AnonymousMove,
	type Invitation,
	type Signup
} from './session.ts';
import { ACCESS_KEY } from './settings.ts';
import type { Challenge } from './sign-in-code.kernel.ts';

/** A commit whose chain keeps the actor its audit names. */
type IdentityCommit = Commit & { readonly chain: IdentityStatement };
/** What a guess at a code was judged against: its rate charges and the challenge as it read it. */
type Guess = {
	readonly charges: readonly Charge[];
	readonly now: Date;
	readonly address: string;
	readonly challenge: {
		readonly code_mac: string;
		readonly attempts: number;
		readonly expires_at: string;
	};
	readonly unchanged: readonly (keyof Challenge)[];
};
/** SQL: this address's challenge, while its `unchanged` columns are what this guess read (`guessed`). */
const challenged = (s: Chain, { address, challenge, unchanged }: Guess) =>
	[
		`address_mac = ${s.p(address)}`,
		...unchanged.map(
			(column) =>
				`${column} = ${s.p(challenge[column])}${column === 'expires_at' ? '::timestamptz' : ''}`
		)
	].join(' AND ');
const sessionValues = (
	s: IdentityStatement,
	now: Date,
	via: string,
	hash: string,
	id: string,
	sessionMs: number
) =>
	`${s.p(id)}, ${s.p(hash)}, ${s.p(via)}, ${s.p(now.toISOString())}::timestamptz, ${s.p(new Date(now.getTime() + sessionMs).toISOString())}::timestamptz, ${s.p(now.toISOString())}::timestamptz`;
const SESSION_COLUMNS = `(id, "user", token_hash, via, created_at, expires_at, refreshed_at)`;
const sessionOutcome = (
	s: IdentityStatement,
	key: string,
	digest: string,
	code: 'invalid_code' | 'not_found' | 'forbidden',
	message: string
) =>
	answer(
		s,
		key,
		digest,
		`CASE WHEN EXISTS (SELECT 1 FROM sess) THEN jsonb_build_object('kind','committed','output',
			(SELECT jsonb_build_object('user',"user",'sessionId',id,'expiresAt',expires_at::text,'count',1) FROM sess),
			'records','[]'::jsonb) ELSE ${s.p({ kind: 'refused', code, message })}::jsonb END`
	);

/** The persisted session secret and address MAC key. */
export const storedKeysSql = (): Sql => ({
	text: `SELECT key, value FROM sys_config WHERE key IN ('session', 'ip_mac')`,
	params: []
});
/** Keeps the first keys written, whichever process wrote them. */
export const saveKeysSql = (session: string, ipMac: string): Sql => ({
	text: `INSERT INTO sys_config (key, value) VALUES ('session', $1), ('ip_mac', $2) ON CONFLICT (key) DO NOTHING`,
	params: [session, ipMac]
});
/** The open invitations addressed to `a`, newest first. */
export const invitationsSql = (a: Address, now: Date): Sql => ({
	text: `SELECT id, email, phone, team, external, party FROM sys_invitation WHERE ${a.kind === 'email' ? 'lower(email) = $1' : `regexp_replace(phone, '\\D', '', 'g') = $1`}
		AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > $2::timestamptz ORDER BY expires_at DESC LIMIT 1`,
	params: [member_value(a), now.toISOString()]
});
/** Whether the member at `a` is active, and the language their code is sent in. */
export const recipientSql = (a: Address): Sql => ({
	text: `SELECT active, preferences->>'locale' AS locale FROM sys_user WHERE ${member_column(a, '$1')}`,
	params: [member_value(a)]
});
/** A sent code's challenge, in place of any before it, while its charges stay under their limits. */
export const challengeCommit = (
	charges: readonly Charge[],
	now: Date,
	address: string,
	challenge: Challenge
): Commit => {
	const s = new IdentityStatement();
	const rate = ratePiece(s, charges, now.getTime());
	s.cte(
		'ch',
		`INSERT INTO sys_challenge (address_mac, code_mac, attempts, expires_at)
	SELECT ${s.p(address)}, ${s.p(challenge.code_mac)}, ${s.p(challenge.attempts)}::int, ${s.p(new Date(challenge.expires_at).toISOString())}::timestamptz
	WHERE ${rate}
	ON CONFLICT (address_mac) DO UPDATE SET code_mac = excluded.code_mac, attempts = excluded.attempts, expires_at = excluded.expires_at RETURNING 1`
	);
	return { chain: s, select: '(SELECT count(*)::int FROM ch) AS saved' };
};
/** The records `signup.party` names for `a` (its match field holds the address); exactly one is the person. */
export const partySql = (signup: Signup | undefined, a: Address): Sql => {
	const field = signup?.party?.match[a.kind];
	if (signup?.party === undefined || field === undefined)
		return { text: 'SELECT NULL::text AS id WHERE false', params: [] };
	const column = `"${signup.party.model}"."${field}"`;
	return {
		text: `SELECT id::text AS id FROM "${signup.party.model}" WHERE ${a.kind === 'email' ? `lower(${column}) = $1` : `regexp_replace(${column}, '\\D', '', 'g') = $1`} LIMIT 2`,
		params: [member_value(a)]
	};
};
/** The challenge last sent to an address. */
export const challengeSql = (address: string): Sql => ({
	text: 'SELECT code_mac, attempts, expires_at FROM sys_challenge WHERE address_mac = $1',
	params: [address]
});
/** The member at `a`. */
export const memberAtSql = (a: Address): Sql => ({
	text: `SELECT id, active, kind, party FROM sys_user WHERE ${member_column(a, '$1')}`,
	params: [member_value(a)]
});
/** A wrong guess: the attempt it spends. */
export const spentCommit = (guess: Guess): Commit => {
	const s = new IdentityStatement();
	ratePiece(s, guess.charges, guess.now.getTime());
	// the increment is the row's own, never the value the guess read, so parallel wrong guesses all count; a spent code
	// stays until a new one replaces it, refused by its count
	s.cte(
		'bump',
		`UPDATE sys_challenge SET attempts = attempts + 1 WHERE ${challenged(s, guess)} RETURNING 1`
	);
	return { chain: s, select: '' };
};
/** An active anonymous user, by the id their visitor cookie names. */
export const anonymousSql = (id: string): Sql => ({
	text: `SELECT id FROM sys_user WHERE id = $1 AND kind = 'anonymous' AND active`,
	params: [id]
});
/** A right guess: the code used up, its member (created, invited, bound or as they were) and their session. */
export const verifyCommit = (
	guess: Guess,
	{
		a,
		user,
		inv,
		signup,
		party,
		upgraded,
		userId,
		sessionId,
		sessionMs,
		tokenHash,
		via,
		outcomeKey,
		digest,
		writes
	}: {
		readonly a: Address;
		readonly user: { readonly kind: string; readonly party: Json } | undefined;
		readonly inv: Invitation | undefined;
		readonly signup: boolean;
		readonly party: Json;
		/** The anonymous user who becomes the account. */
		readonly upgraded: string | undefined;
		readonly userId: string;
		readonly sessionId: string;
		readonly sessionMs: number;
		readonly tokenHash: string;
		readonly via: string;
		readonly outcomeKey: string;
		readonly digest: string;
		readonly writes: readonly WriteTrigger[] | undefined;
	}
): IdentityCommit => {
	const { now } = guess,
		s = new IdentityStatement();
	const rate = ratePiece(s, guess.charges, now.getTime());
	const born = user === undefined;
	/** The newcomer's row: inserted, or the anonymous user's, updated in place (`kind = 'anonymous'` guards the race). */
	const birth = (columns: { readonly [column: string]: string }, when: string) => {
		identityPiece(
			s,
			'born',
			'sys_user',
			upgraded === undefined
				? `INSERT INTO sys_user (id, ${Object.keys(columns).join(', ')})
	SELECT ${s.p(userId)}, ${Object.values(columns).join(', ')} WHERE ${when}`
				: `UPDATE sys_user SET ${Object.entries(columns)
						.map(([k, v]) => `${k} = ${v}`)
						.join(', ')}, revision = revision + 1
	WHERE id = ${s.p(userId)} AND kind = 'anonymous' AND active AND ${when}`
		);
		identityHistory(s, 'sys_user', 'born', now, `member:${userId}`, writes, 0);
		if (upgraded !== undefined)
			capturePiece(
				s,
				'anonymous_sessions',
				'sys_session',
				`DELETE FROM sys_session WHERE "user" IN (SELECT id FROM born) AND via = ${s.p(ANONYMOUS)}`
			);
	};
	gate(s, outcomeKey, digest, now.toISOString());
	s.cte(
		'used',
		`DELETE FROM sys_challenge WHERE ${challenged(s, guess)} AND ${rate} AND ${GATED} RETURNING 1`
	);
	const email = a.kind === 'email' ? a.value : (inv?.email ?? null),
		phone = a.kind === 'phone' ? a.value : (inv?.phone ?? null);
	const name = defaultName(a);
	// parameters bind as they are named, so only a branch that writes the newcomer names their contact
	const contact = () => ({ email: s.p(email), phone: s.p(phone), name: s.p(name) });
	if (user === undefined && inv !== undefined) {
		birth(
			{
				...contact(),
				kind: s.p(inv.external ? 'external' : 'staff'),
				team: s.p(inv.team),
				party: `${s.p(jsonb(inv.party))}::jsonb`
			},
			`EXISTS (SELECT 1 FROM used) AND EXISTS (SELECT 1 FROM sys_invitation WHERE ${openInvitation(s, inv.id, now)})`
		);
		acceptPieces(s, inv, userId, now, 'EXISTS (SELECT 1 FROM born)', true, writes);
	} else if (signup) {
		birth(
			{ ...contact(), kind: `'external'`, party: `${s.p(jsonb(party))}::jsonb`, signup: 'true' },
			'EXISTS (SELECT 1 FROM used)'
		);
		s.cte('member', 'SELECT id FROM born');
	} else if (user?.kind === 'external' && user.party === null && party !== null) {
		identityPiece(
			s,
			'bound',
			'sys_user',
			`UPDATE sys_user SET party = ${s.p(jsonb(party))}::jsonb, revision = revision + 1
	WHERE id = ${s.p(userId)} AND party IS NULL AND EXISTS (SELECT 1 FROM used)`
		);
		identityHistory(s, 'sys_user', 'bound', now, `member:${userId}`, writes, 0);
	}
	capturePiece(
		s,
		'sess',
		'sys_session',
		`INSERT INTO sys_session ${SESSION_COLUMNS} SELECT v.id, ${s.p(userId)}, v.h, v.via, v.c, v.e, v.r
	FROM (VALUES (${sessionValues(s, now, via, tokenHash, sessionId, sessionMs)})) v(id, h, via, c, e, r)
	WHERE EXISTS (SELECT 1 FROM ${born ? 'member' : 'used'})`,
		{ returning: 'id,"user",expires_at' }
	);
	return {
		chain: s,
		select: sessionOutcome(
			s,
			outcomeKey,
			digest,
			'invalid_code',
			'The code is wrong or has expired.'
		)
	};
};
/** An anonymous user and their one session. */
export const anonymousCommit = (
	user: string,
	session: string,
	tokenHash: string,
	now: Date,
	expiresAt: Date,
	writes: readonly WriteTrigger[] | undefined
): Commit => {
	const s = new IdentityStatement(),
		at = s.p(now.toISOString());
	identityPiece(
		s,
		'born',
		'sys_user',
		`INSERT INTO sys_user (id, name, kind) VALUES (${s.p(user)}, 'Anonymous', ${s.p(ANONYMOUS)})`
	);
	identityHistory(s, 'sys_user', 'born', now, `visitor:${user}`, writes, 0);
	capturePiece(
		s,
		'sess',
		'sys_session',
		`INSERT INTO sys_session ${SESSION_COLUMNS} SELECT ${s.p(session)}, id, ${s.p(tokenHash)}, ${s.p(ANONYMOUS)},
	${at}::timestamptz, ${s.p(expiresAt.toISOString())}::timestamptz, ${at}::timestamptz FROM born`
	);
	return { chain: s, select: '' };
};
/** Moves what an anonymous user (`from`) holds to the account (`to`), and retires the anonymous user. */
export const mergeCommit = (
	m: EngineManifest,
	from: string,
	to: string,
	moves: readonly AnonymousMove[],
	now: Date,
	writes: readonly WriteTrigger[] | undefined
): Commit => {
	const s = new IdentityStatement(),
		anon = `(SELECT id FROM anon)`;
	s.cte(
		'anon',
		`SELECT id FROM sys_user WHERE id = ${s.p(from)} AND kind = ${s.p(ANONYMOUS)} AND id <> ${s.p(to)}`
	);
	for (const { index, model, fk, locks } of moves) {
		const locked = locks.map((lock) => `(NOT ${rowSql(lock, 't', s)})`);
		capturePiece(
			s,
			`move_${index}`,
			model,
			`UPDATE "${model}" t SET "${fk}" = ${s.p(to)} WHERE t."${fk}" = ${anon}${locked.map((l) => ` AND ${l}`).join('')}`,
			{ image: (alias) => storedRowSql(catalog_of(m), model, alias) }
		);
	}
	capturePiece(s, 'gone', 'sys_session', `DELETE FROM sys_session WHERE "user" = ${anon}`);
	identityPiece(
		s,
		'retired',
		'sys_user',
		`UPDATE sys_user SET active = false, revision = revision + 1 WHERE id = ${anon} AND active`
	);
	identityHistory(s, 'sys_user', 'retired', now, `member:${to}`, writes, 0);
	return { chain: s, select: '' };
};
/** The live session a token's hash names, with its active user's last visit and the access settings. */
export const sessionSql = (hash: string, now: Date): Sql => ({
	text: `SELECT s.id, s."user", s.impersonated_by, s.agent, s.via, s.refreshed_at, s.expires_at, u.last_seen,
			coalesce((SELECT value FROM sys_config WHERE key = '${ACCESS_KEY}'), '{}') AS access
		FROM sys_session s JOIN sys_user u ON u.id = s."user"
		WHERE s.token_hash = $1 AND s.expires_at > $2::timestamptz AND u.active`,
	params: [hash, now.toISOString()]
});
/** When a member was last seen. */
export const seenCommit = (user: string, now: Date): Commit => {
	const c = new Chain();
	capturePiece(
		c,
		'seen',
		'sys_user',
		`UPDATE sys_user SET last_seen = ${c.p(now.toISOString())}::timestamptz WHERE id = ${c.p(user)}`
	);
	return { chain: c, select: '' };
};
/** A session slid to a later expiry. */
export const refreshedCommit = (id: string, now: Date, expiresAt: Date): Commit => {
	const c = new Chain();
	capturePiece(
		c,
		'refreshed',
		'sys_session',
		`UPDATE sys_session SET refreshed_at = ${c.p(now.toISOString())}::timestamptz,
			expires_at = ${c.p(expiresAt.toISOString())}::timestamptz WHERE id = ${c.p(id)}`
	);
	return { chain: c, select: '' };
};
/** A session the host mints for an active user, in a conversation (`agent`) when it is the agent's browser. */
export const mintCommit = ({
	user,
	agent,
	sessionId,
	sessionMs,
	tokenHash,
	now,
	outcomeKey,
	digest
}: {
	readonly user: string;
	readonly agent: string | null;
	readonly sessionId: string;
	readonly sessionMs: number;
	readonly tokenHash: string;
	readonly now: Date;
	readonly outcomeKey: string;
	readonly digest: string;
}): IdentityCommit => {
	const s = new IdentityStatement();
	gate(s, outcomeKey, digest, now.toISOString());
	capturePiece(
		s,
		'sess',
		'sys_session',
		`INSERT INTO sys_session (id, "user", token_hash, via, created_at, expires_at, refreshed_at, agent)
	SELECT v.id, u.id, v.h, v.via, v.c, v.e, v.r, ${s.p(agent)}::text FROM sys_user u, (VALUES (${sessionValues(s, now, 'host', tokenHash, sessionId, sessionMs)})) v(id, h, via, c, e, r)
	WHERE u.id = ${s.p(user)} AND u.active AND ${GATED}`,
		{ returning: 'id,"user",expires_at' }
	);
	return {
		chain: s,
		select: sessionOutcome(s, outcomeKey, digest, 'not_found', 'No active member.')
	};
};
/** The session a token's hash names, live or not. */
export const presentedSql = (hash: string): Sql => ({
	text: 'SELECT id,"user" FROM sys_session WHERE token_hash=$1',
	params: [hash]
});
/** Revokes one session. */
export const revokedCommit = (
	id: string,
	hash: string,
	now: Date,
	outcomeKey: string,
	digest: string
): IdentityCommit => {
	const s = new IdentityStatement();
	gate(s, outcomeKey, digest, now.toISOString());
	capturePiece(
		s,
		'gone',
		'sys_session',
		`DELETE FROM sys_session WHERE id=${s.p(id)} AND token_hash=${s.p(hash)} AND ${GATED}`
	);
	return {
		chain: s,
		select: answer(
			s,
			outcomeKey,
			digest,
			`jsonb_build_object('kind','committed','output',jsonb_build_object('sessionId',${s.p(id)}::text,
			'count',(SELECT count(*)::int FROM gone)),'records','[]'::jsonb)`
		)
	};
};
/** The workspace's first administrator, at the proven address `a`; refused where there is one. */
export const founderCommit = ({
	a,
	id,
	name,
	now,
	outcomeKey,
	digest,
	writes
}: {
	readonly a: Address;
	readonly id: string;
	readonly name: string;
	readonly now: Date;
	readonly outcomeKey: string;
	readonly digest: string;
	readonly writes: readonly WriteTrigger[] | undefined;
}): IdentityCommit => {
	const s = new IdentityStatement();
	gate(s, outcomeKey, digest, now.toISOString());
	s.cte(
		'existing',
		`SELECT id FROM sys_user WHERE ${member_column(a, s.p(member_value(a)))} AND admin AND active`
	);
	identityPiece(
		s,
		'ins',
		'sys_user',
		`INSERT INTO sys_user (id, email, phone, name, kind, admin)
		SELECT ${s.p(id)}, ${s.p(a.kind === 'email' ? a.value : null)}, ${s.p(a.kind === 'phone' ? a.value : null)}, ${s.p(name)}, 'staff', true
		WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE admin) AND ${GATED}
		ON CONFLICT (${a.kind === 'email' ? 'lower(email)' : 'phone_key'}) DO UPDATE
		SET admin = true, revision = sys_user.revision + 1
		WHERE sys_user.kind = 'staff' AND sys_user.active AND NOT EXISTS (SELECT 1 FROM sys_user WHERE admin)`
	);
	identityHistory(s, 'sys_user', 'ins', now, 'host', writes, 0);
	s.cte('u', 'SELECT id FROM existing UNION ALL SELECT id FROM ins');
	return {
		chain: s,
		select: answer(
			s,
			outcomeKey,
			digest,
			`CASE WHEN EXISTS (SELECT 1 FROM u) THEN jsonb_build_object('kind','committed','output',
				(SELECT jsonb_build_object('user',id,'count',1) FROM u LIMIT 1),
				'records','[]'::jsonb) ELSE ${s.p({
					kind: 'refused',
					code: 'forbidden',
					message: 'This workspace already has an administrator.'
				})}::jsonb END`
		)
	};
};

/** What the workspace keeps on self sign-up: closed, or not set. */
export const signupConfigSql = (): Sql => ({
	text: `SELECT value FROM sys_config WHERE key = '${SIGNUP_KEY}'`,
	params: []
});
