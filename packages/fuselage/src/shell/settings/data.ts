// Administrator settings reads and decoded identity/secret operations.
import { sql } from '../../engine/db/sql.ts';
import { Effect, Schema } from 'effect';
import type { EngineError } from '../../engine/errors.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { SecretsShape } from '../../engine/secrets.ts';
import type { EngineManifest } from '../../engine/manifest.ts';
import type { Authority } from '../../engine/contracts.ts';
import type { Json } from '../../decl/values.ts';
import {
	allows_personal,
	allows_workspace,
	driver_name,
	scope_of,
	type IntegrationScope
} from '../../decl/runtime/integration.ts';
import { ClassifierConfig, ListeningScope } from '../../engine/integrations/scope.ts';
import type { Fields } from '@norbital-ai/store/kind';
import { SYSTEM } from '../../system/index.ts';
import { conversational } from '../../engine/integrations/instances.ts';
import { teamGraph } from '../../engine/identity/graph.ts';
import * as members from '../../engine/identity/members.ts';
import { requireAdmin, SIGNUP_KEY, type IdentityHost } from '../../engine/identity/session.ts';
import { AgentSettings, saveAgentSettings } from '../../engine/agent/settings.ts';
import {
	Retention,
	RETENTION_DEFAULTS,
	RETENTION_KEY,
	saveRetention
} from '../../engine/runs/retention.ts';
import { InvitationRow, KeyRow, Member } from '../api-types.ts';

const nullableText = Schema.NullOr(Schema.String);
const DeliveryRow = Schema.Struct({
	integration: Schema.String,
	sent: Schema.Number,
	pending: Schema.Number,
	retrying: Schema.Number,
	failed: Schema.Number,
	skipped: Schema.Number,
	next_retry: nullableText,
	last_error: nullableText
});
const InstanceRow = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	integration: Schema.String,
	owner: nullableText,
	active: Schema.Boolean,
	listen: Schema.NullOr(ListeningScope),
	classifier: Schema.NullOr(ClassifierConfig),
	status: Schema.Json,
	configuration: Schema.Json,
	revision: Schema.Number
});
const EnvoyChannelRow = Schema.Struct({
	id: Schema.String,
	envoy: Schema.String,
	integration: Schema.String,
	scope: Schema.NullOr(ListeningScope),
	group_messages: Schema.NullOr(Schema.Literals(['disabled', 'mention_or_reply', 'all'])),
	active: Schema.Boolean,
	revision: Schema.Number
});
const EnvoyRow = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	audience: Schema.Literals(['public', 'private']),
	task: Schema.String,
	policies: Schema.Array(Schema.String),
	group_messages: Schema.Literals(['disabled', 'mention_or_reply', 'all']),
	delegation: Schema.Literals(['enabled', 'disabled']),
	triage: Schema.Boolean,
	dm: Schema.Literals(['union', 'envoy']),
	active: Schema.Boolean
});
const decode = <A>(schema: Schema.Decoder<A>, rows: unknown) =>
	Schema.decodeUnknownEffect(Schema.Array(schema))(rows).pipe(
		Effect.mapError((e) => FuselageError.make('internal', 'decode', String(e)))
	);
