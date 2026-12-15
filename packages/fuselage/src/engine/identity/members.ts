// Member administration: invitations, the admin flag with its `last_admin` guard, (de)activation,
// member team selection and API keys. Policies are source declarations; teams are `sys_team` rows.
import type { Json } from '../../decl/values.ts';
import { audited, auditActor } from '../audit-operation.ts';
import { Audit } from '../audit.ts';
import { type AuditActor, DbError, type Lock } from '@norbital-ai/host-api';
import { randomBytes } from 'node:crypto';
import { same_secret } from '../crypto.ts';
import { under } from '../../protocol/wire.ts';
import { Effect, Result, Schema } from 'effect';
import { LIMITS, type Authority } from '../contracts.ts';
import { IdentityRefusal, type EngineError } from '../errors.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../db/captured.ts';
import { ADDRESS_HINT, digits, parse_address, type Address } from './address.ts';
import { writerOf } from '../runs/queue.ts';
import { Chain } from '../write/sql.ts';
import {
	identityPort,
	identityRow,
	InvitationSchema,
	acceptPieces,
	by,
	identityHistory,
	identityPiece,
	jsonb,
	refuse,
	requireAdmin,
	sha256,
	SIGNUP_KEY,
	IdentityStatement,
	type IdentityHost
} from './session.ts';
const INVITE_MS = 7 * 24 * 3600000;
/** Serializes every change to who is an active admin, so the count assert sees the other writer. */
const ADMINS: Lock = { advisory: ['sys_user.admins'] };
function write<A extends typeof CapturedResult.Type>(
	h: IdentityHost,
	s: IdentityStatement,
	schema: Schema.Decoder<A>,
	select = '',
	lock?: Lock
): Effect.Effect<A, EngineError> {
	return Effect.gen(function* (): Effect.fn.Return<A, EngineError> {
		const text = s.sql('1').text;
		const audit = h.audit ?? (yield* Audit);
		const member = s.params.find(
			(value) => typeof value === 'string' && value.startsWith('member:')
		);
		const actor: AuditActor =
			s.auditActor !== undefined
				? auditActor(s.auditActor)
				: typeof member === 'string'
					? { kind: 'member', id: member.slice(7), label: null }
					: { kind: 'system', id: 'host', label: null };
		const safe = s.params.map((value) =>
			typeof value === 'string' && (/^[0-9a-f]{64}$/i.test(value) || value.startsWith('nbk_'))
				? '[credential redacted]'
				: value
		);
		let out: A | undefined;
		yield* audited(
			h.db,
			{
				category: 'identity',
				action:
					(/\b(?:INTO|UPDATE|FROM)\s+(sys_[a-z_]+)/i.exec(text)?.[1] ?? 'identity') + '.mutate',
				actor,
				payload: { parameters: safe }
			},
			nativeCommit(
				(statement) => h.db.write(statement, lock),
				h.publication,
				s,
				schema,
				select
			).pipe(
				Effect.tap((answer) =>
					Effect.sync(() => {
						out = answer;
					})
				),
				// Captures can contain credential hashes; the audit keeps the redacted request metadata.
				Effect.as(null)
			)
		).pipe(Effect.provideService(Audit, audit));
		if (out === undefined)
			return yield* Effect.fail(
				FuselageError.make('corrupt', 'commit', 'an identity mutation returned no answer')
			);
		return out;
	}).pipe(
		Effect.catchTag('DbError', (error): Effect.Effect<never, DbError | IdentityRefusal> =>
			error.sqlstate === '23514'
				? Effect.fail(
						refuse('check', 'A member rule refused the change (only staff can be administrators).')
					)
				: Effect.fail(error)
		)
	);
}
/** The team foreign key refused the write: one of `teams` is no team. */
const noTeam =
	(...teams: readonly (string | null | undefined)[]) =>
	<E>(error: E): E | IdentityRefusal =>
		error instanceof DbError && error.sqlstate === '23503'
			? refuse(
					'not_found',
					`There is no team '${[...new Set(teams.filter((team) => team != null))].join("' or '")}'.`
				)
			: error;
// ── invitations ──
/** An invitation names its person by email, by mobile number (international form), or both; the link goes to each. */
type InviteInput = {
	email?: string;
	phone?: string;
	team?: string;
	external?: boolean;
	party?: {
		model: string;
		id: string;
	};
};
/** The same invitation input for native forms and confirmed `act` batches. Never accepts policy assignments. */
export const InvitationInput = Schema.Record(Schema.String, Schema.Json)
	.check(Schema.makeFilter((input) => !('assignments' in input) && !('policies' in input)))
	.pipe(
		Schema.decodeTo(
			Schema.Struct({
				email: Schema.optionalKey(Schema.NonEmptyString),
				phone: Schema.optionalKey(Schema.NonEmptyString),
				team: Schema.optionalKey(Schema.NonEmptyString),
				external: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
				party: Schema.optionalKey(
					Schema.Struct({ model: Schema.NonEmptyString, id: Schema.NonEmptyString })
				)
			}).check(Schema.makeFilter((input) => input.email !== undefined || input.phone !== undefined))
		)
	);
const deliver = Effect.fn('Fuselage.deliver')(function* (
	h: IdentityHost,
	to: readonly Address[],
	id: string
) {
	const link = under(h.public_url, `/invite/${id}`);
	for (const a of to) {
		const sent =
			a.kind === 'email'
				? yield* identityPort('email', h.mail, LIMITS.callMs.other, (mail, signal) =>
						mail.send(
							'email',
							{
								to: a.value,
								subject: 'You are invited to a workspace',
								text: `Accept your invitation: ${link}`,
								link
							},
							signal
						)
					)
				: yield* identityPort('sms', h.sms, LIMITS.callMs.other, (sms, signal) =>
						sms.send(
							'sms',
							{
								to: a.value,
								text: `You are invited to a workspace. Accept your invitation: ${link}`
							},
							signal
						)
					);
		if (Result.isFailure(sent)) {
			yield* Effect.logWarning('Invitation delivery failed', {
				channel: a.kind,
				reason: sent.failure
			});
			return yield* Effect.fail(
				refuse('upstream', 'The invitation could not be delivered. Resend it from Invitations.')
			);
		}
	}
});
/** The addresses an invitation names, parsed; `null` when one is malformed or there is none. */
function addressesOf(input: { email?: string | null; phone?: string | null }): Address[] | null {
	const typed = [input.email, input.phone].filter(
		(x): x is string => typeof x === 'string' && x.trim() !== ''
	);
	const parsed: Address[] = [];
	for (const value of typed) {
		const address = parse_address(value);
		if (address === null || parsed.some((other) => other.kind === address.kind)) return null;
		parsed.push(address);
	}
	return parsed.length === 0 ? null : parsed;
}
/** Admin-only; never sets `admin`. The notice's link is built from the host's public origin. */
export const invite = Effect.fn('Fuselage.invite')(function* (
	h: IdentityHost,
	auth: Authority,
	input: InviteInput
) {
	const result = yield* inviteMany(h, auth, [input]);
	if (result.failed.length !== 0)
		return yield* Effect.fail(
			refuse(
				'upstream',
				'The invitation was saved, but delivery failed. Resend it from Invitations.'
			)
		);
	const id = result.ids[0];
	if (id === undefined)
		return yield* Effect.fail(
			FuselageError.make('corrupt', 'commit', 'an invitation returned no id')
		);
	return { id };
});
/** Validate the entire batch before saving; all invitations commit together. */
export const inviteMany = Effect.fn('Fuselage.inviteMany')(function* (
	h: IdentityHost,
	auth: Authority,
	inputs: readonly InviteInput[]
) {
	yield* requireAdmin(auth);
	if (inputs.length === 0 || inputs.length > 1000)
		return yield* Effect.fail(refuse('check', 'Invite between 1 and 1000 people at once.'));
	const prepared: { input: InviteInput; to: Address[]; id: string }[] = [];
	const seen = new Set<string>();
	for (const input of inputs) {
		const to = addressesOf(input);
		if (to === null) return yield* Effect.fail(refuse('check', ADDRESS_HINT));
		for (const address of to) {
			const key = `${address.kind}:${address.value.toLowerCase()}`;
			if (seen.has(key))
				return yield* Effect.fail(
					refuse('check', 'An address appears more than once in the invitation batch.')
				);
			seen.add(key);
		}
		prepared.push({ input, to, id: yield* h.crypto.uuidV7() });
	}
	const now = yield* h.now,
		s = new IdentityStatement();
	const values = prepared.map(
		({
			input,
			to,
			id
		}) => `(${s.p(id)}, ${s.p(to.find((a) => a.kind === 'email')?.value ?? null)}, ${s.p(to.find((a) => a.kind === 'phone')?.value ?? null)},
		${s.p(input.team ?? null)}, ${s.p(input.external === true)}, ${s.p(jsonb(input.party))}::jsonb,
		${s.p(auth.actor.kind === 'member' ? auth.actor.id : null)}, ${s.p(new Date(now.getTime() + INVITE_MS).toISOString())}::timestamptz)`
	);
	identityPiece(
		s,
		'ins',
		'sys_invitation',
		`INSERT INTO sys_invitation (id, email, phone, team, external, party, invited_by, expires_at)
	VALUES ${values.join(',')}`
	);
	identityHistory(s, 'sys_invitation', 'ins', now, by(auth), h.writes, writerOf(auth).depth);
	yield* write(h, s, CapturedResult).pipe(
		Effect.mapError(noTeam(...inputs.map((input) => input.team)))
	);
	const failed: string[] = [];
	for (let offset = 0; offset < prepared.length; offset += 20) {
		const batch = prepared.slice(offset, offset + 20);
		const deliveries = yield* Effect.forEach(
			batch,
			({ to, id }) =>
				Effect.result(deliver(h, to, id)).pipe(Effect.map((result) => ({ id, result }))),
			{ concurrency: 'unbounded' }
		);
		for (const { id, result } of deliveries) if (Result.isFailure(result)) failed.push(id);
	}
	return { ids: prepared.map(({ id }) => id), failed };
});
/** Inspecting the link never consumes or changes it. */
export const inspectInvitation = Effect.fn('Fuselage.inspectInvitation')(function* (
	h: IdentityHost,
	id: string
) {
	const [rows] = yield* h.db.read([
		{
			text: 'SELECT email, phone, team, external, expires_at, accepted_at, revoked_at FROM sys_invitation WHERE id = $1',
			params: [id]
		}
	]);
	if (rows === undefined)
		return yield* FuselageError.make(
			'corrupt',
			'decode',
			'The invitation query returned no result.'
		);
	const r = yield* identityRow(
		Schema.UndefinedOr(
			Schema.Struct({
				email: Schema.NullOr(Schema.String),
				phone: Schema.NullOr(Schema.String),
				team: Schema.NullOr(Schema.String),
				external: Schema.Boolean,
				expires_at: Schema.String,
				accepted_at: Schema.NullOr(Schema.String),
				revoked_at: Schema.NullOr(Schema.String)
			})
		),
		rows.rows[0]
	);
	if (r === undefined) return null;
	const status =
		r.accepted_at !== null
			? 'accepted'
			: r.revoked_at !== null
				? 'revoked'
				: Date.parse(r.expires_at) <= (yield* h.now).getTime()
					? 'expired'
					: 'open';
	return { email: r.email, phone: r.phone, team: r.team, external: r.external, status };
});
/**
 * Only a session for an invited address (the member's email or their number) accepts; the member's team, kind and party land in one act. An
 * expired, revoked or used invitation refuses `expired` and is left as it was.
 */