export type Settings = {
	members: readonly Member[];
	/** Every team as an administrator keeps it: its parent scopes data, its policies are what its members hold. */
	teams: { id: string; name: string; parent: string | null; policies: readonly string[] }[];
	invitations: readonly InvitationRow[];
	keys: readonly KeyRow[];
	policies: string[];
	secrets: { name: string; label: string; set: boolean | null }[];
	/** Runtime envoys, each deployable on conversation instances. */
	envoys: {
		id: string;
		name: string;
		audience: 'public' | 'private';
		task: string;
		policies: readonly string[];
		group_messages: 'disabled' | 'mention_or_reply' | 'all';
		delegation: 'enabled' | 'disabled';
		triage: boolean;
		dm: 'union' | 'envoy';
		active: boolean;
	}[];
	/** Envoy-to-channel bindings (many-to-many with per-binding listening scope). */
	envoy_channels: {
		id: string;
		envoy: string;
		integration: string;
		scope: ListeningScope | null;
		group_messages: 'disabled' | 'mention_or_reply' | 'all' | null;
		active: boolean;
		revision: number;
	}[];
	/**
	 * Every durable runtime integration account: `status` is the host's last transition, `delivery` its last day of outbound deliveries.
	 */
	instances: {
		id: string;
		name: string;
		integration: string;
		owner: string | null;
		active: boolean;
		listen: ListeningScope | null;
		classifier: ClassifierConfig | null;
		status: Json;
		configuration: Json;
		/** The row's revision as read: a delete is guarded by it. */
		revision: number;
		delivery: Delivery;
	}[];
	mcp: { name: string; url: Json; secrets?: readonly string[] }[];
	/**
	 * The definitions an instance is created of, the workspace's and fuselage's conversation ones: whether it carries a
	 * conversation (an envoy may answer it), may be a member's own account (`personal`), sends outbound, and the
	 * configuration fields each instance edits.
	 */
	integrations: {
		name: string;
		driver: string;
		title?: string;
		description: string;
		scope?: IntegrationScope;
		custom?: boolean;
		/** `true` when this workspace explicitly uses it as a workspace connection (custom `src/integration/*` or listed in `workspace.connections`). */
		declared: boolean;
		conversation: boolean;
		personal: boolean;
		sends: boolean;
		syncs: boolean;
		configuration: Fields;
	}[];
	/** The workspace's self sign-up: the means it declares and whether an administrator left it open; `null` when it declares none. */
	signup: { via: readonly ('email' | 'phone')[]; open: boolean } | null;
	/** The built-in retention pass's settings: how often it runs, from which hour, and how long read notices and finished runs stay. */
	retention: Retention;
};

/**
 * An instance's outbound deliveries over the last day: automatic retries are progress (`retrying`, with the
 * next attempt), only a settled failure is terminal; `lastError` is the newest failure's text. A `skipped` message (its rule's
 * `build` answered `null`: nothing to send for that record) is its own neutral count, never a failure.
 */