export const acceptInvitation = Effect.fn('Fuselage.acceptInvitation')(function* (
	h: IdentityHost,
	session: {
		user: string;
	},
	id: string
) {
	const now = yield* h.now;
	const [invs, users] = yield* h.db.read([
		{
			text: 'SELECT id, email, phone, team, external, party, expires_at, accepted_at, revoked_at FROM sys_invitation WHERE id = $1',
			params: [id]
		},
		{ text: 'SELECT email, phone FROM sys_user WHERE id = $1 AND active', params: [session.user] }
	]);
	if (invs === undefined || users === undefined)
		return yield* FuselageError.make(
			'corrupt',
			'decode',
			'The invitation acceptance query returned no result.'
		);
	const inv = yield* identityRow(
		Schema.UndefinedOr(
			Schema.Struct({
				...InvitationSchema.fields,
				expires_at: Schema.String,
				accepted_at: Schema.NullOr(Schema.String),
				revoked_at: Schema.NullOr(Schema.String)
			})
		),
		invs.rows[0]
	);
	const member = yield* identityRow(
		Schema.UndefinedOr(
			Schema.Struct({ email: Schema.NullOr(Schema.String), phone: Schema.NullOr(Schema.String) })
		),
		users.rows[0]
	);
	if (inv === undefined) return yield* Effect.fail(refuse('not_found', 'No such invitation.'));
	const sameEmail =
		member?.email != null &&
		inv.email !== null &&
		member.email.toLowerCase() === inv.email.toLowerCase();
	const samePhone =
		member?.phone != null && inv.phone !== null && digits(member.phone) === digits(inv.phone);
	if (!sameEmail && !samePhone)
		return yield* Effect.fail(refuse('forbidden', 'This invitation is for another address.'));
	if (
		inv.accepted_at !== null ||
		inv.revoked_at !== null ||
		Date.parse(inv.expires_at) <= now.getTime()
	)
		return yield* Effect.fail(refuse('expired', 'This invitation has expired.'));
	const s = new IdentityStatement();
	acceptPieces(s, inv, session.user, now, 'true', false, h.writes);
	const result = yield* write(h, s, CapturedResult);
	if (!result.captured.some((row) => row.model === 'sys_user'))
		return yield* Effect.fail(refuse('expired', 'This invitation has expired.'));
	return null;
});
export const revokeInvitation = Effect.fn('Fuselage.revokeInvitation')(function* (
	h: IdentityHost,
	auth: Authority,
	id: string
) {
	yield* requireAdmin(auth);
	const s = new IdentityStatement(),
		now = yield* h.now;
	identityPiece(
		s,
		'u',
		'sys_invitation',
		`UPDATE sys_invitation SET revoked_at = ${s.p(now.toISOString())}::timestamptz, revision = revision + 1
	WHERE id = ${s.p(id)} AND accepted_at IS NULL AND revoked_at IS NULL`
	);
	identityHistory(s, 'sys_invitation', 'u', now, by(auth), h.writes, writerOf(auth).depth);
	const result = yield* write(h, s, CapturedResult);
	if (result.captured.length === 0)
		return yield* Effect.fail(refuse('not_found', 'No open invitation.'));
	return null;
});
/**
 * `sys_invitation.resend`: an invitation not yet accepted or revoked (expired included) gets a fresh 7-day
 * expiry and its notice again.
 */