export type Delivery = {
	sent: number;
	pending: number;
	retrying: number;
	failed: number;
	skipped: number;
	nextRetry: string | null;
	lastError: string | null;
};
/** The settings pages' rows: one row per member with sessions collapsed to a last-seen time; admins only. */
export const settings = Effect.fn('shell.settings')(function* (
	h: IdentityHost,
	m: EngineManifest,
	auth: Authority,
	secrets?: SecretsShape
) {
	const now = yield* h.now;
	yield* requireAdmin(auth);
	const [
		users,
		invitations,
		keys,
		deliveries,
		signup,
		instances,
		envoys,
		envoyChannels,
		retention,
		pendingEmailChanges
	] = yield* h.db.read([
		// administrators first, then staff, then external members; by name, else address. Anonymous visitors are no members.
		sql(`SELECT u.id, u.email, u.phone, u.telegram, u.slack, u.discord, u.name, u.kind, u.active, u.admin, u.team, u.last_seen::text AS last_seen
			FROM sys_user u WHERE u.kind <> 'anonymous' ORDER BY u.admin DESC, u.kind = 'external', lower(coalesce(nullif(u.name, ''), u.email, u.phone, '')), u.id`),
		sql(
			`SELECT id, email, phone, team, external, CASE WHEN accepted_at IS NOT NULL THEN 'accepted' WHEN revoked_at IS NOT NULL THEN 'revoked'
			WHEN expires_at <= $1::timestamptz THEN 'expired' ELSE 'open' END AS status, expires_at::text AS expires_at FROM sys_invitation ORDER BY expires_at DESC`,
			now.toISOString()
		),
		sql(
			'SELECT id, name, prefix, team, created_by, created_at::text AS created_at, revoked_at::text AS revoked_at, last_used_at::text AS last_used_at FROM sys_api_key ORDER BY name, id'
		),
		sql(
			`SELECT integration, count(*) FILTER (WHERE status IN ('sent', 'deferred', 'delivered', 'read', 'opened', 'replied'))::int AS sent, count(*) FILTER (WHERE status IN ('queued', 'sending') AND attempts = 0)::int AS pending,
			count(*) FILTER (WHERE status IN ('queued', 'sending') AND attempts > 0)::int AS retrying, count(*) FILTER (WHERE status IN ('failed', 'uncertain', 'bounced', 'complained'))::int AS failed, count(*) FILTER (WHERE status = 'skipped')::int AS skipped,
			min(next_attempt_at) FILTER (WHERE status = 'queued' AND attempts > 0)::text AS next_retry,
			(array_agg(error ORDER BY created_at DESC) FILTER (WHERE status IN ('failed', 'uncertain', 'bounced', 'complained') AND error IS NOT NULL))[1] AS last_error
			FROM sys_message WHERE direction = 'outbound' AND created_at > $1::timestamptz - interval '1 day' GROUP BY integration`,
			now.toISOString()
		),
		sql(`SELECT value FROM sys_config WHERE key = '${SIGNUP_KEY}'`),
		sql(
			'SELECT id, name, integration, owner, active, listen, classifier, status, configuration, revision::int AS revision FROM sys_integration ORDER BY name, id'
		),
		sql(
			'SELECT id::text AS id, name, audience, task, policies, group_messages, delegation, triage, dm, active FROM sys_envoy ORDER BY name, id'
		),
		sql(
			'SELECT id::text AS id, envoy::text AS envoy, integration, scope, group_messages, active, revision::int AS revision FROM sys_envoy_channel ORDER BY id'
		),
		sql(
			`SELECT coalesce((SELECT value FROM sys_config WHERE key = '${RETENTION_KEY}'), '{}') AS value`
		),
		sql(`SELECT key, value FROM sys_config WHERE key LIKE '${members.EMAIL_CHANGE_PREFIX}%'`)
	]);
	const idle: Delivery = {
		sent: 0,
		pending: 0,
		retrying: 0,
		failed: 0,
		skipped: 0,
		nextRetry: null,
		lastError: null
	};
	const delivery = new Map(
		(yield* decode(DeliveryRow, deliveries?.rows ?? [])).map((r): [string, Delivery] => [
			r.integration,
			{
				sent: r.sent,
				pending: r.pending,
				retrying: r.retrying,
				failed: r.failed,
				skipped: r.skipped,
				nextRetry: r.next_retry,
				lastError: r.last_error
			}
		])
	);
	const status = secrets === undefined ? null : yield* secrets.status('workspace');
	const runtimeEnvoys = yield* decode(EnvoyRow, envoys?.rows ?? []);
	const runtimeChannels = yield* decode(EnvoyChannelRow, envoyChannels?.rows ?? []);
	const declaredWorkspace = new Map((m.workspace.connections ?? []).map((c) => [c.type, c]));
	const decodePending = Schema.decodeUnknownOption(
		Schema.fromJsonString(members.PendingEmailChangeSchema)
	);
	const pendingEmails = new Map<string, { email: string; expires_at: string }>();
	for (const row of yield* decode(
		Schema.Struct({ key: Schema.String, value: Schema.String }),
		pendingEmailChanges?.rows ?? []
	)) {
		if (!row.key.startsWith(members.EMAIL_CHANGE_PREFIX)) continue;
		const parsed = decodePending(row.value);
		if (parsed._tag === 'Some')
			pendingEmails.set(row.key.slice(members.EMAIL_CHANGE_PREFIX.length), {
				email: parsed.value.email,
				expires_at: parsed.value.expires_at
			});
	}
	const graph = yield* teamGraph(h.db);
	const rawMembers = yield* decode(Member, users?.rows ?? []);
	return {
		members: rawMembers.map((member) => {
			const pending = pendingEmails.get(member.id);
			return pending === undefined ? member : { ...member, pending_email: pending };
		}),
		teams: Object.entries(graph.teams)
			.map(([id, team]) => ({ id, ...team }))
			.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
		invitations: yield* decode(InvitationRow, invitations?.rows ?? []),
		keys: yield* decode(KeyRow, keys?.rows ?? []),
		policies: Object.keys(m.policies),
		secrets: Object.entries(m.workspace.secrets ?? {}).map(([name, d]) => ({
			name,
			label: d.label,
			set: status === null ? null : status[name] === true
		})),
		envoys: runtimeEnvoys.map((e) => ({
			id: e.id,
			name: e.name,
			audience: e.audience,
			task: e.task,
			policies: e.policies,
			group_messages: e.group_messages,
			delegation: e.delegation,
			triage: e.triage,
			dm: e.dm,
			active: e.active
		})),
		envoy_channels: runtimeChannels.map((c) => ({
			id: c.id,
			envoy: c.envoy,
			integration: c.integration,
			scope: c.scope,
			group_messages: c.group_messages,
			active: c.active,
			revision: c.revision
		})),
		instances: (yield* decode(InstanceRow, instances?.rows ?? [])).map((i) => ({
			...i,
			configuration: i.configuration ?? {},
			delivery: delivery.get(i.id) ?? idle
		})),
		mcp: Object.entries(m.mcp).map(([name, s]) => ({
			name,
			url: s.url ?? null,
			secrets: [
				...new Set([
					s.url,
					...(s.auth === undefined
						? []
						: 'bearer' in s.auth
							? [s.auth.bearer]
							: [
									s.auth.oauth.client_id,
									...(s.auth.oauth.client_secret === undefined ? [] : [s.auth.oauth.client_secret])
								])
				])
			]
		})),
		// a workspace definition never takes a built-in's name (discover/reserved-name), so the spread loses none
		integrations: Object.entries({ ...SYSTEM.integrations, ...m.integrations })
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([name, d]) => {
				const custom = !Object.hasOwn(SYSTEM.integrations, name);
				const declaredEntry = declaredWorkspace.get(name);
				return {
					name,
					driver: driver_name(d),
					...(declaredEntry === undefined ? {} : { title: declaredEntry.title }),
					description: declaredEntry?.description ?? d.description,
					scope: scope_of(d),
					custom,
					declared: allows_workspace(d) && (custom || declaredEntry !== undefined),
					conversation: conversational(d),
					personal: allows_personal(d),
					sends:
						conversational(d) ||
						Object.values(m.exposures).some((model) =>
							Object.values(model.syncs ?? {}).some(
								(sync) => sync.with === name && sync.write === true
							)
						),
					syncs: Object.values(m.exposures).some((model) =>
						Object.values(model.syncs ?? {}).some((sync) => sync.with === name)
					),
					configuration: d.configuration ?? {}
				};
			}),
		signup:
			h.signup === undefined
				? null
				: { via: h.signup.via, open: signup?.rows[0]?.value !== 'closed' },
		retention:
			(yield* decode(
				Schema.Struct({ value: Schema.fromJsonString(Retention) }),
				retention?.rows ?? []
			))[0]?.value ?? RETENTION_DEFAULTS
	};
});