export const resendInvitation = Effect.fn('Fuselage.resendInvitation')(function* (
	h: IdentityHost,
	auth: Authority,
	id: string
) {
	yield* requireAdmin(auth);
	const s = new IdentityStatement(),
		now = yield* h.now;
	identityPiece(
		s,
		'u',
		'sys_invitation',
		`UPDATE sys_invitation SET expires_at = ${s.p(new Date(now.getTime() + INVITE_MS).toISOString())}::timestamptz, revision = revision + 1
	WHERE id = ${s.p(id)} AND accepted_at IS NULL AND revoked_at IS NULL`
	);
	identityHistory(s, 'sys_invitation', 'u', now, by(auth), h.writes, writerOf(auth).depth);
	const result = yield* write(
		h,
		s,
		Schema.Struct({
			...CapturedResult.fields,
			rows: Schema.Array(
				Schema.Struct({ email: Schema.NullOr(Schema.String), phone: Schema.NullOr(Schema.String) })
			)
		}),
		"(SELECT coalesce(jsonb_agg(jsonb_build_object('email', n->>'email', 'phone', n->>'phone')), '[]'::jsonb) FROM u) AS rows"
	);
	const row = result.rows[0];
	if (row === undefined) return yield* Effect.fail(refuse('not_found', 'No open invitation.'));
	const addresses = addressesOf(row);
	if (addresses === null) return yield* Effect.fail(refuse('check', ADDRESS_HINT));
	yield* deliver(h, addresses, id);
	return null;
});
/**
 * Opens or closes self sign-up (the workspace's `signup`): a runtime switch an administrator flips without a release.
 * Closed, only members and invited addresses sign in.
 */
export const setSignup = Effect.fn('Fuselage.setSignup')(function* (
	h: IdentityHost,
	auth: Authority,
	open: boolean
) {
	yield* requireAdmin(auth);
	if (h.signup === undefined)
		return yield* Effect.fail(refuse('not_found', 'This workspace declares no sign-up.'));
	const s = new IdentityStatement();
	s.cte(
		'signup',
		open
			? `DELETE FROM sys_config WHERE key = '${SIGNUP_KEY}' RETURNING key`
			: `INSERT INTO sys_config (key, value) VALUES ('${SIGNUP_KEY}', 'closed') ON CONFLICT (key) DO UPDATE SET value = 'closed' RETURNING key`
	);
	yield* nativeCommit(h.db.write, h.publication, s, CapturedResult);
	return null;
});
const setFlag = Effect.fn('Fuselage.setFlag')(function* (
	h: IdentityHost,
	auth: Authority,
	user: string,
	flag: 'admin' | 'active',
	value: boolean
) {
	yield* requireAdmin(auth);
	const s = new IdentityStatement(),
		u = s.p(user),
		now = yield* h.now;
	const keep = value
		? 'true'
		: `EXISTS (SELECT 1 FROM sys_user WHERE admin AND active AND id <> ${u})`;
	identityPiece(
		s,
		'changed',
		'sys_user',
		`UPDATE sys_user SET ${flag} = ${s.p(value)}, revision = revision + 1
	WHERE id = ${u} AND (NOT (admin AND active) OR ${keep})`
	);
	identityHistory(s, 'sys_user', 'changed', now, by(auth), h.writes, writerOf(auth).depth);
	if (flag === 'active' && !value) {
		s.cte(
			'push',
			`DELETE FROM fus_push_subscriptions WHERE "user" = ${u} AND EXISTS (SELECT 1 FROM changed)`
		);
		s.cte(
			'agent_notify',
			`DELETE FROM fus_conversation_notify WHERE member = ${u} AND EXISTS (SELECT 1 FROM changed)`
		);
	}
	const result = yield* write(
		h,
		s,
		Schema.Struct({ ...CapturedResult.fields, found: Schema.Boolean }),
		`EXISTS (SELECT 1 FROM sys_user WHERE id = ${u}) AS found`,
		ADMINS
	);
	if (result.captured.some((row) => row.model === 'sys_user')) return null;
	return yield* Effect.fail(
		result.found
			? refuse('last_admin', 'The workspace must keep an active administrator.')
			: refuse('not_found', 'No such member.')
	);
});
export const setAdmin = (h: IdentityHost, auth: Authority, user: string, admin: boolean) =>
	setFlag(h, auth, user, 'admin', admin);
export const deactivate = (h: IdentityHost, auth: Authority, user: string) =>
	setFlag(h, auth, user, 'active', false);
export const reactivate = (h: IdentityHost, auth: Authority, user: string) =>
	setFlag(h, auth, user, 'active', true);
/**
 * Changes whether a member is staff or external. Moving an administrator to `external` also clears `admin`
 * (since only staff can be administrators) and still respects the `last_admin` guard.
 */
export const setKind = Effect.fn('Fuselage.setKind')(function* (
	h: IdentityHost,
	auth: Authority,
	user: string,
	kind: 'staff' | 'external'
) {
	yield* requireAdmin(auth);
	const s = new IdentityStatement(),
		u = s.p(user),
		now = yield* h.now;
	const keep =
		kind === 'staff'
			? 'true'
			: `EXISTS (SELECT 1 FROM sys_user WHERE admin AND active AND id <> ${u})`;
	const setClause =
		kind === 'external'
			? `kind = ${s.p(kind)}, admin = false, revision = revision + 1`
			: `kind = ${s.p(kind)}, revision = revision + 1`;
	identityPiece(
		s,
		'changed',
		'sys_user',
		`UPDATE sys_user SET ${setClause}
	WHERE id = ${u} AND kind <> 'anonymous' AND (NOT (admin AND active) OR ${keep})`
	);
	identityHistory(s, 'sys_user', 'changed', now, by(auth), h.writes, writerOf(auth).depth);
	const result = yield* write(
		h,
		s,
		Schema.Struct({ ...CapturedResult.fields, found: Schema.Boolean }),
		`EXISTS (SELECT 1 FROM sys_user WHERE id = ${u} AND kind <> 'anonymous') AS found`,
		ADMINS
	);
	if (result.captured.some((row) => row.model === 'sys_user')) return null;
	return yield* Effect.fail(
		result.found
			? refuse('last_admin', 'The workspace must keep an active administrator.')
			: refuse('not_found', 'No such member.')
	);
});
// ── verified email change: stored in `sys_config` under `email_change:<userId>`, confirmed via emailed link ──
export const EMAIL_CHANGE_PREFIX = 'email_change:';
export const PendingEmailChangeSchema = Schema.Struct({
	email: Schema.NonEmptyString,
	hash: Schema.NonEmptyString,
	expires_at: Schema.NonEmptyString
});
const decodePendingEmailChange = Schema.decodeUnknownOption(
	Schema.fromJsonString(PendingEmailChangeSchema)
);
const EMAIL_CHANGE_MS = 7 * 24 * 3600000;
const parseEmailChangeToken = (token: string): { user: string; secret: string } | null => {
	const dot = token.lastIndexOf('.');
	if (dot <= 0 || dot >= token.length - 1) return null;
	const user = token.slice(0, dot);
	const secret = token.slice(dot + 1);
	if (user.trim() === '' || secret.length < 16) return null;
	return { user, secret };
};
/**
 * Records a pending email change for a member and emails a verification link to the new address.
 * The member's `sys_user.email` is updated only once the link is confirmed.
 */