const invite = members.InvitationInput;
const id = { id: Schema.NonEmptyString };
/** The Settings page's operations but the secrets: an administrator's Norbius makes some of them too (its `settings`). */
export const WorkspaceSettingsOp = Schema.Union([
	Schema.Struct({
		op: Schema.Literal('setSignup'),
		input: Schema.Struct({ open: Schema.Boolean })
	}),
	Schema.Struct({ op: Schema.Literal('invite'), input: invite }),
	Schema.Struct({
		op: Schema.Literal('inviteMany'),
		input: Schema.Struct({
			invitations: Schema.Array(invite).check(Schema.isMinLength(1), Schema.isMaxLength(1000))
		})
	}),
	Schema.Struct({
		op: Schema.Literals([
			'revokeInvitation',
			'resendInvitation',
			'deactivate',
			'reactivate',
			'rotateKey',
			'revokeKey'
		]),
		input: Schema.Struct(id)
	}),
	Schema.Struct({
		op: Schema.Literal('setAdmin'),
		input: Schema.Struct({ ...id, admin: Schema.Boolean })
	}),
	Schema.Struct({
		op: Schema.Literal('setKind'),
		input: Schema.Struct({ ...id, kind: Schema.Literals(['staff', 'external']) })
	}),
	Schema.Struct({
		op: Schema.Literal('requestEmailChange'),
		input: Schema.Struct({ ...id, email: Schema.NonEmptyString })
	}),
	Schema.Struct({
		op: Schema.Literal('cancelEmailChange'),
		input: Schema.Struct(id)
	}),
	Schema.Struct({
		op: Schema.Literal('assign_team'),
		input: Schema.Struct({ ...id, team: Schema.NullOr(Schema.NonEmptyString) })
	}),
	Schema.Struct({
		op: Schema.Literal('setHandles'),
		input: Schema.Struct({
			...id,
			phone: Schema.optionalKey(Schema.NullOr(Schema.String)),
			telegram: Schema.optionalKey(Schema.NullOr(Schema.String)),
			slack: Schema.optionalKey(Schema.NullOr(Schema.String)),
			discord: Schema.optionalKey(Schema.NullOr(Schema.String))
		})
	}),
	Schema.Struct({
		op: Schema.Literal('issueKey'),
		input: Schema.Struct({
			name: Schema.NonEmptyString,
			team: Schema.NullOr(Schema.NonEmptyString).pipe(
				Schema.withDecodingDefaultKey(Effect.succeed(null))
			)
		})
	}),
	Schema.Struct({ op: Schema.Literal('set_agent'), input: AgentSettings }),
	Schema.Struct({ op: Schema.Literal('set_retention'), input: Retention })
]);
export type WorkspaceSettingsOp = typeof WorkspaceSettingsOp.Type;
export const SettingsOp = Schema.Union([
	...WorkspaceSettingsOp.members,
	Schema.Struct({
		op: Schema.Literal('setSecret'),
		input: Schema.Struct({ name: Schema.NonEmptyString, value: Schema.NonEmptyString })
	}),
	Schema.Struct({
		op: Schema.Literal('clearSecret'),
		input: Schema.Struct({ name: Schema.NonEmptyString })
	})
]);
export type SettingsOp = typeof SettingsOp.Type;
/** Settings dispatch uses the decoded union; identity owns authorization and database errors. */
export const applySettings = Effect.fn('shell.settings_op')(function* (
	h: IdentityHost,
	m: EngineManifest,
	auth: Authority,
	op: SettingsOp,
	secrets: SecretsShape
) {
	const secret = (name: string, effect: Effect.Effect<void, EngineError>) =>
		Effect.gen(function* () {
			yield* requireAdmin(auth);
			if (m.workspace.secrets?.[name] === undefined)
				return yield* Effect.fail(
					FuselageError.make('not_found', 'decode', `'${name}' is no declared secret.`)
				);
			yield* effect;
			return null;
		});
	switch (op.op) {
		case 'setSecret':
			return yield* secret(op.input.name, secrets.set('workspace', op.input.name, op.input.value));
		case 'clearSecret':
			return yield* secret(op.input.name, secrets.clear('workspace', op.input.name));
		default:
			return yield* applyWorkspaceSettings(h, m, auth, op);
	}
});
/** An administrator's settings operation but a secret's, from the Settings page or their Norbius. */
export const applyWorkspaceSettings = Effect.fn('shell.workspace_settings_op')(function* (
	h: IdentityHost,
	m: EngineManifest,
	auth: Authority,
	op: WorkspaceSettingsOp
) {
	yield* requireAdmin(auth);
	switch (op.op) {
		case 'setSignup':
			return yield* members.setSignup(h, auth, op.input.open);
		case 'invite':
			return yield* members.invite(h, auth, op.input);
		case 'inviteMany':
			return yield* members.inviteMany(h, auth, op.input.invitations);
		case 'revokeInvitation':
			return yield* members.revokeInvitation(h, auth, op.input.id);
		case 'resendInvitation':
			return yield* members.resendInvitation(h, auth, op.input.id);
		case 'setAdmin':
			return yield* members.setAdmin(h, auth, op.input.id, op.input.admin);
		case 'setKind':
			return yield* members.setKind(h, auth, op.input.id, op.input.kind);
		case 'requestEmailChange':
			return yield* members.requestEmailChange(h, auth, op.input.id, op.input.email);
		case 'cancelEmailChange':
			return yield* members.cancelEmailChange(h, auth, op.input.id);
		case 'deactivate':
			return yield* members.deactivate(h, auth, op.input.id);
		case 'reactivate':
			return yield* members.reactivate(h, auth, op.input.id);
		case 'assign_team':
			return yield* members.assign_team(h, auth, op.input.id, op.input.team);
		case 'setHandles':
			return yield* members.setHandles(h, auth, op.input.id, op.input);
		case 'issueKey':
			return yield* members.issueKey(h, auth, op.input.name, op.input.team);
		case 'rotateKey':
			return yield* members.rotateKey(h, auth, op.input.id);
		case 'revokeKey':
			return yield* members.revokeKey(h, auth, op.input.id);
		case 'set_agent': {
			const unknown = Object.keys(op.input.policies).filter((p) => m.policies[p] === undefined);
			if (unknown.length > 0)
				return yield* Effect.fail(
					FuselageError.make(
						'invalid',
						'decode',
						`No policy ${unknown.map((p) => `'${p}'`).join(', ')}.`
					)
				);
			yield* saveAgentSettings(h.db, op.input);
			return null;
		}
		case 'set_retention':
			return yield* saveRetention(h.db, op.input).pipe(Effect.as(null));
	}
});