export const requestEmailChange = Effect.fn('Fuselage.requestEmailChange')(function* (
	h: IdentityHost,
	auth: Authority,
	user: string,
	typed: string
) {
	yield* requireAdmin(auth);
	const parsed = parse_address(typed.trim());
	if (parsed === null || parsed.kind !== 'email')
		return yield* Effect.fail(refuse('check', 'Enter a valid email address.'));
	const [users, taken] = yield* h.db.read([
		{
			text: `SELECT id, email, name FROM sys_user WHERE id = $1 AND kind <> 'anonymous'`,
			params: [user]
		},
		{
			text: `SELECT id FROM sys_user WHERE lower(email) = $1 AND id <> $2 LIMIT 1`,
			params: [parsed.value.toLowerCase(), user]
		}
	]);
	const member = yield* identityRow(
		Schema.UndefinedOr(
			Schema.Struct({
				id: Schema.String,
				email: Schema.NullOr(Schema.String),
				name: Schema.NullOr(Schema.String)
			})
		),
		users?.rows[0]
	);
	if (member === undefined) return yield* Effect.fail(refuse('not_found', 'No such member.'));
	if (member.email !== null && member.email.toLowerCase() === parsed.value.toLowerCase())
		return yield* Effect.fail(refuse('check', 'This member already uses that email address.'));
	if ((taken?.rows.length ?? 0) > 0)
		return yield* Effect.fail(refuse('check', 'Another member already uses this email address.'));
	const now = yield* h.now;
	const tokenSecret = randomBytes(32).toString('base64url');
	const expiresAt = new Date(now.getTime() + EMAIL_CHANGE_MS).toISOString();
	const payload = JSON.stringify({
		email: parsed.value,
		hash: sha256(tokenSecret),
		expires_at: expiresAt
	});
	const key = `${EMAIL_CHANGE_PREFIX}${user}`;
	const s = new IdentityStatement(auth.actor);
	s.cte(
		'pending',
		`INSERT INTO sys_config (key, value) VALUES (${s.p(key)}, ${s.p(payload)})
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value RETURNING key`
	);
	yield* write(h, s, CapturedResult);
	const link = under(h.public_url, `/verify-email/${encodeURIComponent(`${user}.${tokenSecret}`)}`);
	const sent = yield* identityPort('email', h.mail, LIMITS.callMs.other, (mail, signal) =>
		mail.send(
			'email',
			{
				to: parsed.value,
				subject: 'Verify your new email address',
				text: `Confirm your email address change: ${link}`,
				link
			},
			signal
		)
	);
	if (Result.isFailure(sent)) {
		yield* Effect.logWarning('Email change verification delivery failed', {
			user,
			reason: sent.failure
		});
		return yield* Effect.fail(
			refuse(
				'upstream',
				'The pending email change was saved, but the verification email could not be delivered. Try resending it.'
			)
		);
	}
	return { email: parsed.value, expires_at: expiresAt };
});
export const cancelEmailChange = Effect.fn('Fuselage.cancelEmailChange')(function* (
	h: IdentityHost,
	auth: Authority,
	user: string
) {
	yield* requireAdmin(auth);
	const key = `${EMAIL_CHANGE_PREFIX}${user}`;
	const s = new IdentityStatement(auth.actor);
	s.cte('removed', `DELETE FROM sys_config WHERE key = ${s.p(key)} RETURNING key`);
	yield* write(h, s, CapturedResult);
	return null;
});
/** Inspecting an email-change link never consumes or changes it. */
export const inspectEmailChange = Effect.fn('Fuselage.inspectEmailChange')(function* (
	h: IdentityHost,
	token: string
) {
	const parsed = parseEmailChangeToken(token);
	if (parsed === null) return null;
	const key = `${EMAIL_CHANGE_PREFIX}${parsed.user}`;
	const [configs, users] = yield* h.db.read([
		{ text: 'SELECT value FROM sys_config WHERE key = $1', params: [key] },
		{
			text: `SELECT name FROM sys_user WHERE id = $1 AND kind <> 'anonymous'`,
			params: [parsed.user]
		}
	]);
	const raw = yield* identityRow(
		Schema.UndefinedOr(Schema.Struct({ value: Schema.String })),
		configs?.rows[0]
	);
	const member = yield* identityRow(
		Schema.UndefinedOr(Schema.Struct({ name: Schema.NullOr(Schema.String) })),
		users?.rows[0]
	);
	if (raw === undefined || member === undefined) return null;
	const pending = decodePendingEmailChange(raw.value);
	if (pending._tag === 'None' || !same_secret(sha256(parsed.secret), pending.value.hash))
		return null;
	const status =
		Date.parse(pending.value.expires_at) <= (yield* h.now).getTime() ? 'expired' : 'open';
	return { email: pending.value.email, name: member.name, status } as const;
});
/** Confirms a pending email change and updates `sys_user.email` atomically. */
export const confirmEmailChange = Effect.fn('Fuselage.confirmEmailChange')(function* (
	h: IdentityHost,
	token: string
) {
	const parsed = parseEmailChangeToken(token);
	if (parsed === null)
		return yield* Effect.fail(
			refuse('not_found', 'This verification link is invalid or already used.')
		);
	const key = `${EMAIL_CHANGE_PREFIX}${parsed.user}`;
	const [configs] = yield* h.db.read([
		{ text: 'SELECT value FROM sys_config WHERE key = $1', params: [key] }
	]);
	const raw = yield* identityRow(
		Schema.UndefinedOr(Schema.Struct({ value: Schema.String })),
		configs?.rows[0]
	);
	if (raw === undefined)
		return yield* Effect.fail(
			refuse('not_found', 'This verification link is invalid or already used.')
		);
	const pending = decodePendingEmailChange(raw.value);
	if (pending._tag === 'None' || !same_secret(sha256(parsed.secret), pending.value.hash))
		return yield* Effect.fail(
			refuse('not_found', 'This verification link is invalid or already used.')
		);
	const now = yield* h.now;
	if (Date.parse(pending.value.expires_at) <= now.getTime())
		return yield* Effect.fail(refuse('expired', 'This verification link has expired.'));
	const s = new IdentityStatement();
	identityPiece(
		s,
		'u',
		'sys_user',
		`UPDATE sys_user SET email = ${s.p(pending.value.email)}, revision = revision + 1
		WHERE id = ${s.p(parsed.user)} AND kind <> 'anonymous'`
	);
	identityHistory(s, 'sys_user', 'u', now, `member:${parsed.user}`, h.writes, 0);
	s.cte(
		'clear',
		`DELETE FROM sys_config WHERE key = ${s.p(key)} AND EXISTS (SELECT 1 FROM u) RETURNING key`
	);
	const result = yield* write(h, s, CapturedResult).pipe(
		Effect.catch((e) =>
			e instanceof DbError && e.sqlstate === '23505'
				? Effect.fail(refuse('check', 'Another member already uses this email address.'))
				: Effect.fail(e)
		)
	);
	if (!result.captured.some((row) => row.model === 'sys_user'))
		return yield* Effect.fail(refuse('not_found', 'No such member.'));
	return { email: pending.value.email };
});
export const assign_team = Effect.fn('Fuselage.assign_team')(function* (
	h: IdentityHost,
	auth: Authority,
	user: string,
	team: string | null
) {
	yield* requireAdmin(auth);
	const s = new IdentityStatement();
	identityPiece(
		s,
		'u',
		'sys_user',
		`UPDATE sys_user SET team = ${s.p(team)}, revision = revision + 1 WHERE id = ${s.p(user)}`
	);
	const now = yield* h.now;
	identityHistory(s, 'sys_user', 'u', now, by(auth), h.writes, writerOf(auth).depth);
	const result = yield* write(h, s, CapturedResult).pipe(Effect.mapError(noTeam(team)));
	if (!result.captured.some((row) => row.model === 'sys_user'))
		return yield* Effect.fail(refuse('not_found', 'No such member.'));
	return null;
});
/**
 * Sets a member's conversation handles: the mobile number a private envoy knows them by on WhatsApp (international
 * form, stored as `+` and its digits), their Telegram handle, their Slack member id (`U…`/`W…`) and Discord user id (its
 * digits). A key left out keeps its value; `null` or `''` clears it. A number another member holds is refused.
 */
export const setHandles = Effect.fn('Fuselage.setHandles')(function* (
	h: IdentityHost,
	auth: Authority,
	user: string,
	input: {
		phone?: string | null;
		telegram?: string | null;
		slack?: string | null;
		discord?: string | null;
	}
) {
	yield* requireAdmin(auth);
	const typed = input.phone?.trim() ?? '';
	const phone = typed === '' ? null : parse_address(typed);
	if (typed !== '' && phone?.kind !== 'phone')
		return yield* Effect.fail(
			refuse('check', 'Enter a mobile number with its country code (+65 8123 4567).')
		);
	const telegram = input.telegram?.trim().replace(/^@/, '') || null;
	const slack = input.slack?.trim().replace(/^@/, '').toUpperCase() || null,
		discord = input.discord?.trim().replace(/^@/, '') || null;
	if (slack !== null && !/^[UW][A-Z0-9]{2,}$/.test(slack))
		return yield* Effect.fail(
			refuse('check', 'Enter a Slack member id (U…), from their profile’s “Copy member ID”.')
		);
	if (discord !== null && !/^\d{15,25}$/.test(discord))
		return yield* Effect.fail(
			refuse('check', 'Enter a Discord user id (its digits), from “Copy User ID”.')
		);
	const s = new IdentityStatement();
	const set = [
		...(input.phone === undefined ? [] : [`phone = ${s.p(phone?.value ?? null)}`]),
		...(input.telegram === undefined ? [] : [`telegram = ${s.p(telegram)}`]),
		...(input.slack === undefined ? [] : [`slack = ${s.p(slack)}`]),
		...(input.discord === undefined ? [] : [`discord = ${s.p(discord)}`])
	];
	if (set.length === 0) return yield* Effect.fail(refuse('check', 'Nothing to change.'));
	return yield* Effect.gen(function* () {
		identityPiece(
			s,
			'u',
			'sys_user',
			`UPDATE sys_user SET ${set.join(', ')}, revision = revision + 1 WHERE id = ${s.p(user)}`
		);
		const now = yield* h.now;
		identityHistory(s, 'sys_user', 'u', now, by(auth), h.writes, writerOf(auth).depth);
		const result = yield* write(h, s, CapturedResult);
		if (!result.captured.some((row) => row.model === 'sys_user'))
			return yield* Effect.fail(refuse('not_found', 'No such member.'));
		return null;
	}).pipe(
		Effect.catch((e) =>
			Effect.gen(function* () {
				if (e instanceof DbError && e.sqlstate === '23505')
					return yield* Effect.fail(refuse('check', 'Another member has this mobile number.'));
				return yield* Effect.fail(e);
			})
		)
	);
});
// ── API keys: `nbk_<prefix>_<secret>`, stored as SHA-256, shown once ──
const secret = () => randomBytes(32).toString('base64url');
const prefixOf = () => randomBytes(6).toString('hex');
export const issueKey = Effect.fn('Fuselage.issueKey')(function* (
	h: IdentityHost,
	auth: Authority,
	name: string,
	team: string | null = null
) {
	yield* requireAdmin(auth);
	const id = yield* h.crypto.uuidV7(),
		prefix = prefixOf(),
		key = `nbk_${prefix}_${secret()}`,
		s = new IdentityStatement(auth.actor);
	capturePiece(
		s,
		'issued',
		'sys_api_key',
		`INSERT INTO sys_api_key (id, name, prefix, hash, team, created_by)
	VALUES (${s.p(id)}, ${s.p(name)}, ${s.p(prefix)}, ${s.p(sha256(key))}, ${s.p(team)}, ${s.p(auth.actor.kind === 'member' ? auth.actor.id : null)})`
	);
	yield* write(h, s, CapturedResult).pipe(Effect.mapError(noTeam(team)));
	return { id, key };
});
/** A new secret under the same principal; the revision moves, so a cached Authority for the old one is never hit. */
export const rotateKey = Effect.fn('Fuselage.rotateKey')(function* (
	h: IdentityHost,
	auth: Authority,
	id: string
) {
	yield* requireAdmin(auth);
	const prefix = prefixOf(),
		key = `nbk_${prefix}_${secret()}`,
		s = new IdentityStatement(auth.actor);
	capturePiece(
		s,
		'rotated',
		'sys_api_key',
		`UPDATE sys_api_key SET prefix = ${s.p(prefix)}, hash = ${s.p(sha256(key))}, revision = revision + 1
	WHERE id = ${s.p(id)} AND revoked_at IS NULL`
	);
	const result = yield* write(h, s, CapturedResult);
	if (result.captured.length === 0) return yield* Effect.fail(refuse('not_found', 'No such key.'));
	return { key };
});
export const revokeKey = Effect.fn('Fuselage.revokeKey')(function* (
	h: IdentityHost,
	auth: Authority,
	id: string
) {
	yield* requireAdmin(auth);
	const s = new IdentityStatement(auth.actor);
	capturePiece(
		s,
		'revoked',
		'sys_api_key',
		`UPDATE sys_api_key SET revoked_at = ${s.p((yield* h.now).toISOString())}::timestamptz, revision = revision + 1
	WHERE id = ${s.p(id)} AND revoked_at IS NULL`
	);
	const result = yield* write(h, s, CapturedResult);
	if (result.captured.length === 0) return yield* Effect.fail(refuse('not_found', 'No such key.'));
	return null;
});
const KEY_USE_MS = 24 * 3600000;
/**
 * `Authorization: Bearer nbk_<prefix>_<secret>` → the key's id and whether its use is due a record (`keyUsed`), or
 * `null` (unknown, revoked or wrong secret).
 */
export const authenticateKey = Effect.fn('Fuselage.authenticateKey')(function* (
	h: IdentityHost,
	bearer: string
) {
	const prefix = /^nbk_([0-9a-f]{12})_[A-Za-z0-9_-]{43}$/.exec(bearer)?.[1];
	if (prefix === undefined) return null;
	const [rows] = yield* h.db.read([
		{
			text: 'SELECT id, hash, last_used_at FROM sys_api_key WHERE prefix = $1 AND revoked_at IS NULL',
			params: [prefix]
		}
	]);
	if (rows === undefined)
		return yield* FuselageError.make(
			'corrupt',
			'decode',
			'The API key authentication query returned no result.'
		);
	const r = yield* identityRow(
		Schema.UndefinedOr(
			Schema.Struct({
				id: Schema.String,
				hash: Schema.String,
				last_used_at: Schema.NullOr(Schema.String)
			})
		),
		rows.rows[0]
	);
	if (r === undefined || !same_secret(sha256(bearer), r.hash)) return null;
	const due =
		r.last_used_at === null || (yield* h.now).getTime() - Date.parse(r.last_used_at) >= KEY_USE_MS;
	return { id: r.id, due };
});
/** Records that a key signed a request, at most once a day: its revision stays, so nothing its holder has open ends. */
export const keyUsed = Effect.fn('Fuselage.keyUsed')(function* (h: IdentityHost, id: string) {
	const at = yield* h.now,
		c = new Chain();
	capturePiece(
		c,
		'used',
		'sys_api_key',
		`UPDATE sys_api_key SET last_used_at = ${c.p(at.toISOString())}::timestamptz
	WHERE id = ${c.p(id)} AND (last_used_at IS NULL OR last_used_at <= ${c.p(new Date(at.getTime() - KEY_USE_MS).toISOString())}::timestamptz)`
	);
	yield* nativeCommit(h.db.write, h.publication, c, CapturedResult);
});
