import { sha256_hex } from '@norbital-ai/store';
import { activeEnvoysOf, activeEnvoysRead } from '../engine/envoys/spec.ts';
// The shell's host half: the session routes (`/__fuselage/session/*`), the
// caller's Authority for every data route (session cookie, API key, visitor, preview-as), the visitor gates in front
// of `/q`, `/act`, `/files` and `/live`, the shell's boot, inbox, runs and settings reads, and the PWA manifest.
// Native handlers answer their own routes and refusals, otherwise None; FuselageHost composes them in the fixed order.
import {
	Clock,
	Context,
	DateTime,
	Effect,
	FiberSet,
	Layer,
	Option,
	Predicate,
	Queue,
	Result,
	Schema,
	Stream
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as Headers from 'effect/http/Headers';
import {
	type Challenge,
	is_off,
	type Off,
	type ShellPorts,
	SKILL_FILE,
	SkillInstall,
	SkillScope,
	SkillSource,
	StudioInspectInput,
	StudioOp,
	studio_view,
	Unavailable
} from '@norbital-ai/host-api';
import {
	Activation,
	AgentHost,
	Agents,
	Deadlines,
	Guest,
	Live,
	Manifest,
	Identity,
	HostIdentity,
	RunEnds,
	Runs,
	type Authenticated
} from '../engine/services.ts';
import { Syncs } from '../engine/sync/index.ts';
import { mayUpdate } from '../engine/write/act.ts';
import { workspaceBulletin } from '../engine/bulletin.ts';
import { WorkspaceNotices } from '../engine/notifications/workspace.ts';
import { TenantDb } from '../engine/db/tenant-db.ts';
import { attachmentsFor } from '../engine/agent/attachments.ts';
import { AUTHORING_SKILLS, PLATFORM_SKILLS, platformFile } from '../engine/agent/skills.ts';
import { AgentSettings, agentSettings } from '../engine/agent/settings.ts';
import { cachedWorkspaceTheme } from '../engine/theme.ts';
import { skillOf } from '../engine/agent/tools/helpers.ts';
import { decodeOne } from '../engine/db/rows.ts';
import { Secrets } from '../engine/secrets.ts';
import { madeBy, originOf } from '../engine/log.ts';
import { Ai, Logs, Transport } from '../engine/ports.ts';
import { isDeliverableEmail } from '../engine/runs/mail.ts';
import { isDeliverablePhone } from '../engine/runs/sms.ts';
import { RenderGrants } from '../engine/render.ts';
import { RateLimits } from '../engine/access/limits.ts';
import {
	header,
	invalid,
	rateLimitedResponse,
	requestActRate,
	requestReadRate,
	wireReadAdmitted,
	requestBody,
	requestUrl,
	response_error,
	SessionAuthority
} from '../protocol/http.ts';
import { QBody, ActBody, SessionCode } from '../protocol/schema.ts';
import { sseResponse } from '../protocol/sse.ts';
import type { Handler } from '../protocol/host.ts';
import { requestKiosk, kioskAuthority, kioskBoot, KIOSK_PATH } from './public/kiosk.ts';
import type { EngineManifest } from '../engine/manifest.ts';
import type { Json } from '../decl/values.ts';
import type { Authority } from '../engine/contracts.ts';
import { type EngineError } from '../engine/errors.ts';
import { FuselageError, CODES, PHASES } from '../protocol/errors.ts';
import { addressBucket, charges_for, macKey, type RateKind } from '../engine/access/rate.ts';
import { admit_visitor } from '../engine/callables/index.ts';
import { Authorities, preview_as } from '../engine/identity/actor.ts';
import { manifestAccess } from '../engine/access/manifest-access.ts';
import { teamGraph } from '../engine/identity/graph.ts';
import {
	acceptInvitation,
	authenticateKey,
	confirmEmailChange,
	inspectEmailChange,
	keyUsed,
	inspectInvitation
} from '../engine/identity/members.ts';
import {
	authenticate,
	mergeAnonymous,
	mintAnonymous,
	requireAdmin,
	revokeSession,
	send_code,
	SIGNUP_KEY,
	verify_code,
	type IdentityHost,
	keysOf
} from '../engine/identity/session.ts';
import {
	FUSELAGE,
	HEADERS,
	PATHS,
	SW,
	base_path,
	canonical_path,
	under
} from '../protocol/wire.ts';
import { inbox } from './inbox/data.ts';
import { syncNoticeReader } from '../engine/notifications/rows.ts';
import { instance_messages } from './integration/messages.ts';
import { queueAutomations, runList, visible_run_names } from '../engine/runs/rows.ts';
import { setAutomationEnabled } from '../engine/runs/automation-control.ts';
import { outputFiles } from '../engine/runs/output-files.ts';
import { languagesOf } from '../engine/runs/translation.ts';
import { settings, settingsNow, settingsOp, applySettings } from './settings/data.ts';
import { retentionPreview } from './settings/retention-preview.ts';
import { catalog_of } from '../engine/access/pred.ts';
import { bindingsAt } from '../engine/query/reader.ts';
import { request as read_request, type ReadIR } from '../protocol/reads.ts';
import { Reads } from '../engine/services.ts';
import { route_keys, visible_navigation } from './nav.ts';
import { exposure, read_catalog } from '../engine/access/exposure.ts';
import { client_contract, operation_output_catalog } from '../engine/access/operation-outputs.ts';
import { manifestItems } from './finder/manifest.ts';
import {
	audience_of,
	can_open,
	challenge_of,
	kiosk_of,
	holds_public,
	is_open_route,
	kiosk_nav,
	route,
	startable_automations,
	automation_inputs,
	cookie_names,
	cookie_site,
	cross_site,
	environment_label,
	nav,
	SHELL,
	surfaces,
	VISITOR_APP,
	type ShellBoot
} from './nav.ts';
import { workspace_text } from './i18n.ts';
import { SHELL_ZH } from './i18n-zh.ts';
import {
	TourMove,
	TourSessions,
	initialChecks,
	matchedStreamTargets,
	overview,
	verifiedOutline,
	tourTargets,
	type TourPlanStep,
	type TourPlanStreamEvent
} from './tour.ts';
import { signsIn } from '../engine/agent/browser.ts';
import { logPage, runLog } from '../engine/log-read.ts';
import { auditLine, AuditRead, LogsRead } from '../protocol/workspace-client.ts';
import { alertsState, saveAlertSettings } from '../engine/notifications/workspace.ts';
import { WorkspaceAlerts } from '../protocol/shell-schemas.ts';
import { Audit } from '../engine/audit.ts';
import { audited, auditContext } from '../engine/audit-operation.ts';

import { canonical } from '@norbital-ai/store';
import { scope_of } from '../decl/runtime/integration.ts';
import { same_secret } from '../engine/crypto.ts';
import { PUSH_WORKER } from './push-worker.ts';

const VISITOR_S = 30 * 86_400;
/** How a workspace signs people in (`GET /__fuselage/session/methods`): by email, by mobile number, and who may sign up by which. */
export type SignInMethods = {
	email: boolean;
	phone: boolean;
	/** A number's code may also be sent over WhatsApp. */
	whatsapp: boolean;
	signup: readonly ('email' | 'phone')[];
	/** The workspace's locale: a mobile number's country defaults to its region. */
	locale: string;
};
type TurnstileShape = {
	readonly site_key: string | undefined;
	readonly verify: (token: string, ip: string) => Effect.Effect<boolean, Unavailable>;
};
export class Turnstile extends Context.Service<Turnstile, TurnstileShape>()('fuselage/Turnstile') {
	static readonly dev = Layer.succeed(Turnstile, {
		site_key: 'dev',
		verify: (token: string) => Effect.succeed(token === 'dev-pass')
	});
	/** The host's challenge facility; `off` verifies none (a challenged app's visitors are refused). */
	static fromAbi(challenge: Challenge | Off): Layer.Layer<Turnstile> {
		return Layer.succeed(
			Turnstile,
			is_off(challenge)
				? {
						site_key: undefined,
						verify: () =>
							Effect.fail(
								new Unavailable({
									facility: 'turnstile',
									reason: 'This host verifies no challenge.'
								})
							)
					}
				: {
						site_key: challenge.site_key,
						verify: (token, ip) =>
							Effect.tryPromise((signal) => challenge.verify(token, ip, signal)).pipe(
								Effect.tapError((cause) =>
									Effect.logWarning('Turnstile verification failed', cause)
								),
								Effect.mapError(
									(cause) =>
										new Unavailable({
											facility: 'turnstile',
											reason: cause instanceof Error ? cause.message : String(cause)
										})
								)
							)
					}
		);
	}
}
/** The shell's host parts (`HostPorts.shell`), and what the release sets beside them. */
export type ShellHostConfig = ShellPorts & {
	readonly public_url: string;
	readonly secure?: boolean;
	/** The release's client hash (`ShellBoot.client`). */
	readonly client?: string;
};
export class ShellConfig extends Context.Service<ShellConfig, ShellHostConfig>()(
	'fuselage/ShellConfig'
) {}
export type PublicPageRoute =
	| { readonly kind: 'app'; readonly app: string }
	| { readonly kind: 'kiosk'; readonly kiosk: string };
type BootState =
	| {
			readonly _tag: 'Ready';
			readonly boot: ShellBoot;
			readonly authority: Authority;
			readonly headers: Readonly<Record<string, string>>;
	  }
	| { readonly _tag: 'Refused'; readonly response: HttpServerResponse.HttpServerResponse };
type PublicPageCaller =
	| {
			readonly _tag: 'Ready';
			readonly boot: ShellBoot;
			readonly authority: Authority;
			readonly request: HttpServerRequest.HttpServerRequest;
			readonly headers: Readonly<Record<string, string>>;
			readonly base: string;
	  }
	| { readonly _tag: 'Refused'; readonly response: HttpServerResponse.HttpServerResponse };
export class ShellHandler extends Context.Service<
	ShellHandler,
	{
		readonly handle: Handler;
		readonly publicPage: (
			request: HttpServerRequest.HttpServerRequest,
			route: PublicPageRoute
		) => Effect.Effect<PublicPageCaller, EngineError>;
	}
>()('fuselage/ShellHandler') {}
const Body = Schema.Record(Schema.String, Schema.Json);
const SyncReplay = Schema.Struct({
	instance: Schema.NonEmptyString,
	ids: Schema.optionalKey(Schema.Array(Schema.NonEmptyString))
});
const SyncRetire = Schema.Struct({
	instance: Schema.NonEmptyString,
	id: Schema.Union([
		Schema.NonEmptyString,
		Schema.NonEmptyArray(Schema.NonEmptyString).check(Schema.isMaxLength(250))
	])
});
const RunId = Schema.Struct({ id: Schema.String });
const ToggleAutomationBody = Schema.Struct({
	automation: Schema.NonEmptyString,
	enabled: Schema.Boolean
});
/** The workspace's logo (`null`, an `https:` URL or a `data:image/…` URL). */
const Branding = Schema.Struct({
	logo: Schema.optionalKey(Schema.NullOr(Schema.String))
});
const SkillScopeOpt = Schema.optionalKey(SkillScope);
/** What an administrator or internal staff member does with skills (`ShellPorts.skills`). */
const SkillsOp = Schema.Union([
	Schema.Struct({ op: Schema.Literal('review'), source: SkillSource, scope: SkillScopeOpt }),
	Schema.Struct({ op: Schema.Literal('check'), name: Schema.String, scope: SkillScopeOpt }),
	Schema.Struct({ op: Schema.Literal('install'), install: SkillInstall, scope: SkillScopeOpt }),
	Schema.Struct({
		op: Schema.Literal('set_active'),
		name: Schema.String,
		active: Schema.Boolean,
		scope: SkillScopeOpt
	}),
	Schema.Struct({ op: Schema.Literal('remove'), name: Schema.String, scope: SkillScopeOpt }),
	Schema.Struct({
		op: Schema.Literal('custom_save'),
		name: Schema.NonEmptyString,
		text: Schema.String,
		scope: Schema.Literal('personal')
	}),
	Schema.Struct({
		op: Schema.Literal('custom_set_active'),
		name: Schema.NonEmptyString,
		active: Schema.Boolean,
		scope: Schema.Literal('personal')
	}),
	Schema.Struct({
		op: Schema.Literal('custom_remove'),
		name: Schema.NonEmptyString,
		scope: Schema.Literal('personal')
	})
]);
type SkillsChange = Exclude<typeof SkillsOp.Type, { op: 'review' | 'check' }>;
/** A change to the skills as the audit trail keeps it: a zip by its name, never its bytes. */
const skillsAudit = (change: SkillsChange): Json => {
	if (change.op === 'custom_save') return { op: change.op, scope: change.scope, name: change.name };
	if (change.op !== 'install') return change;
	const { source, ...reviewed } = change.install;
	if (source.kind === 'git')
		return { op: change.op, scope: change.scope ?? 'workspace', source, ...reviewed };
	const { base64: _, ...zip } = source;
	return { op: change.op, scope: change.scope ?? 'workspace', source: zip, ...reviewed };
};
/** The Feedback dialog's post: `attachments` are the member's own panel uploads, `route` the page's pattern. */
const FeedbackBody = Schema.Struct({
	text: Schema.String.check(Schema.isMaxLength(4000)),
	attachments: Schema.optionalKey(Schema.Array(Schema.Json).check(Schema.isMaxLength(8))),
	route: Schema.String.check(Schema.isMaxLength(200))
});
/** An error of an open page's own script (`page_failures`): the page's route pattern and the error's words. */
const PageFailureBody = Schema.Struct({
	route: Schema.String.check(Schema.isMaxLength(200)),
	message: Schema.String.check(Schema.isMaxLength(500))
});
/** A batch of page views (`ShellPorts.usage`): at most 50, the rest dropped by the sender. */
const UsageBody = Schema.Struct({
	views: Schema.Array(
		Schema.Struct({
			route: Schema.String.check(Schema.isMaxLength(200)),
			dwell_ms: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))
		})
	).check(Schema.isMaxLength(50))
});
const getHeader = (request: HttpServerRequest.HttpServerRequest, name: string) =>
	header(request, name) ?? null;
const ForeignFailure = Schema.Struct({
	_tag: Schema.Literal('HostFailure'),
	code: Schema.Literals(CODES),
	phase: Schema.Literals(PHASES),
	message: Schema.String
});
const hostCall = <A>(run: (signal: AbortSignal) => Promise<A>) =>
	Effect.tryPromise({
		try: run,
		catch: (error) => {
			if (error instanceof FuselageError) return error;
			const failure = Schema.decodeUnknownOption(ForeignFailure)(error);
			return Option.isSome(failure)
				? FuselageError.make(failure.value.code, failure.value.phase, failure.value.message)
				: FuselageError.make('upstream', 'facility', String(error));
		}
	});
type Caller = {
	authority: Authority | null;
	real: Authority | null;
	token: string | null;
	preview: ShellBoot['preview'];
	expiresAt?: number;
};
/** Permissions preview: a member id, `team:<id>`, or `policy:<name>`; full impersonation: `member:<id>`. */
const TEAM = 'team:';
const POLICY = 'policy:';
const IMPERSONATE = 'member:';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	HttpServerResponse.jsonUnsafe(body, { status, headers });
/** A preview environment contains application modules, without workspace administration. */
export const NOT_IN_PREVIEW = 'Not available in a preview.';
const refused = (code: string, message: string, status: number, retryAfter?: number) =>
	json(
		{ error: { code, message } },
		status,
		retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) }
	);
const duplicateCredentials = (
	request: HttpServerRequest.HttpServerRequest,
	names: ReadonlySet<string>
): boolean => {
	const seen = new Set<string>();
	for (const part of (getHeader(request, 'cookie') ?? '').split(';')) {
		const at = part.indexOf('=');
		const name = part.slice(0, at).trim();
		if (at < 0 || !names.has(name)) continue;
		if (seen.has(name)) return true;
		seen.add(name);
	}
	return false;
};
/** Credentials have one canonical host-only name; duplicates are refused before caller resolution. */
function cookies(request: HttpServerRequest.HttpServerRequest): Map<string, string> {
	const out = new Map<string, string>();
	for (const part of (getHeader(request, 'cookie') ?? '').split(';')) {
		const at = part.indexOf('='),
			name = part.slice(0, at).trim();
		if (at > 0 && !out.has(name)) {
			const value = Result.getOrUndefined(
				Result.try(() => decodeURIComponent(part.slice(at + 1).trim()))
			);
			if (value !== undefined) out.set(name, value);
		}
	}
	return out;
}
/** The request's canonical session token, or `null`. */
const sessionToken = (
	request: HttpServerRequest.HttpServerRequest,
	name: string
): string | null => {
	const token = cookies(request).get(name);
	return token === undefined || token === '' ? null : token;
};
/** Personal connections offered to this caller in `/personal/connection`: held capabilities for staff, declared union + `personal_mcp` (when enabled) for admins. */
const personalConnectionsFor = (
	manifest: EngineManifest,
	authority: Authority,
	preview: boolean,
	personalMcp = false
): readonly string[] => {
	if (
		preview ||
		authority.render === true ||
		authority.actor.kind !== 'member' ||
		authority.actor.external
	)
		return [];
	if (!authority.admin) return authority.capabilities.personal_connections;
	const names = new Set<string>();
	for (const entry of manifest.workspace.personal_connections ?? []) names.add(entry.type);
	for (const [name, def] of Object.entries(manifest.integrations))
		if (scope_of(def) === 'personal') names.add(name);
	if (personalMcp) names.add('personal_mcp');
	return [...names].sort();
};

/** The common shell boot; members and visitors only add their own data and host capabilities. */
const bootFor = (
	manifest: EngineManifest,
	workspace: ShellBoot['workspace'],
	authority: Authority,
	studio = false,
	available?: ShellBoot['nav'],
	personalMcp = false
): Effect.Effect<ShellBoot, FuselageError> =>
	Effect.gen(function* () {
		const personal_connections = personalConnectionsFor(
			manifest,
			authority,
			workspace.live !== undefined,
			personalMcp
		);
		return {
			workspace,
			actor: authority.actor,
			policies: authority.policies,
			name: null,
			admin: authority.admin,
			preview: null,
			nav: available ?? nav(manifest, authority),
			kiosks: kiosk_nav(manifest, authority),
			startable: startable_automations(manifest, authority),
			envoys: {},
			...(personal_connections.length > 0 ? { personal_connections } : {}),
			surfaces: surfaces(
				manifest,
				authority.actor,
				authority.admin,
				studio,
				workspace.live !== undefined
			),
			push: null,
			visitor: null,
			catalog: yield* exposure(manifest, authority),
			read_catalog: yield* read_catalog(manifest, authority),
			automations: automation_inputs(manifest, authority),
			operation_outputs: operation_output_catalog(manifest, authority),
			search: manifestItems(manifest, authority, studio),
			contract: client_contract(manifest)
		};
	});

const makeShell = Effect.gen(function* () {
	const c = yield* ShellConfig,
		h = yield* HostIdentity,
		m = yield* Manifest,
		identity = yield* Identity,
		db = yield* TenantDb,
		guest = yield* Guest,
		agentHost = yield* AgentHost,
		runs = yield* Runs,
		live = yield* Live,
		syncs = yield* Syncs,
		secrets = yield* Secrets,
		turnstile = yield* Turnstile,
		rateLimits = yield* RateLimits,
		logs = yield* Logs,
		audit = yield* Audit,
		grants = yield* RenderGrants,
		ai = Option.getOrUndefined(yield* Effect.serviceOption(Ai)),
		ends = Option.getOrUndefined(yield* Effect.serviceOption(RunEnds)),
		deadlines = Option.getOrUndefined(yield* Effect.serviceOption(Deadlines));
	const hasSystem1 = ai !== undefined && Ai.hasSystem1(ai);
	const readNotice = syncNoticeReader(m.messages);
	const reads = yield* Reads;
	/** What a request leaves behind without waiting for it. */
	const background = yield* FiberSet.make();
	const visibility = m.workspace.navigation_visibility;
	const source = visibility ? catalog_of(m) : null;
	const visibleKeys = Effect.fn('shell.visibleNavigationKeys')(function* (
		auth: Authority,
		keys: readonly string[]
	): Effect.fn.Return<Set<string>, EngineError> {
		const result = new Set<string>();
		if (
			!visibility ||
			!source ||
			!keys.length ||
			(!auth.admin && !auth.models[visibility.model]?.read[visibility.query])
		)
			return result;
		const { model, query, field } = visibility;
		const wanted = [...new Set(keys)];
		const bindings = bindingsAt(yield* Clock.currentTimeMillis, m.workspace.tz);
		const reply = Schema.Record(
			Schema.String,
			Schema.Struct({
				rows: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
				next: Schema.NullOr(Schema.String)
			})
		);
		let after: string | null = null;
		do {
			const ir: ReadIR = yield* read_request(source, {
				[model]: {
					query,
					fields: [field],
					where: { [field]: { in: wanted } },
					limit: 100,
					...(after ? { after } : {})
				}
			});
			const [answer] = yield* reads.run([ir], { as: 'caller', authority: auth }, bindings);
			const decoded: typeof reply.Type = yield* Schema.decodeUnknownEffect(reply)(answer).pipe(
				Effect.mapError((e) => FuselageError.make('internal', 'decode', e.message))
			);
			const group = decoded[model];
			for (const row of group?.rows ?? []) {
				const value = row[field];
				if (typeof value === 'string') result.add(value);
			}
			after = group?.next ?? null;
		} while (after && result.size < wanted.length);
		return result;
	});
	const memberNav = Effect.fn('shell.memberNavigation')(function* (auth: Authority) {
		const nodes = nav(m, auth);
		if (!visibility) return nodes;
		const keys = [
			...Object.values(visibility.apps ?? {}),
			...Object.values(visibility.pages ?? {})
		].flat();
		return visible_navigation(nodes, visibility, yield* visibleKeys(auth, keys));
	});

	/** The host's own surfaces a member sees (`StudioPort.surfaces`), each with what waits on them there. */
	const hostSurfaces = (auth: Authority) => {
		const port = c.studio?.surfaces?.bind(c.studio);
		return port !== undefined &&
			surfaces(m, auth.actor, auth.admin, true, c.live !== undefined).studio
			? hostCall(() => port(auth))
			: Effect.succeed([]);
	};
	const release = (yield* Activation).release;
	const authorities = new Authorities(m, release, { cache: 'session' });
	// Run reader columns are immutable. A grant is usable only under the same release and current authority.
	const runLogAccess = (auth: Authority, id: string) =>
		keysOf(h).pipe(
			Effect.map((keys) =>
				macKey(keys.ipMac, `run-log:${canonical({ release, id, authority: auth })}`)
			)
		);

	const secure = c.secure ?? true;
	const names = cookie_names(secure, base_path(c.public_url));
	const credentialNames: ReadonlySet<string> = new Set(Object.values(names));
	const crypto = yield* SecureRandom.SecureRandom;
	const newId = crypto.uuidV7();
	const bulletin = workspaceBulletin(db, newId, yield* WorkspaceNotices);
	const tours = new TourSessions();
	const cookie = (name: string, value: string, maxAge: number | null) =>
		`${name}=${encodeURIComponent(value)}; Path=${base_path(c.public_url) || '/'}; HttpOnly; ${cookie_site(secure)}${maxAge === null ? '' : `; Max-Age=${maxAge}`}`;
	const publicApp = (name: string | null): string | null =>
		name !== null && m.apps[name]?.shell !== 'kiosk' && audience_of(m.apps[name]) === 'public'
			? name
			: null;
	const queryScopedRequest = Effect.fn('shell.queryScopedRequest')(function* (
		request: HttpServerRequest.HttpServerRequest
	) {
		const url = requestUrl(request);
		const file =
			(request.method === 'GET' || request.method === 'HEAD') &&
			url.pathname.startsWith(PATHS.files);
		const live = request.method === 'GET' && url.pathname === PATHS.live;
		if (!file && !live) return request;
		const apps = file ? url.searchParams.getAll('app') : [];
		const kiosks = url.searchParams.getAll('kiosk');
		if (apps.length > 1 || kiosks.length > 1 || (apps.length !== 0 && kiosks.length !== 0))
			return yield* Effect.fail(
				invalid('A public file or kiosk stream must name one unambiguous surface.')
			);
		const app = apps[0];
		const kiosk = kiosks[0];
		const headerApp = getHeader(request, VISITOR_APP);
		const headerKiosk = getHeader(request, HEADERS.kiosk);
		if (
			(app !== undefined && ((headerApp !== null && headerApp !== app) || headerKiosk !== null)) ||
			(kiosk !== undefined &&
				((headerKiosk !== null && headerKiosk !== kiosk) ||
					headerApp !== null ||
					(live && url.searchParams.has('app'))))
		)
			return yield* Effect.fail(invalid('Public surface headers and query parameters disagree.'));
		if (app !== undefined) {
			if (publicApp(app) === null)
				return yield* Effect.fail(
					FuselageError.make('forbidden', 'admission', 'This public app is not declared.')
				);
			return request.modify({ headers: Headers.set(request.headers, VISITOR_APP, app) });
		}
		if (kiosk !== undefined) {
			const spec = kiosk_of(m, kiosk);
			if (
				!KIOSK_PATH.test(kiosk) ||
				spec === undefined ||
				(file && audience_of(spec) === 'members')
			)
				return yield* Effect.fail(
					FuselageError.make('forbidden', 'admission', 'This public kiosk is not declared.')
				);
			return request.modify({ headers: Headers.set(request.headers, HEADERS.kiosk, kiosk) });
		}
		return request;
	});

	/** A session minted for the agent's browser marks every authority it yields, a previewed one too (fail closed). */
	const marked = (s: Pick<Authenticated, 'agent'>, a: Authority): Authority =>
		s.agent === null ? a : { ...a, agent: s.agent };
	/** The session the request's cookie names, or `null`. */
	const signedIn = Effect.fn('shell.signedIn')(function* (
		request: HttpServerRequest.HttpServerRequest
	) {
		const token = sessionToken(request, names.session);
		if (token === null) return null;
		const s = yield* authenticate(h, token).pipe(
			Effect.catchTag('IdentityRefusal', () => Effect.succeed(null))
		);
		return s === null ? null : { token, ...s };
	});
	type Visitor = {
		readonly id: string;
		readonly anonymous: boolean;
		readonly token: string | null;
	};
	/** The visitor's anonymous user, whose session token the visitor cookie holds; without one, a per-request id. */
	const visitorOf = Effect.fn('shell.visitorOf')(function* (
		request: HttpServerRequest.HttpServerRequest
	) {
		const token = sessionToken(request, names.visitor);
		const s =
			token === null
				? null
				: yield* authenticate(h, token).pipe(
						Effect.catchTag('IdentityRefusal', () => Effect.succeed(null))
					);
		return s === null || token === null
			? ({ id: yield* newId, anonymous: false, token: null } satisfies Visitor)
			: ({ id: s.user, anonymous: true, token } satisfies Visitor);
	});
	/** Opening a public surface without an identity mints an anonymous user, at most `register` per IP; past it, none. */
	const mintVisitor = Effect.fn('shell.mintVisitor')(function* (
		request: HttpServerRequest.HttpServerRequest,
		auth: Authority
	) {
		const ip = yield* rateLimits.ipBucket(Option.getOrElse(request.remoteAddress, () => '0.0.0.0'));
		const verdict = yield* rateLimits.charge(
			charges_for(auth, ['register'], { ip }),
			yield* Clock.currentTimeMillis
		);
		if (!verdict.ok) return null;
		const minted = yield* mintAnonymous(h);
		return { id: minted.user, anonymous: true, token: minted.token } satisfies Visitor;
	});
	/** The visitor cookie follows the anonymous user's sliding session. */
	const visitorCookie = (v: Visitor): Record<string, string> =>
		v.token === null ? {} : { 'set-cookie': cookie(names.visitor, v.token, VISITOR_S) };
	const resolveCaller = Effect.fn('shell.caller')(function* (
		request: HttpServerRequest.HttpServerRequest
	): Effect.fn.Return<Caller, EngineError> {
		const scoped = yield* queryScopedRequest(request);
		const x = yield* baseCaller(scoped);
		const url = requestUrl(scoped);
		const kiosk = Option.getOrNull(
			requestKiosk(scoped, url.pathname === PATHS.live && scoped.method === 'GET')
		);
		if (kiosk === null) return x;
		const me = x.authority !== null && x.authority.actor.kind === 'member' ? x.authority : null;
		const authority = Option.getOrNull(
			yield* kioskAuthority(m, kiosk, me, yield* visitorOf(scoped)).pipe(
				Effect.provideService(Identity, identity)
			)
		);
		if (authority === null)
			return yield* Effect.fail(
				FuselageError.make('forbidden', 'admission', `no kiosk '${kiosk}' is open to this caller`)
			);
		return { ...x, authority };
	});
	const baseCaller = Effect.fn('shell.baseCaller')(function* (
		request: HttpServerRequest.HttpServerRequest
	): Effect.fn.Return<Caller, EngineError> {
		if (duplicateCredentials(request, credentialNames))
			return yield* Effect.fail(
				FuselageError.make('invalid', 'admission', 'Duplicate credentials are refused.')
			);
		const jar = cookies(request);
		const app = publicApp(getHeader(request, VISITOR_APP));
		// a visitor page's request runs as that app's visitor, signed in or not — unless the member signed in holds a
		// policy naming that app (a customer who verified their number on the portal): they run as themselves
		if (app !== null) {
			const s = yield* signedIn(request);
			const member = s === null ? null : yield* authorities.member(h.db, h.publication, s.user);
			const me = s === null || member === null ? null : marked(s, member);
			const previewTarget = jar.get(names.preview);
			if (s !== null && me !== null && me.admin && previewTarget?.startsWith(POLICY)) {
				const policy = previewTarget.slice(POLICY.length);
				const p = yield* preview_as(me, authorities, h.db, h.publication, { policy }).pipe(
					Effect.catchTag('FuselageError', (error) =>
						error.code === 'forbidden' || error.code === 'not_found'
							? Effect.succeed(null)
							: Effect.fail(error)
					)
				);
				if (p !== null)
					return {
						authority: marked(s, p.authority),
						real: me,
						token: s.token,
						preview: { policy, by: p.impersonatedBy },
						expiresAt: s.expiresAt
					};
			}
			if (s !== null && me !== null && holds_public(me, app))
				return { authority: me, real: me, token: s.token, preview: null, expiresAt: s.expiresAt };
			const v = yield* visitorOf(request);
			return {
				authority: yield* authorities.visitor(app, v.id, v.anonymous),
				real: null,
				token: null,
				preview: null
			};
		}
		// a render grant (`ctx.convert.record`'s print) reads as its run, and only reads: GETs and the query route
		const printing = /^Bearer (nbr_\S+)$/.exec(getHeader(request, 'authorization') ?? '')?.[1];
		if (printing !== undefined) {
			const reads = request.method === 'GET' || requestUrl(request).pathname === PATHS.q;
			const a = reads ? (grants.of(printing) ?? null) : null;
			return { authority: a, real: a, token: null, preview: null };
		}
		const bearer = /^Bearer (nbk_\S+)$/.exec(getHeader(request, 'authorization') ?? '')?.[1];
		if (bearer !== undefined) {
			const key = yield* authenticateKey(h, bearer);
			if (key?.due === true)
				yield* FiberSet.run(
					background,
					keyUsed(h, key.id).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
				);
			const a = key === null ? null : yield* authorities.api_key(h.db, key.id);
			return { authority: a, real: a, token: null, preview: null };
		}
		const s = yield* signedIn(request),
			token = s?.token ?? null;
		const expiresAt = s === null ? {} : { expiresAt: s.expiresAt };
		const member = s === null ? null : yield* authorities.member(h.db, h.publication, s.user);
		const real = s === null || member === null ? null : marked(s, member);
		const target = jar.get(names.preview);
		if (real !== null && target !== undefined && real.admin) {
			{
				const policy = target.startsWith(POLICY) ? target.slice(POLICY.length) : null;
				const team = policy === null && target.startsWith(TEAM) ? target.slice(TEAM.length) : null;
				const impersonate = policy === null && team === null && target.startsWith(IMPERSONATE);
				const user = impersonate ? target.slice(IMPERSONATE.length) : target;
				const p = yield* preview_as(
					real,
					authorities,
					h.db,
					h.publication,
					policy !== null
						? { policy }
						: team !== null
							? { team }
							: impersonate
								? { member: user }
								: user
				).pipe(
					Effect.catchTag('FuselageError', (error) =>
						error.code === 'forbidden' || error.code === 'not_found'
							? Effect.succeed(null)
							: Effect.fail(error)
					)
				);
				if (p === null)
					return {
						authority: real.agent === undefined ? real : null,
						real,
						token,
						preview: null,
						...expiresAt
					};
				return {
					authority: s === null ? p.authority : marked(s, p.authority),
					real,
					token,
					preview:
						policy !== null
							? { policy, by: p.impersonatedBy }
							: team === null
								? {
										user,
										by: p.impersonatedBy,
										...(impersonate ? { impersonate: true as const } : {})
									}
								: {
										team,
										name: (yield* teamGraph(h.db)).teams[team]?.name ?? team,
										by: p.impersonatedBy
									},
					...expiresAt
				};
			}
		}
		if (target !== undefined && real?.agent !== undefined)
			return { authority: null, real, token, preview: null, ...expiresAt };
		return { authority: real, real, token, preview: null, ...expiresAt };
	});
	const callers = new WeakMap<
		HttpServerRequest.HttpServerRequest,
		Effect.Effect<Caller, EngineError>
	>();
	const caller = (request: HttpServerRequest.HttpServerRequest) =>
		Effect.gen(function* () {
			let value = callers.get(request);
			if (value === undefined) {
				value = yield* Effect.cached(resolveCaller(request));
				callers.set(request, value);
			}
			return yield* value;
		});
	/** Per-IP limits, then the Turnstile token, both before decode; only `read`/`get`, generated `create` and granted calls. */
	const visitorGate = Effect.fn('shell.visitorGate')(function* (
		request: HttpServerRequest.HttpServerRequest,
		auth: Authority,
		path: string
	) {
		if (auth.actor.kind !== 'visitor') return null;
		const ip = Option.getOrElse(request.remoteAddress, () => '0.0.0.0'),
			app = auth.actor.app;
		const charge = Effect.fn('shell.visitorCharge')(function* (kind: RateKind) {
			const verdict = yield* rateLimits.charge(
				charges_for(auth, [kind], { ip: macKey((yield* keysOf(h)).ipMac, addressBucket(ip)) }),
				yield* Clock.currentTimeMillis
			);
			return verdict.ok ? null : rateLimitedResponse(verdict.retryAfter);
		});
		const challenge = Effect.gen(function* () {
			if (challenge_of(m, app) === undefined) return null;
			const token = getHeader(request, HEADERS.challenge);
			if (turnstile.site_key === undefined)
				return refused('unavailable', 'This host verifies no challenge.', 503);
			return token !== null &&
				token !== '' &&
				(yield* turnstile
					.verify(token, ip)
					.pipe(
						Effect.mapError((error) => FuselageError.make('unavailable', 'facility', error.reason))
					))
				? null
				: refused('forbidden', 'forbidden', 403);
		});
		const forbidden = refused('forbidden', 'Visitors may not do this.', 403);
		const read = Effect.gen(function* () {
			const verdict = yield* requestReadRate(request, auth).pipe(
				Effect.provideService(RateLimits, rateLimits)
			);
			return verdict.ok ? null : rateLimitedResponse(verdict.retryAfter);
		});
		if (auth.kiosk !== undefined && path === PATHS.live) return yield* read;
		if (path === PATHS.q && request.method === 'POST') {
			const limited = yield* read;
			if (limited !== null) return limited;
			const body = yield* requestBody(request, QBody);
			return body.reads.every((read) => wireReadAdmitted(auth, read)) ? null : forbidden;
		}
		if (path === PATHS.act && request.method === 'POST') {
			const admission = yield* requestActRate(request, auth).pipe(
				Effect.provideService(RateLimits, rateLimits)
			);
			const limited = admission.verdict.ok
				? null
				: rateLimitedResponse(admission.verdict.retryAfter);
			const checked = limited ?? (yield* challenge);
			if (checked !== null) return checked;
			const body = yield* requestBody(request, ActBody);
			if (!('acts' in body)) {
				// a call its public policies name; the engine decodes its input and answers its declared output
				const automation =
					body.callable === 'run' && Predicate.isObject(body.input)
						? body.input['automation']
						: undefined;
				return typeof automation === 'string' && admit_visitor(auth, { run: automation }) === null
					? null
					: forbidden;
			}
			return Object.keys(body.acts).every((callable) => {
				const dot = callable.lastIndexOf('.');
				return (
					dot > 0 &&
					admit_visitor(auth, { act: callable.slice(0, dot), verb: callable.slice(dot + 1) }) ===
						null
				);
			})
				? null
				: forbidden;
		}
		if (path.startsWith(PATHS.files) && request.method === 'PUT') {
			const limited = yield* charge('upload');
			return limited ?? (yield* challenge);
		}
		if (path.startsWith(PATHS.files) && (request.method === 'GET' || request.method === 'HEAD'))
			return null;
		return forbidden;
	});
	const ready = (
		boot: ShellBoot,
		authority: Authority,
		headers: Readonly<Record<string, string>> = {}
	): BootState => ({ _tag: 'Ready', boot, authority, headers });
	const rejected = (
		response: HttpServerResponse.HttpServerResponse
	): Extract<BootState, { readonly _tag: 'Refused' }> => ({ _tag: 'Refused', response });
	/** The workspace as the access pages show it: every boot answer carries it, a refused or failed one included. */
	const shellWorkspace = (): ShellBoot['workspace'] => {
		const workspace = c.workspace(),
			logo = workspace.icons?.[0]?.src;
		const env = environment_label(c.environment);
		return {
			name: workspace.name,
			handle: workspace.handle,
			locale: m.workspace.locale,
			languages: languagesOf(m),
			tz: m.workspace.tz,
			...(logo === undefined ? {} : { logo }),
			...(env === null ? {} : { environment: env }),
			...(c.apex === undefined ? {} : { apex: c.apex }),
			...(c.sso === undefined ? {} : { sso: c.sso }),
			...(c.live === undefined ? {} : { live: c.live }),
			...(c.recovery === undefined ? {} : { recovery: c.recovery }),
			...(c.billing === undefined ? {} : { billing: c.billing }),
			...(c.organization === undefined ? {} : { organization: true as const }),
			...(c.organization_rename_url === undefined
				? {}
				: { organization_rename_url: c.organization_rename_url }),
			...(c.skills === undefined ? {} : { skills: true as const }),
			feedback: true,
			...(c.usage === undefined ? {} : { usage: true as const })
		};
	};
	const bootState = Effect.fn('shell.bootState')(function* (
		request: HttpServerRequest.HttpServerRequest,
		x: Caller
	): Effect.fn.Return<BootState, EngineError> {
		const url = requestUrl(request);
		const app = publicApp(url.searchParams.get('app'));
		const activeTheme = yield* cachedWorkspaceTheme(db);
		let ws: ShellBoot['workspace'] = {
			...shellWorkspace(),
			...(activeTheme.theme === null ? {} : { theme: activeTheme.theme })
		};
		// a kiosk boot names its kiosk: signed-out callers boot only public kiosks (no sign-in, the
		// requests run as the assigned policies); members boot any kiosk they may open, with the boot catalog
		// cut to what the kiosk may read. Anything else is unauthenticated (signed-out) or forbidden.
		const kioskName = Option.getOrNull(requestKiosk(request, true));
		if (kioskName !== null) {
			let v = yield* visitorOf(request);
			const meAuth = x.authority?.actor.kind === 'member' ? x.authority : null;
			const open = (visitor: Visitor) =>
				kioskBoot(m, kioskName, meAuth, visitor).pipe(Effect.provideService(Identity, identity));
			let opened = yield* open(v);
			if (opened._tag === 'Visitor' && !v.anonymous) {
				const minted = yield* mintVisitor(request, opened.authority);
				if (minted !== null) opened = yield* open((v = minted));
			}
			if (opened._tag === 'Unknown') return rejected(refused('not_found', 'No such kiosk.', 404));
			if (opened._tag === 'SignIn')
				return rejected(
					json(
						{ error: { code: 'unauthenticated', message: 'Sign in first.', workspace: ws } },
						401
					)
				);
			if (opened._tag === 'Closed') return rejected(refused('forbidden', opened.message, 403));
			const actor = x.authority?.actor;
			const me =
				x.authority !== null && actor !== undefined && actor.kind === 'member'
					? { auth: x.authority, actor }
					: null;
			if (me !== null) {
				const kioskAuth = opened.authority;
				const b = {
					...(yield* bootFor(
						m,
						ws,
						me.auth,
						c.studio !== undefined,
						visibility ? yield* memberNav(me.auth) : undefined
					)),
					name:
						Option.getOrNull(
							yield* db.one(Schema.Struct({ name: Schema.NullOr(Schema.String) }), {
								text: 'SELECT name FROM sys_user WHERE id = $1',
								params: [me.actor.id]
							})
						)?.name ?? null,
					preview: x.preview,
					catalog: yield* exposure(m, kioskAuth),
					read_catalog: yield* read_catalog(m, kioskAuth),
					automations: automation_inputs(m, kioskAuth),
					operation_outputs: operation_output_catalog(m, kioskAuth),
					search: manifestItems(m, kioskAuth, false)
				};
				return ready(b, kioskAuth);
			}
			const auth = opened.authority;
			const site_key =
				(challenge_of(m, kioskName) ?? m.workspace.signup?.challenge) === undefined
					? undefined
					: turnstile?.site_key;
			const b = {
				...(yield* bootFor(m, ws, auth)),
				nav: [],
				visitor: { app: kioskName, ...(site_key === undefined ? {} : { site_key }) }
			};
			return ready(b, auth, visitorCookie(v));
		}
		// a visitor page (unless the member signed in holds it, or an admin is in policy preview): an anonymous user is minted when absent, and the page sees
		// only its own app
		if (
			app !== null &&
			!(
				x.authority !== null &&
				(holds_public(x.authority, app) || (x.preview !== null && 'policy' in x.preview))
			)
		) {
			let v = yield* visitorOf(request);
			let auth = yield* authorities.visitor(app, v.id, v.anonymous);
			if (!v.anonymous) {
				const minted = yield* mintVisitor(request, auth);
				if (minted !== null) auth = yield* authorities.visitor(app, (v = minted).id, true);
			}
			const site_key =
				(challenge_of(m, app) ?? m.workspace.signup?.challenge) === undefined
					? undefined
					: turnstile?.site_key;
			const b = {
				...(yield* bootFor(m, ws, auth)),
				visitor: { app, ...(site_key === undefined ? {} : { site_key }) }
			};
			return ready(b, auth, visitorCookie(v));
		}
		const auth = x.authority;
		// a print (`?print`) boots its run's reads alone: no navigation, no member surfaces
		if (auth?.render === true) return ready({ ...(yield* bootFor(m, ws, auth)), nav: [] }, auth);
		// the access pages name the workspace (and its environment) to a signed-out caller
		if (auth === null || auth.actor.kind !== 'member')
			return rejected(
				json({ error: { code: 'unauthenticated', message: 'Sign in first.', workspace: ws } }, 401)
			);
		const s = surfaces(m, auth.actor, auth.admin, c.studio !== undefined, c.live !== undefined);
		const noticePort = c.notice;
		const bundlePort = c.studio?.bundle?.bind(c.studio);
		// none waits on another: the member's name, the workspace's, active envoys and agent settings are one trip; the inbox is the
		// shell's live view (`INBOX_READ`), never the boot's
		const [[users, envoys, agentRows], notice, studio_bundle, host_surfaces] = yield* Effect.all(
			[
				db.read([
					{
						text: `SELECT u.name, u.email, u.phone, p.channel, p.approvals, p.alerts, p.bulletin, (SELECT name FROM sys_workspace) AS workspace_name
FROM sys_user u
LEFT JOIN fus_notification_preferences p ON p.member = u.id
WHERE u.id = $1`,
						params: [auth.actor.id]
					},
					activeEnvoysRead,
					{ text: "SELECT value FROM sys_config WHERE key = 'agent'", params: [] }
				]),
				noticePort === undefined ? Effect.succeed(null) : hostCall(() => noticePort(auth)),
				s.studio && bundlePort !== undefined ? hostCall(() => bundlePort()) : Effect.succeed(null),
				hostSurfaces(auth)
			],
			{ concurrency: 'unbounded' }
		);
		const agentCfg =
			agentRows === undefined
				? null
				: (Option.getOrNull(
						yield* decodeOne(
							Schema.Struct({ value: Schema.fromJsonString(AgentSettings) }),
							agentRows
						)
					)?.value ?? null);
		const user =
			users === undefined
				? Option.none()
				: yield* decodeOne(
						Schema.Struct({
							name: Schema.NullOr(Schema.String),
							email: Schema.NullOr(Schema.String),
							phone: Schema.NullOr(Schema.String),
							channel: Schema.NullOr(Schema.Literals(['email', 'sms'])),
							approvals: Schema.NullOr(Schema.Boolean),
							alerts: Schema.NullOr(Schema.Boolean),
							bulletin: Schema.NullOr(Schema.Boolean),
							workspace_name: Schema.NullOr(Schema.String)
						}),
						users
					);
		const memberRow = Option.getOrNull(user);
		const transport = Option.getOrUndefined(yield* Effect.serviceOption(Transport));
		const smsAvailable = transport?.sms !== false;
		const deliverableEmail =
			memberRow?.email != null && isDeliverableEmail(memberRow.email) ? memberRow.email : null;
		const deliverablePhone =
			memberRow?.phone != null && isDeliverablePhone(memberRow.phone) ? memberRow.phone : null;
		ws = { ...ws, name: memberRow?.workspace_name ?? ws.name };
		const runtimeEnvoys = envoys === undefined ? [] : yield* activeEnvoysOf(envoys);
		const b: ShellBoot = {
			...(yield* bootFor(
				m,
				ws,
				auth,
				c.studio !== undefined,
				visibility ? yield* memberNav(auth) : undefined,
				agentCfg?.personal_mcp === true
			)),
			name: memberRow?.name ?? null,
			preview: x.preview,
			surfaces: s,
			push: s.inbox ? (c.push?.public_key ?? null) : null,
			...(s.inbox
				? {
						notifications: {
							channel:
								memberRow?.channel ??
								(deliverableEmail !== null
									? 'email'
									: smsAvailable && deliverablePhone !== null
										? 'sms'
										: 'email'),
							approvals: memberRow?.approvals ?? true,
							...(auth.admin ? { alerts: memberRow?.alerts ?? true } : {}),
							bulletin: memberRow?.bulletin ?? true,
							email: deliverableEmail,
							phone: deliverablePhone,
							sms_available: smsAvailable
						}
					}
				: {}),
			...(c.ai === false ? { ai_unconfigured: true as const } : {}),
			...(notice === null ? {} : { notice }),
			...(c.client === undefined ? {} : { client: c.client }),
			...(c.browser_sign_ins === undefined || !signsIn(auth)
				? {}
				: { browser_sign_ins: c.browser_sign_ins }),
			...(studio_bundle === null ? {} : { studio_bundle }),
			...(host_surfaces.length === 0 ? {} : { host_surfaces }),
			envoys: Object.fromEntries(runtimeEnvoys.map(({ id, name }) => [id, name]))
		};
		// the session slides in the database (a day at most between refreshes); every boot carries it to the cookie too, so a
		// member who keeps coming back is never signed out by a cookie that kept its first seven days
		const left =
			x.token === null || x.expiresAt === undefined
				? 0
				: Math.floor((x.expiresAt - (yield* h.now).getTime()) / 1000);
		return ready(
			b,
			auth,
			left > 0 && x.token !== null ? { 'set-cookie': cookie(names.session, x.token, left) } : {}
		);
	});
	const boot = (request: HttpServerRequest.HttpServerRequest, x: Caller) =>
		bootState(request, x).pipe(
			Effect.map((state) => {
				if (state._tag === 'Refused') return state.response;
				const etag = `"${sha256_hex(JSON.stringify(state.boot))}"`;
				const ifNoneMatch = request.headers['if-none-match'];
				if (
					ifNoneMatch !== undefined &&
					ifNoneMatch
						.split(',')
						.some((tag) => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag)
				)
					return HttpServerResponse.empty({
						status: 304,
						headers: { etag, 'cache-control': 'private, no-cache', ...state.headers }
					});
				return json({ value: state.boot }, 200, {
					etag,
					'cache-control': 'private, no-cache',
					...state.headers
				});
			})
		);
	/**
	 * Lightweight metadata probe for client cutover detection and refreshing the host's notice (zero catalog/DB overhead).
	 * A shell showing host surfaces names `surfaces` to refresh those too; no other asks the host for them.
	 */
	const meta = (request: HttpServerRequest.HttpServerRequest, x: Caller) =>
		Effect.gen(function* () {
			const noticePort = c.notice;
			const auth = x.authority !== null && x.authority.actor.kind === 'member' ? x.authority : null;
			const [notice, host_surfaces, activeTheme] = yield* Effect.all(
				[
					auth !== null && noticePort !== undefined
						? hostCall(() => noticePort(auth))
						: Effect.succeed(null),
					auth !== null && requestUrl(request).searchParams.has('surfaces')
						? hostSurfaces(auth)
						: Effect.succeed(undefined),
					cachedWorkspaceTheme(db)
				],
				{ concurrency: 'unbounded' }
			);
			return json(
				{
					value: {
						...(c.client === undefined ? {} : { client: c.client }),
						...(notice === null ? {} : { notice }),
						...(host_surfaces === undefined ? {} : { host_surfaces }),
						theme: activeTheme.theme
					}
				},
				200,
				{ 'cache-control': 'private, no-store' }
			);
		});
	const publicPage = Effect.fn('shell.publicPage')(function* (
		request: HttpServerRequest.HttpServerRequest,
		target: PublicPageRoute
	): Effect.fn.Return<PublicPageCaller, EngineError> {
		if (duplicateCredentials(request, credentialNames))
			return rejected(refused('invalid', 'Duplicate credentials are refused.', 400));
		const url = requestUrl(request);
		const next = `${url.pathname}${url.search}`;
		url.searchParams.delete('app');
		url.searchParams.delete('kiosk');
		url.searchParams.set(
			target.kind === 'app' ? 'app' : 'kiosk',
			target.kind === 'app' ? target.app : target.kiosk
		);
		let headers = Headers.remove(Headers.remove(request.headers, VISITOR_APP), HEADERS.kiosk);
		if (target.kind === 'app') headers = Headers.set(headers, VISITOR_APP, target.app);
		const selected = request.modify({ url: url.pathname + url.search, headers });
		const x = yield* baseCaller(selected);
		// a page that needs sign-in sends a signed-out caller to sign in (or sign up), and back to it after
		if (x.authority === null && !is_open_route(m, route(m, url)))
			return rejected(
				HttpServerResponse.redirect(
					under(c.public_url, `/sign-in?next=${encodeURIComponent(next)}`),
					{ status: 303 }
				)
			);
		const state = yield* bootState(selected, x);
		if (state._tag === 'Refused') return state;
		if (target.kind === 'app' && !can_open(m, state.authority, target.app))
			return rejected(refused('forbidden', 'This page is not open to you.', 403));
		return {
			...state,
			request: selected,
			base: new URL(c.public_url).pathname.replace(/\/$/, ''),
			headers: state.headers
		};
	});
	const sessionRoutes: Readonly<
		Record<
			string,
			(
				request: HttpServerRequest.HttpServerRequest,
				current: Effect.Effect<Caller, EngineError>
			) => Effect.Effect<HttpServerResponse.HttpServerResponse, EngineError>
		>
	> = {
		[`GET ${PATHS.session.methods}`]: () =>
			Effect.gen(function* () {
				const [config] = yield* h.db.read([
					{ text: `SELECT value FROM sys_config WHERE key = '${SIGNUP_KEY}'`, params: [] }
				]);
				const open = h.signup !== undefined && config?.rows[0]?.value !== 'closed',
					phone = h.phone !== undefined;
				const methods: SignInMethods = {
					email: h.mail !== undefined,
					phone,
					whatsapp: h.phone?.via.includes('whatsapp') === true,
					locale: m.workspace.locale,
					// a challenged sign-up happens on a public page, which carries the check: this one does not
					signup:
						open &&
						h.signup !== undefined &&
						(m.workspace.signup?.challenge === undefined ||
							(turnstile.site_key === undefined && h.dev_sink === true))
							? h.signup.via.filter((via) => (via === 'email' ? h.mail !== undefined : phone))
							: []
				};
				return json({ value: methods });
			}),
		[`POST ${PATHS.session.code}`]: (request) =>
			Effect.gen(function* () {
				const body = yield* requestBody(request, SessionCode);
				const ip = Option.getOrElse(request.remoteAddress, () => '0.0.0.0'),
					token = getHeader(request, HEADERS.challenge);
				let challengeFailure: Unavailable | null = null;
				const verified =
					// a local host sends nothing real and has no check to run
					m.workspace.signup?.challenge === undefined ||
					(turnstile.site_key === undefined && h.dev_sink === true)
						? Effect.succeed(true)
						: token === null || token === ''
							? Effect.succeed(false)
							: turnstile.verify(token, ip).pipe(
									Effect.catch((error) =>
										Effect.sync(() => {
											challengeFailure = error;
											return false;
										})
									)
								);
				yield* send_code(
					h,
					body.address,
					ip,
					body.via === 'whatsapp' ? 'whatsapp' : 'sms',
					verified
				).pipe(
					Effect.catch((error) =>
						challengeFailure !== null
							? Effect.fail(FuselageError.make('unavailable', 'facility', challengeFailure.reason))
							: Effect.fail(error)
					)
				);
				return json({ value: null });
			}),
		[`POST ${PATHS.session.verify}`]: (request) =>
			Effect.gen(function* () {
				const body = yield* requestBody(
					request,
					Schema.Struct({ address: Schema.String, code: Schema.String })
				);
				// the visitor's anonymous user links to the account: a newcomer becomes it, an existing account absorbs it
				const v = yield* visitorOf(request);
				const session = yield* verify_code(
					h,
					body.address,
					body.code,
					Option.getOrElse(request.remoteAddress, () => '0.0.0.0'),
					v.anonymous ? v.id : null
				);
				if (v.anonymous && session.user !== v.id) yield* mergeAnonymous(h, m, v.id, session.user);
				const maxAge = Math.max(
					0,
					Math.floor((Date.parse(session.expiresAt) - (yield* h.now).getTime()) / 1000)
				);
				const response = json({ value: { user: session.user } }, 200, {
					'set-cookie': cookie(names.session, session.token, maxAge)
				});
				return v.token === null
					? response
					: response.pipe(
							HttpServerResponse.setCookiesUnsafe([
								[
									names.visitor,
									'',
									{
										path: base_path(c.public_url) || '/',
										httpOnly: true,
										secure,
										partitioned: secure,
										sameSite: secure ? 'none' : 'lax',
										maxAge: 0
									}
								]
							])
						);
			}),
		[`POST ${PATHS.session.signout}`]: (request) =>
			Effect.gen(function* () {
				const token = sessionToken(request, names.session);
				if (token !== null) {
					yield* revokeSession(h, token);
				}
				return HttpServerResponse.empty({ status: 204 }).pipe(
					HttpServerResponse.setCookiesUnsafe([
						[
							names.session,
							'',
							{
								path: base_path(c.public_url) || '/',
								httpOnly: true,
								secure,
								partitioned: secure,
								sameSite: secure ? 'none' : 'lax',
								maxAge: 0
							}
						],
						[
							names.preview,
							'',
							{
								path: base_path(c.public_url) || '/',
								httpOnly: true,
								secure,
								partitioned: secure,
								sameSite: secure ? 'none' : 'lax',
								maxAge: 0
							}
						]
					])
				);
			}),
		[`GET ${PATHS.session.invitation}/:id`]: (request) =>
			Effect.gen(function* () {
				const id = yield* Effect.try({
					try: () =>
						decodeURIComponent(
							requestUrl(request).pathname.slice(PATHS.session.invitation.length + 1)
						),
					catch: () => invalid('Malformed invitation path.')
				});
				const view = yield* inspectInvitation(h, id);
				return view === null
					? refused('not_found', 'No such invitation.', 404)
					: json({ value: view });
			}),
		[`POST ${PATHS.session.invitation}`]: (request, current) =>
			Effect.gen(function* () {
				const body = yield* requestBody(request, Body),
					caller = yield* current;
				if (caller.real?.actor.kind !== 'member')
					return refused('unauthenticated', 'Sign in first.', 401);
				if (typeof body['id'] !== 'string')
					return yield* Effect.fail(invalid('The body is { id }.'));
				return json({
					value: yield* acceptInvitation(h, { user: caller.real.actor.id }, body['id'])
				});
			}),
		[`GET ${PATHS.session.email_change}/:token`]: (request) =>
			Effect.gen(function* () {
				const token = yield* Effect.try({
					try: () =>
						decodeURIComponent(
							requestUrl(request).pathname.slice(PATHS.session.email_change.length + 1)
						),
					catch: () => invalid('Malformed verification path.')
				});
				const view = yield* inspectEmailChange(h, token);
				return view === null
					? refused('not_found', 'This verification link is invalid or already used.', 404)
					: json({ value: view });
			}),
		[`POST ${PATHS.session.email_change}`]: (request) =>
			Effect.gen(function* () {
				const body = yield* requestBody(request, Body);
				if (typeof body['token'] !== 'string')
					return yield* Effect.fail(invalid('The body is { token }.'));
				return json({
					value: yield* confirmEmailChange(h, body['token'])
				});
			})
	};
	const session = (
		request: HttpServerRequest.HttpServerRequest,
		path: string,
		current: Effect.Effect<Caller, EngineError>
	) => {
		const key =
			request.method === 'GET' && path.startsWith(`${PATHS.session.invitation}/`)
				? `GET ${PATHS.session.invitation}/:id`
				: request.method === 'GET' && path.startsWith(`${PATHS.session.email_change}/`)
					? `GET ${PATHS.session.email_change}/:token`
					: `${request.method} ${path}`;
		const route = sessionRoutes[key];
		return route === undefined ? Effect.succeed(null) : route(request, current);
	};
	const manageInstance = Effect.fn('shell.manageInstance')(function* (
		auth: Authority,
		instance: string
	) {
		const found = yield* db.one(Schema.Struct({ owner: Schema.NullOr(Schema.String) }), {
			text: 'SELECT owner::text AS owner FROM sys_integration WHERE id = $1',
			params: [instance]
		});
		if (Option.isNone(found))
			return yield* Effect.fail(
				FuselageError.make('not_found', 'admission', 'No such integration instance.')
			);
		// Personal connections are strictly owner-isolated: never accessible to admins or other members.
		if (found.value.owner !== null) {
			if (
				auth.actor.kind !== 'member' ||
				auth.actor.external ||
				auth.actor.id !== found.value.owner
			)
				return yield* Effect.fail(
					FuselageError.make(
						'forbidden',
						'admission',
						'You may not manage this integration instance.'
					)
				);
			return;
		}
		const at = yield* h.now;
		// the instance's update checks judge a host verb on it
		const allowed = yield* mayUpdate(
			{ manifest: m, db, guest },
			'sys_integration',
			instance,
			auth,
			{
				now: at.toISOString(),
				today: DateTime.formatIsoDate(DateTime.makeZonedUnsafe(at, { timeZone: m.workspace.tz })),
				tz: m.workspace.tz
			}
		);
		if (allowed !== true)
			return yield* Effect.fail(
				FuselageError.make(
					allowed === null ? 'not_found' : 'forbidden',
					'admission',
					allowed === null
						? 'No such integration instance.'
						: 'You may not manage this integration instance.'
				)
			);
	});
	// A tour may span a membership change on another host. Re-read the actor before
	// planning, after inference, on each advance and before acknowledging its render.
	const guideSurface = Effect.fn('shell.guideSurface')(function* (
		member: string,
		locale?: string | undefined
	) {
		const current = yield* new Authorities(m, release).member(h.db, h.publication, member);
		if (!current || c.live !== undefined) return { current, catalogue: [] };
		const workspace = shellWorkspace();
		const available = yield* memberNav(current);
		const targetLocale = locale ?? m.workspace.locale;
		const localizedMessages = workspace_text(m.messages, m.locales, targetLocale);
		const framework = targetLocale.toLowerCase().startsWith('zh') ? SHELL_ZH : undefined;
		const personalMcp = (yield* agentSettings(db)).personal_mcp === true;
		const catalogue = tourTargets(
			{
				workspace,
				actor: current.actor,
				admin: current.admin,
				preview: null,
				visitor: null,
				nav: available,
				personal_connections: personalConnectionsFor(m, current, false, personalMcp),
				surfaces: surfaces(m, current.actor, current.admin, c.studio !== undefined, false),
				catalog: yield* exposure(m, current)
			},
			(m.workspace.connections?.length ?? 0) > 0 ||
				Object.values(m.integrations).some((def) => scope_of(def) !== 'personal'),
			(key) => localizedMessages[key] ?? framework?.[key] ?? key
		);
		return { current, catalogue };
	});
	const shell = Effect.fn('shell.shell')(function* (
		request: HttpServerRequest.HttpServerRequest,
		path: string,
		x: Caller
	) {
		if (path === SHELL && request.method === 'GET') return yield* boot(request, x);
		if (path === `${SHELL}/meta` && request.method === 'GET') return yield* meta(request, x);
		const auth = x.authority;
		if (auth === null || auth.actor.kind !== 'member')
			return refused('unauthenticated', 'Sign in first.', 401);
		if (
			c.live !== undefined &&
			(path === `${SHELL}/settings` ||
				path === `${SHELL}/settings/retention-preview` ||
				path === `${SHELL}/runs/automations/enabled` ||
				path === `${SHELL}/organization` ||
				path === `${SHELL}/skills` ||
				path === `${SHELL}/skills/file` ||
				path === `${SHELL}/alerts`)
		)
			return refused('forbidden', NOT_IN_PREVIEW, 403);
		const url = requestUrl(request);
		const s = surfaces(m, auth.actor, auth.admin, c.studio !== undefined, c.live !== undefined);
		switch (`${request.method} ${path.slice(SHELL.length)}`) {
			case 'POST /tour/plan':
			case 'POST /tour/move': {
				if (
					x.preview ||
					auth.agent ||
					auth.kiosk ||
					auth.render ||
					!x.token ||
					getHeader(request, VISITOR_APP) ||
					getHeader(request, HEADERS.kiosk)
				)
					return refused('forbidden', 'A tour requires a signed-in workspace tab.', 403);
				const now = yield* Clock.currentTimeMillis;
				const owner = sha256_hex(JSON.stringify([auth.actor.id, x.token]));
				if (path.endsWith('/move')) {
					const { catalogue } = yield* guideSurface(auth.actor.id);
					const move = yield* requestBody(request, TourMove);
					const position = tours.move(owner, move, catalogue, now);
					if (!position) yield* Effect.logInfo('tour.step.refused');
					else if (move.direction === 'end' && move.outcome)
						yield* Effect.logInfo('tour.' + move.outcome);
					return position
						? json({ value: position })
						: refused('forbidden', 'This step is no longer available.', 403);
				}
				const input = yield* requestBody(
					request,
					Schema.Struct({
						goal: Schema.String,
						locale: Schema.String,
						tab: Schema.String,
						page: Schema.String
					})
				);
				if (
					input.goal.length > 600 ||
					input.tab.length > 80 ||
					!input.tab ||
					input.page.length > 400 ||
					input.locale.length > 40
				)
					return refused('invalid', 'Invalid tour request.', 400);
				const { current, catalogue } = yield* guideSurface(auth.actor.id, input.locale);
				if (!current || !catalogue.length)
					return refused('forbidden', 'The tour is unavailable for this session.', 403);
				// no goal is "show me around": planned from the catalogue alone, with no model and no wait
				if (input.goal.trim() === '') {
					const steps = overview(catalogue, input.locale);
					const session = yield* newId;
					if (steps.length === 0 || !tours.start(session, owner, input.tab, steps, now, input.page))
						return refused('unavailable', 'The tour is unavailable for this session.', 503);
					yield* Effect.logInfo('tour.overview');
					return sseResponse(
						Stream.make<readonly TourPlanStreamEvent[]>(
							{
								t: 'step',
								step: {
									id: 'verify',
									label: input.locale.toLowerCase().startsWith('zh')
										? `已验证 ${steps.length} 个步骤`
										: `Verified ${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`,
									status: 'done'
								}
							},
							{
								t: 'done',
								value: {
									outcome: 'route',
									session,
									steps,
									checks: initialChecks(steps, catalogue, input.page)
								}
							}
						)
					);
				}
				// a goal is Norbius's to plan
				if (c.ai === false || !s.agent)
					return refused('unavailable', 'Norbius is unavailable.', 503);
				const charges = charges_for(current, ['agent'], {
					actor: auth.actor.id,
					ip: yield* rateLimits.ipBucket(Option.getOrElse(request.remoteAddress, () => '0.0.0.0'))
				});
				const budget = yield* rateLimits.charge(charges, now);
				if (!budget.ok) return rateLimitedResponse(budget.retryAfter);
				yield* rateLimits.save({ charges, now });
				const agents = yield* Effect.serviceOption(Agents);
				if (Option.isNone(agents)) return refused('unavailable', 'Norbius is unavailable.', 503);
				const actorId = auth.actor.id;
				const zh = input.locale.toLowerCase().startsWith('zh');
				const labelOf = (en: string, cnText: string) => (zh ? cnText : en);
				const events = Stream.callback<TourPlanStreamEvent>((queue) =>
					Effect.gen(function* () {
						const emit = (step: TourPlanStep) => {
							Queue.offerUnsafe(queue, { t: 'step', step });
						};
						emit({
							id: 'surface',
							label: labelOf(
								`Checked ${catalogue.length} reachable ${catalogue.length === 1 ? 'destination' : 'destinations'}`,
								`已检查 ${catalogue.length} 个可访问入口`
							),
							status: 'done'
						});
						let activeThink: { id: string; doneLabel: string } | undefined;
						const finishThink = () => {
							if (activeThink !== undefined) {
								emit({ id: activeThink.id, label: activeThink.doneLabel, status: 'done' });
								activeThink = undefined;
							}
						};
						const toolLabels = new Map<string, { doneLabel: string; detail?: string }>();
						const readDetail = (toolInput: unknown, key: string): string | undefined => {
							if (typeof toolInput !== 'object' || toolInput === null || Array.isArray(toolInput))
								return undefined;
							const v: unknown = Reflect.get(toolInput, key);
							if (typeof v === 'string' && v.trim() !== '') return v.trim().slice(0, 80);
							if (Array.isArray(v)) {
								const joined = v
									.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
									.join(', ');
								return joined === '' ? undefined : joined.slice(0, 80);
							}
							return undefined;
						};
						const replyResult = yield* Effect.result(
							agents.value.guide({
								authority: current,
								goal: input.goal,
								locale: input.locale,
								page: input.page,
								catalogue,
								onProgress: (event) =>
									Effect.sync(() => {
										if (event.kind === 'thinking') {
											finishThink();
											const id = `think:${event.turn}`;
											const runningLabel =
												event.turn === 1
													? labelOf('Understanding request…', '正在理解您的目标…')
													: labelOf('Planning route…', '正在规划路线…');
											const doneLabel =
												event.turn === 1
													? labelOf('Understood request', '已理解目标')
													: labelOf('Planned next step', '已确定下一步');
											activeThink = { id, doneLabel };
											emit({ id, label: runningLabel, status: 'running' });
											return;
										}
										if (event.kind === 'tool_start') {
											finishThink();
											let runningLabel: string;
											let doneLabel: string;
											let detail: string | undefined;
											switch (event.name) {
												case 'describe_workspace':
													runningLabel = labelOf('Inspecting workspace…', '正在检查工作区…');
													doneLabel = labelOf('Inspected workspace', '已检查工作区');
													detail = readDetail(event.input, 'names');
													break;
												case 'workspace_grep':
													runningLabel = labelOf(
														'Searching workspace source…',
														'正在搜索工作区源码…'
													);
													doneLabel = labelOf('Searched workspace source', '已搜索工作区源码');
													detail = readDetail(event.input, 'pattern');
													break;
												case 'workspace_read':
													runningLabel = labelOf(
														'Reading workspace source…',
														'正在查看工作区源码…'
													);
													doneLabel = labelOf('Read workspace source', '已查看工作区源码');
													detail = readDetail(event.input, 'path');
													break;
												case 'workspace_glob':
												case 'workspace_list_dir':
													runningLabel = labelOf(
														'Listing workspace source…',
														'正在查看工作区文件…'
													);
													doneLabel = labelOf('Listed workspace source', '已查看工作区文件');
													detail =
														readDetail(event.input, 'path') ?? readDetail(event.input, 'pattern');
													break;
												case 'skill':
													runningLabel = labelOf(
														'Reading workspace guidance…',
														'正在查阅工作区说明…'
													);
													doneLabel = labelOf('Read workspace guidance', '已查阅工作区说明');
													detail = readDetail(event.input, 'name');
													break;
												case 'submit': {
													runningLabel = labelOf(
														'Drafting walkthrough steps…',
														'正在生成引导步骤…'
													);
													doneLabel = labelOf('Drafted walkthrough steps', '已生成引导步骤');
													const matched = matchedStreamTargets(
														JSON.stringify(event.input),
														catalogue,
														input.locale
													);
													detail = matched.length > 0 ? matched.join(' · ') : undefined;
													break;
												}
												default:
													runningLabel = labelOf('Checking workspace…', '正在检查工作区…');
													doneLabel = labelOf('Checked workspace', '已检查工作区');
											}
											toolLabels.set(event.id, {
												doneLabel,
												...(detail === undefined ? {} : { detail })
											});
											emit({
												id: event.id,
												label: runningLabel,
												...(detail === undefined ? {} : { detail }),
												status: 'running'
											});
											return;
										}
										const saved = toolLabels.get(event.id);
										const label = !event.ok
											? event.name === 'submit'
												? labelOf('Adjusting walkthrough steps…', '正在调整引导步骤…')
												: labelOf('Check returned no match', '检查未找到匹配')
											: (saved?.doneLabel ?? labelOf('Checked workspace', '已检查工作区'));
										emit({
											id: event.id,
											label,
											...(saved?.detail === undefined ? {} : { detail: saved.detail }),
											status: event.ok ? 'done' : 'error'
										});
									})
							})
						);
						if (Result.isFailure(replyResult)) {
							const err = replyResult.failure;
							if (activeThink !== undefined) {
								emit({
									id: activeThink.id,
									label: labelOf('Could not plan route', '规划路线失败'),
									status: 'error'
								});
								activeThink = undefined;
							} else {
								emit({
									id: 'plan',
									label: labelOf('Could not plan route', '规划路线失败'),
									status: 'error'
								});
							}
							const code = err._tag === 'FuselageError' ? err.code : 'upstream';
							const status =
								code === 'rate_limited'
									? 429
									: code === 'unavailable'
										? 503
										: code === 'invalid'
											? 422
											: 502;
							Queue.offerUnsafe(queue, {
								t: 'error',
								code,
								message: err instanceof Error ? err.message : String(err),
								status
							});
							yield* Queue.end(queue);
							return;
						}
						finishThink();
						emit({
							id: 'verify',
							label: labelOf('Verifying permissions and route…', '正在校验权限与路线…'),
							status: 'running'
						});
						const fresh = (yield* guideSurface(actorId, input.locale)).catalogue;
						const outline = verifiedOutline(replyResult.success, fresh, input.locale, input.goal);
						if (!outline) {
							yield* Effect.logInfo('tour.preflight.refused');
							emit({
								id: 'verify',
								label: labelOf('No verified route available', '未找到可验证的路线'),
								status: 'error'
							});
							Queue.offerUnsafe(queue, {
								t: 'error',
								code: 'invalid',
								message: labelOf(
									'No verified route to that goal is available.',
									'未找到可到达该目标的已验证路线。'
								),
								status: 422
							});
							yield* Queue.end(queue);
							return;
						}
						yield* Effect.logInfo('tour.' + outline.outcome);
						// a goal with no route has nothing to walk: no session
						if (outline.outcome !== 'route' && outline.outcome !== 'workaround') {
							emit({
								id: 'verify',
								label:
									outline.outcome === 'missing'
										? labelOf('Checked workspace capabilities', '已检查工作区能力')
										: labelOf('Checked request', '已检查请求'),
								status: 'done'
							});
							Queue.offerUnsafe(queue, { t: 'done', value: outline });
							yield* Queue.end(queue);
							return;
						}
						const session = yield* newId;
						if (
							!tours.start(
								session,
								owner,
								input.tab,
								outline.steps,
								yield* Clock.currentTimeMillis,
								input.page
							)
						) {
							emit({
								id: 'verify',
								label: labelOf('Too many active tours', '活动导览数量已达上限'),
								status: 'error'
							});
							Queue.offerUnsafe(queue, {
								t: 'error',
								code: 'unavailable',
								message: labelOf('Too many active tours.', '活动导览数量已达上限。'),
								status: 503
							});
							yield* Queue.end(queue);
							return;
						}
						emit({
							id: 'verify',
							label: labelOf(
								`Verified ${outline.steps.length} ${outline.steps.length === 1 ? 'step' : 'steps'}`,
								`已验证 ${outline.steps.length} 个步骤`
							),
							status: 'done'
						});
						Queue.offerUnsafe(queue, {
							t: 'done',
							value: {
								session,
								...outline,
								checks: initialChecks(outline.steps, fresh, input.page)
							}
						});
						yield* Queue.end(queue);
					}).pipe(
						Effect.catch((err) =>
							Effect.gen(function* () {
								Queue.offerUnsafe(queue, {
									t: 'step',
									step: {
										id: 'verify',
										label: labelOf('Could not verify route', '路线校验失败'),
										status: 'error'
									}
								});
								Queue.offerUnsafe(queue, {
									t: 'error',
									code: 'internal',
									message: err instanceof Error ? err.message : String(err),
									status: 500
								});
								yield* Queue.end(queue);
							})
						)
					)
				);
				return sseResponse(events);
			}
			case 'GET /inbox':
				return s.inbox
					? json({ value: yield* inbox(h.db, auth, readNotice) })
					: refused('forbidden', 'No inbox for this member.', 403);
			case 'GET /runs': {
				// the Runs surface is staff's; a holder of an automation (external included) reads its runs through `fuselage.runs`
				const one = url.searchParams.get('automation') ?? undefined;
				if (
					!s.runs &&
					!(one !== undefined && visible_run_names(auth).includes(one)) &&
					url.searchParams.get('id') === null
				)
					return refused('forbidden', 'No runs for this member.', 403);
				const id = url.searchParams.get('id');
				if (id === null)
					return json({
						value: (yield* runList(h.db, auth, {
							limit: Number(url.searchParams.get('limit') ?? 100) || 100,
							automation: one
						})).rows
					});
				const run = yield* runs.view(auth, id).pipe(Effect.map(Option.getOrNull));
				return run === null
					? refused('not_found', 'Not found or no access.', 404)
					: json({
							value: {
								...run,
								...(run.detail === 'full' && run.result !== undefined
									? {
											files: outputFiles(
												m.automations[run.automation]?.output,
												run.result,
												m.custom_fields,
												m.models
											)
										}
									: {}),
								// who reads the run's input reads its log: what it printed can hold no less
								...(run.detail === 'full'
									? {
											logs: yield* runLog({ logs, db }, run.id),
											log_access: yield* runLogAccess(auth, run.id)
										}
									: {})
							}
						});
			}
			case 'GET /runs/log': {
				const id = url.searchParams.get('id') ?? '';
				const access = url.searchParams.get('access') ?? '';
				if (!same_secret(access, yield* runLogAccess(auth, id)))
					return refused(
						'forbidden',
						'Reopen the run to read its logs under your current access.',
						403
					);
				return json({
					value: yield* runLog({ logs, db }, id, url.searchParams.get('after') ?? undefined)
				});
			}
			case 'POST /runs/stop': {
				// whoever reads the run in full may stop it
				const { id } = yield* requestBody(request, RunId);
				const run = yield* runs.stop(auth, id).pipe(Effect.map(Option.getOrNull));
				return run === null
					? refused('not_found', 'Not found or no access.', 404)
					: json({ value: run });
			}
			case 'GET /runs/automations': {
				if (!s.runs && visible_run_names(auth).length === 0)
					return refused('forbidden', 'No runs for this member.', 403);
				return json({ value: yield* queueAutomations(h.db, m, auth) });
			}
			case 'POST /runs/automations/enabled': {
				yield* requireAdmin(auth);
				const body = yield* requestBody(request, ToggleAutomationBody);
				return json({
					value: yield* audited(
						h.db,
						{
							category: 'identity',
							action: 'set_automation_enabled',
							...auditContext(auth, body)
						},
						setAutomationEnabled(
							{ manifest: m, db: h.db, publish: live.publish, ends, deadlines },
							body.automation,
							body.enabled
						)
					).pipe(Effect.provideService(Audit, audit))
				});
			}
			case 'GET /instance-messages': {
				const p = url.searchParams;
				return json({
					value: yield* instance_messages(
						h.db,
						auth,
						p.get('instance') ?? '',
						p.get('before') ?? undefined
					)
				});
			}
			case 'GET /instance-sync-health': {
				const instance = url.searchParams.get('instance') ?? '';
				yield* manageInstance(auth, instance);
				return json({ value: yield* syncs.health(instance) });
			}
			case 'POST /instance-sync-replay': {
				const { instance, ids } = yield* requestBody(request, SyncReplay);
				yield* manageInstance(auth, instance);
				return json({ value: yield* syncs.replay(instance, ids) });
			}
			case 'GET /instance-sync-dead-letters': {
				const instance = url.searchParams.get('instance') ?? '';
				yield* manageInstance(auth, instance);
				return json({ value: yield* syncs.dead_letters(instance) });
			}
			case 'POST /instance-sync-retire': {
				const { instance, id } = yield* requestBody(request, SyncRetire);
				yield* manageInstance(auth, instance);
				if (auth.actor.kind !== 'member')
					return refused('forbidden', 'A member must retire a write.', 403);
				return json({ value: yield* syncs.retire(instance, id, auth.actor.id) });
			}
			case 'POST /audit/query': {
				if (!auth.admin || auth.actor.kind !== 'member')
					return refused('forbidden', 'Only administrators may read the audit trail.', 403);
				const query = yield* requestBody(request, AuditRead);
				const { rows, next } = yield* audit.query(query);
				return json({ value: { rows: rows.map(auditLine), next } });
			}
			case 'GET /audit/detail': {
				if (!auth.admin || auth.actor.kind !== 'member')
					return refused('forbidden', 'Only administrators may read the audit trail.', 403);
				const id = url.searchParams.get('id');
				if (id === null || id.length === 0)
					return yield* Effect.fail(invalid('An audit detail requires an event id.'));
				const event = yield* audit.detail(id);
				return json({ value: event === null ? null : auditLine(event) });
			}
			case 'GET /alerts': {
				if (!auth.admin || auth.actor.kind !== 'member')
					return refused('forbidden', 'Only administrators manage workspace alerts.', 403);
				return json({ value: yield* alertsState(h.db) });
			}
			case 'POST /alerts': {
				if (!auth.admin || auth.actor.kind !== 'member')
					return refused('forbidden', 'Only administrators manage workspace alerts.', 403);
				const next = yield* requestBody(request, WorkspaceAlerts);
				return json({
					value: yield* audited(
						h.db,
						{
							category: 'identity',
							action: 'alerts.save',
							...auditContext(auth, next)
						},
						saveAlertSettings(h.db, next)
					).pipe(Effect.provideService(Audit, audit))
				});
			}
			case 'GET /settings':
				return json({ value: yield* settings(h, m, auth, secrets, hasSystem1) });
			case 'GET /settings/retention-preview':
				yield* requireAdmin(auth);
				return json({ value: yield* retentionPreview(h.db, m, yield* h.now) });
			case 'GET /settings/now':
				yield* requireAdmin(auth);
				return json({ value: yield* settingsNow(h, m) });
			case 'POST /settings':
				if (!auth.admin)
					return yield* Effect.fail(
						FuselageError.make('forbidden', 'admission', 'Only administrators manage settings.')
					);
				const op = yield* settingsOp(h.db, yield* requestBody(request, Body));
				return json({
					value: yield* audited(
						h.db,
						{
							category: 'identity',
							action: op.op,
							...auditContext(
								auth,
								op.op === 'setSecret'
									? { op: op.op, input: { name: op.input.name, value: '[credential redacted]' } }
									: op
							)
						},
						applySettings(h, m, auth, op, secrets, {
							currentSessionToken: x.token,
							publish: live.publish,
							ends,
							deadlines
						})
					).pipe(Effect.provideService(Audit, audit))
				});
			case 'POST /organization': {
				// the workspace's logo, an administrator's (never a previewed member's)
				if (c.organization === undefined)
					return refused(
						'unavailable',
						'This host keeps the branding in the workspace source.',
						503
					);
				if (!auth.admin)
					return refused('forbidden', 'Only an administrator edits the organization.', 403);
				const b = yield* requestBody(request, Branding);
				const organization = c.organization,
					branding = { logo: b.logo ?? null };
				yield* hostCall(() => organization.write(auth, branding));
				const logo =
					branding.logo === null ? null : (c.workspace().icons?.[0]?.src ?? branding.logo);
				return json({ value: { logo } });
			}
			case 'GET /skills/file': {
				const rawScope = url.searchParams.get('scope') ?? 'workspace';
				const scope: SkillScope | null =
					rawScope === 'workspace' || rawScope === 'personal' ? rawScope : null;
				const tier = url.searchParams.get('tier');
				const name = url.searchParams.get('name');
				const filePath = url.searchParams.get('path');
				if (
					scope === null ||
					(tier !== 'system' && tier !== 'external' && tier !== 'custom') ||
					!name ||
					!filePath
				)
					return refused('invalid', 'Give valid scope, tier, name, and path.', 400);
				if (scope === 'workspace' ? !auth.admin : auth.actor.external)
					return refused(
						'forbidden',
						scope === 'workspace'
							? 'Only an administrator inspects workspace skills.'
							: 'Personal skills are available to internal staff only.',
						403
					);
				if (tier === 'system') {
					if (Object.hasOwn(PLATFORM_SKILLS, name)) {
						const content =
							filePath === SKILL_FILE ? PLATFORM_SKILLS[name]?.text : platformFile(name, filePath);
						if (content === undefined) return refused('not_found', 'No such skill file.', 404);
						return json({ value: { path: filePath, content, editable: false } });
					}
					const authoring = c.skills?.authoring;
					if (authoring === undefined) return refused('not_found', 'No such skill file.', 404);
					const file = yield* hostCall(() => authoring.file(auth, name, filePath));
					return file === null
						? refused('not_found', 'No such skill file.', 404)
						: json({ value: { path: file.path, content: file.text, editable: false } });
				}
				if (tier === 'external') {
					const reader = c.skills?.file;
					if (reader === undefined)
						return refused('not_found', 'Skill file preview unavailable.', 404);
					const file = yield* hostCall(() => reader(auth, name, filePath, scope));
					return file === null
						? refused('not_found', 'No such skill file.', 404)
						: json({ value: { path: file.path, content: file.text, editable: false } });
				}
				// tier === 'custom'
				if (scope === 'workspace') {
					const spec = Object.hasOwn(m.agent.skills, name) ? m.agent.skills[name] : undefined;
					if (spec === undefined) return refused('not_found', 'No such workspace skill.', 404);
					if (filePath === SKILL_FILE || filePath === '+skill.md') {
						return json({ value: { path: filePath, content: spec.text, editable: false } });
					}
					const reader = agentHost.skill_files;
					if (reader === undefined || !spec.files.includes(filePath))
						return refused('not_found', 'No such skill file.', 404);
					const bytes = yield* hostCall(() => reader(name, filePath));
					return json({
						value: {
							path: filePath,
							content: new TextDecoder().decode(bytes),
							editable: false
						}
					});
				}
				const custom = c.skills?.custom;
				if (custom === undefined)
					return refused('not_found', 'Personal custom skills are unavailable.', 404);
				const file = yield* hostCall(() => custom.file(auth, name, filePath));
				return file === null
					? refused('not_found', 'No such skill file.', 404)
					: json({
							value: {
								path: file.path,
								content: file.text,
								editable: file.path === SKILL_FILE
							}
						});
			}
			case 'GET /skills':
			case 'POST /skills': {
				if (request.method === 'GET') {
					const rawScope = url.searchParams.get('scope') ?? 'workspace';
					const scope: SkillScope | null =
						rawScope === 'workspace' || rawScope === 'personal' ? rawScope : null;
					if (scope === null)
						return refused('invalid', 'Scope must be workspace or personal.', 400);
					if (scope === 'workspace' ? !auth.admin : auth.actor.external)
						return refused(
							'forbidden',
							scope === 'workspace'
								? 'Only an administrator manages the workspace’s skills.'
								: 'Personal skills are available to internal staff only.',
							403
						);
					const canSeeAuthoring = scope === 'workspace' || s.studio;
					const platform = Object.entries(PLATFORM_SKILLS)
						.filter(([name]) => canSeeAuthoring || !AUTHORING_SKILLS.has(name))
						.map(([name, spec]) => ({
							name,
							description: skillOf(spec.text).description,
							category: AUTHORING_SKILLS.has(name) ? ('authoring' as const) : ('platform' as const),
							files: [...spec.files]
						}));
					const skillsPort = c.skills;
					const authoringPort = skillsPort?.authoring;
					const customPort = skillsPort?.custom;
					const [hostAuthoring, external, personalCustom] = yield* Effect.all(
						[
							canSeeAuthoring && authoringPort !== undefined
								? hostCall(() => authoringPort.list(auth))
								: Effect.succeed([]),
							skillsPort !== undefined
								? hostCall(() => skillsPort.list(auth, scope))
								: Effect.succeed([]),
							scope === 'personal' && customPort !== undefined
								? hostCall(() => customPort.list(auth))
								: Effect.succeed([])
						],
						{ concurrency: 'unbounded' }
					);
					const seenSystem = new Set(platform.map((item) => item.name));
					const system = [
						...platform,
						...hostAuthoring
							.filter((item) => !seenSystem.has(item.name))
							.map((item) => ({
								name: item.name,
								description: item.description,
								category: 'authoring' as const,
								files: item.files.map((file) => file.path)
							}))
					].sort((a, b) => a.name.localeCompare(b.name));
					const custom =
						scope === 'workspace'
							? Object.entries(m.agent.skills)
									.map(([name, spec]) => ({
										kind: 'workspace' as const,
										name,
										description: skillOf(spec.text).description,
										files: [...spec.files],
										path: `src/agent/skill/${name}/+skill.md`
									}))
									.sort((a, b) => a.name.localeCompare(b.name))
							: personalCustom
									.map((item) => ({
										kind: 'personal' as const,
										...item,
										files: item.files.map((file) => file.path)
									}))
									.sort((a, b) => a.name.localeCompare(b.name));
					return json({ value: { scope, system, external, custom } });
				}
				const skills = c.skills;
				if (skills === undefined)
					return refused('unavailable', 'This host does not keep installed skills.', 503);
				if (auth.actor.external)
					return refused('forbidden', 'Personal skills are available to internal staff only.', 403);
				const raw = yield* requestBody(request, Schema.Record(Schema.String, Schema.Unknown));
				const rawScope = raw['scope'];
				const requestedScope: SkillScope = rawScope === 'personal' ? 'personal' : 'workspace';
				if (requestedScope === 'workspace' && !auth.admin)
					return refused('forbidden', 'Only an administrator manages the workspace’s skills.', 403);
				const op = yield* Schema.decodeUnknownEffect(SkillsOp)(raw).pipe(
					Effect.mapError((error) => FuselageError.make('invalid', 'decode', error.message, error))
				);
				const scope: SkillScope = op.scope ?? 'workspace';
				if (op.op === 'review')
					return json({
						value: yield* hostCall((signal) => skills.review(auth, op.source, signal, scope))
					});
				if (op.op === 'check')
					return json({
						value: yield* hostCall((signal) => skills.check(auth, op.name, signal, scope))
					});
				if (op.op === 'custom_save' || op.op === 'custom_set_active' || op.op === 'custom_remove') {
					const custom = skills.custom;
					if (custom === undefined)
						return refused('unavailable', 'This host does not keep personal custom skills.', 503);
					yield* audited(
						h.db,
						{
							category: 'integration',
							action: `skills.${op.op}`,
							...auditContext(auth, skillsAudit(op))
						},
						hostCall(() => {
							switch (op.op) {
								case 'custom_save':
									return custom.save(auth, op.name, op.text);
								case 'custom_set_active':
									return custom.set_active(auth, op.name, op.active);
								case 'custom_remove':
									return custom.remove(auth, op.name);
							}
						}).pipe(Effect.as(null)),
						() => false
					).pipe(Effect.provideService(Audit, audit));
					return json({ value: null });
				}
				yield* audited(
					h.db,
					{
						category: 'integration',
						action: `skills.${op.op}`,
						...auditContext(auth, skillsAudit(op))
					},
					hostCall((signal) => {
						switch (op.op) {
							case 'install':
								return skills.install(auth, op.install, signal, scope);
							case 'set_active':
								return skills.set_active(auth, op.name, op.active, scope);
							case 'remove':
								return skills.remove(auth, op.name, scope);
						}
					}).pipe(Effect.as(null)),
					// the host keeps the skills: no statement of the workspace's database carries a receipt
					() => false
				).pipe(Effect.provideService(Audit, audit));
				return json({ value: null });
			}
			case 'GET /feedback':
			case 'POST /feedback': {
				const feedback = c.feedback;
				if (
					!s.inbox ||
					auth.preview !== undefined ||
					x.preview ||
					c.live !== undefined ||
					auth.actor.external ||
					auth.agent ||
					auth.kiosk ||
					auth.render
				)
					return refused('forbidden', 'Feedback is available to workspace staff only.', 403);
				if (request.method === 'GET')
					return json({
						value: feedback
							? yield* hostCall(() => feedback.sent(auth))
							: yield* bulletin.sent(auth.actor.id)
					});
				const b = yield* requestBody(request, FeedbackBody);
				const files = yield* attachmentsFor(h.db, auth.actor.id, b.attachments ?? []);
				if (b.text.trim() === '' && files.length === 0)
					return yield* Effect.fail(invalid('Feedback needs text or an image.'));
				const input = { text: b.text, files, route: b.route };
				if (feedback) yield* hostCall(() => feedback.send(auth, input));
				else
					yield* bulletin.create(
						auth.actor.id,
						auth.actor.email ?? auth.actor.id,
						'feedback',
						input
					);
				return json({ value: null });
			}
			case 'POST /usage': {
				const usage = c.usage;
				if (usage === undefined) return refused('unavailable', 'This host keeps no usage.', 503);
				if (auth.preview !== undefined) return json({ value: null });
				const { views } = yield* requestBody(request, UsageBody);
				yield* hostCall(() => usage(auth, views));
				return json({ value: null });
			}
			case 'POST /page-failure': {
				const failure = yield* requestBody(request, PageFailureBody),
					{ kind } = route(m, new URL(failure.route, url));
				if (
					auth.actor.kind !== 'member' ||
					auth.preview !== undefined ||
					(kind !== 'page' && kind !== 'kiosk')
				)
					return refused('forbidden', 'Only a member’s own page tells its failures.', 403);
				yield* logs
					.write({ event: 'page.failed', severity: 'error', attributes: failure })
					.pipe(madeBy(originOf(auth.actor)));
				return json({ value: null });
			}
			case 'POST /logs/query':
				return json({
					value: yield* logPage({ logs, db }, auth, yield* requestBody(request, LogsRead))
				});
			case 'GET /studio':
			case 'POST /studio': {
				if (!s.studio || c.studio === undefined)
					return refused(
						'forbidden',
						'Foundry is for staff members on a host that serves it.',
						403
					);
				const studio = c.studio;
				if (request.method === 'GET')
					return json({ value: studio_view(yield* hostCall(() => studio.state(auth))) });
				const op = Schema.decodeUnknownOption(StudioOp, { onExcessProperty: 'error' })(
					(yield* requestBody(request, Body))['op'] ?? null
				);
				if (Option.isNone(op)) return refused('check', 'The Foundry operation is malformed.', 422);
				// a decision ends the agent's held request: tell its conversation and wake the turn that asked
				const chosen = op.value,
					decided =
						chosen.op === 'approval.decide'
							? Option.getOrUndefined(
									yield* hostCall(() => studio.state(auth)).pipe(
										Effect.tapCause((cause) =>
											Effect.logWarning(
												'Could not read Foundry state before approval decision',
												cause
											)
										),
										Effect.option
									)
								)?.approvals?.find((held) => held.id === chosen.id)
							: undefined;
				const value = yield* hostCall(() => studio.run(auth, op.value));
				const agents = yield* Effect.serviceOption(Agents);
				if (decided !== undefined && auth.actor.kind === 'member' && Option.isSome(agents)) {
					const action =
						decided.op.op === 'change.merge'
							? 'merge'
							: decided.op.op === 'rollback'
								? 'rollback'
								: 'request';
					const text =
						chosen.op === 'approval.decide' && chosen.kind === 'approved'
							? `The person approved your ${action}. It is running; check its status for progress.`
							: `The person rejected your ${action}; it did not run. Do not ask again unless something changed.`;
					yield* agents.value
						.notify({
							conversation: decided.conversation,
							text,
							id: `approval:${decided.id}`,
							as: { member: auth.actor.id }
						})
						.pipe(
							Effect.catch((cause) =>
								Effect.logWarning('The approval could not wake its conversation', cause)
							)
						);
				}
				return json({ value: studio_view(value) });
			}
			case 'GET /studio/file': {
				// one file's text on its own: a state carries the tree's sizes, never its contents
				const studio = c.studio,
					commit = url.searchParams.get('commit'),
					path = url.searchParams.get('path');
				if (!s.studio || studio === undefined)
					return refused(
						'forbidden',
						'Foundry is for staff members on a host that serves it.',
						403
					);
				if (commit === null || commit === '' || path === null || path === '')
					return refused('check', 'Give commit and path.', 422);
				return json({ value: yield* hostCall(() => studio.file(auth, commit, path)) });
			}
			case 'GET /studio/inspect': {
				const studio = c.studio;
				if (!s.studio || studio === undefined || !auth.admin)
					return refused(
						'forbidden',
						'Inspection is for administrators on a host that serves it.',
						403
					);
				const input = Schema.decodeUnknownOption(StudioInspectInput)(
					Object.fromEntries(url.searchParams)
				);
				if (Option.isNone(input))
					return refused('check', 'The inspection scope is malformed.', 422);
				return json({ value: yield* hostCall(() => studio.inspect(auth, input.value)) });
			}
			case 'GET /studio/events': {
				// pushed authoring frames (build log lines, a moved head); nothing is polled
				const watch = c.studio?.watch?.bind(c.studio);
				if (!s.studio || watch === undefined)
					return refused(
						'forbidden',
						'Foundry is for staff members on a host that streams it.',
						403
					);
				return sseResponse(
					Stream.callback<import('@norbital-ai/host-api').StudioFrame>((queue) =>
						Effect.acquireRelease(
							Effect.sync(() => watch(auth, (frame) => Queue.offerUnsafe(queue, frame))),
							(off) => Effect.sync(off)
						)
					)
				);
			}
			case 'POST /preview': {
				// only the real administrator may start or end a preview, of a member, a team, or a policy; a preview
				// environment has no preview-as (impersonation is access management, the live workspace's)
				if (c.live !== undefined) return refused('forbidden', NOT_IN_PREVIEW, 403);
				const b = yield* requestBody(request, Body),
					user = b['user'],
					team = b['team'],
					policy = b['policy'];
				if (x.real === null || !x.real.admin || x.real.agent !== undefined)
					return refused(
						'forbidden',
						'Only an administrator can preview as a member, team, or policy.',
						403
					);
				if (user === null || team === null || policy === null)
					return HttpServerResponse.empty({
						status: 204,
						headers: { 'set-cookie': cookie(names.preview, '', 0) }
					});
				if (typeof policy === 'string') {
					yield* preview_as(x.real, authorities, h.db, h.publication, { policy });
					return HttpServerResponse.empty({
						status: 204,
						headers: { 'set-cookie': cookie(names.preview, `${POLICY}${policy}`, null) }
					});
				}
				if (typeof team === 'string') {
					yield* preview_as(x.real, authorities, h.db, h.publication, { team });
					return HttpServerResponse.empty({
						status: 204,
						headers: { 'set-cookie': cookie(names.preview, `${TEAM}${team}`, null) }
					});
				}
				if (typeof user !== 'string')
					return yield* Effect.fail(
						FuselageError.make('invalid', 'decode', 'the body is { user }, { team }, or { policy }')
					);
				const impersonate = b['impersonate'] === true;
				yield* preview_as(
					x.real,
					authorities,
					h.db,
					h.publication,
					impersonate ? { member: user } : user
				);
				return HttpServerResponse.empty({
					status: 204,
					headers: {
						'set-cookie': cookie(names.preview, impersonate ? `${IMPERSONATE}${user}` : user, null)
					}
				});
			}
			case 'GET /explain': {
				// `access.explain`: the caller's own Authority, or (administrators) a member's, team's, or policy's compiled access
				const user = url.searchParams.get('user'),
					team = url.searchParams.get('team'),
					policy = url.searchParams.get('policy');
				let a: Authority = auth;
				if (user !== null || team !== null || policy !== null) {
					if (x.real === null || !x.real.admin)
						return refused(
							'forbidden',
							'Only an administrator can explain another member, team, or policy.',
							403
						);
					a = (yield* preview_as(
						x.real,
						authorities,
						h.db,
						h.publication,
						policy !== null
							? { policy, allowSystem: true }
							: team !== null
								? { team }
								: (user ?? '')
					)).authority;
				}
				const { key: _key, ...explained } = a;
				if (policy !== null) {
					const summary = manifestAccess(m).policies[policy];
					return json({ value: { ...explained, ...(summary === undefined ? {} : { summary }) } });
				}
				return json({ value: explained });
			}
		}
		const suffix = path.slice(SHELL.length);
		if (suffix.startsWith('/bulletin/')) {
			if (
				!s.inbox ||
				x.preview ||
				auth.preview !== undefined ||
				auth.agent ||
				auth.kiosk ||
				auth.render
			)
				return refused('forbidden', 'Bulletin is available to workspace staff only.', 403);
			if (
				c.feedback &&
				(yield* hostSurfaces(auth)).some(
					(surface) => surface.segment === 'improvements' && surface.feedback
				)
			)
				return refused('forbidden', 'Use the managed Bulletin.', 403);
			const body = request.method === 'GET' ? {} : yield* requestBody(request, Body);
			const agents =
				c.ai === false ? undefined : Option.getOrUndefined(yield* Effect.serviceOption(Agents));
			return json({
				value: yield* bulletin.handle(
					auth.actor.id,
					auth.actor.email ?? auth.actor.id,
					auth.admin,
					request.method,
					suffix.slice('/bulletin/'.length),
					body,
					agents
				)
			});
		}
		if (suffix === '/studio/ext' || suffix.startsWith('/studio/ext/')) {
			const handleExt = c.studio?.handle?.bind(c.studio);
			if (!s.studio || handleExt === undefined)
				return refused(
					'forbidden',
					'Host extensions are for workspace members on a host that serves them.',
					403
				);
			const body =
				request.method === 'GET' || request.method === 'HEAD' || request.method === 'DELETE'
					? undefined
					: yield* request.text.pipe(
							Effect.mapError((cause) =>
								FuselageError.make('invalid', 'decode', 'Could not read request body.', cause)
							),
							Effect.flatMap((raw) => {
								if (raw.trim() === '') return Effect.succeed(undefined);
								return Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(raw).pipe(
									Effect.mapError((cause) =>
										FuselageError.make('invalid', 'decode', 'Malformed JSON body.', cause)
									)
								);
							})
						);
			const answered = yield* hostCall(() =>
				handleExt(auth, {
					method: request.method,
					path: suffix.slice('/studio/ext'.length) || '/',
					query: url.search.startsWith('?') ? url.search.slice(1) : url.search,
					...(body === undefined ? {} : { body })
				})
			);
			return json(answered.body, answered.status);
		}
		return null;
	});
	/** `GET /manifest.webmanifest`: scope and start_url from the configured public origin, never `Host`. */
	function webmanifest(): HttpServerResponse.HttpServerResponse {
		const scope = under(h.public_url, '/'),
			workspace = c.workspace();
		return HttpServerResponse.text(
			JSON.stringify({
				id: workspace.handle,
				name: workspace.name,
				short_name: workspace.name,
				scope,
				start_url: scope,
				display: 'standalone',
				background_color: '#fdfdfc',
				theme_color: '#fdfdfc',
				icons: workspace.icons ?? []
			}),
			{ headers: { 'content-type': 'application/manifest+json' } }
		);
	}

	const authority = (request: HttpServerRequest.HttpServerRequest) =>
		caller(request).pipe(
			Effect.map((x) => Option.fromNullishOr(x.authority)),
			Effect.mapError((e) =>
				e instanceof FuselageError ? e : FuselageError.make('internal', 'admission', String(e))
			)
		);
	const handle: Handler = (request) =>
		Effect.gen(function* () {
			const path = requestUrl(request).pathname;
			// the request line as sent: `//x` would parse as an authority
			const at = request.url.indexOf('?'),
				sent = at < 0 ? request.url : request.url.slice(0, at);
			if (sent.startsWith('/') && canonical_path(sent) !== sent)
				return Option.some(
					HttpServerResponse.redirect(
						`${under(c.public_url, canonical_path(sent))}${at < 0 ? '' : request.url.slice(at)}`,
						{ status: 308 }
					)
				);
			if (duplicateCredentials(request, credentialNames))
				return Option.some(refused('invalid', 'Duplicate credentials are refused.', 400));
			if (cross_site(request, c.public_url))
				return Option.some(refused('forbidden', 'A write from another site is refused.', 403));
			if (path === '/manifest.webmanifest' && request.method === 'GET')
				return Option.some(webmanifest());
			if (path === SW && request.method === 'GET')
				return Option.some(
					HttpServerResponse.text(PUSH_WORKER, {
						headers: {
							'content-type': 'text/javascript',
							'service-worker-allowed': `${base_path(h.public_url)}/`,
							'cache-control': 'no-cache'
						}
					})
				);
			const x = yield* Effect.cached(caller(request));
			if (path.startsWith(`${FUSELAGE}/session/`))
				return Option.fromNullishOr(yield* session(request, path, x));
			if (!path.startsWith(`${FUSELAGE}/`)) {
				if (
					visibility &&
					path.startsWith('/app/') &&
					(request.method === 'GET' || request.method === 'HEAD')
				) {
					const target = route(m, requestUrl(request));
					if (target.kind === 'page') {
						const keys = route_keys(visibility, target.app, target.page);
						if (keys.length) {
							const auth = (yield* x).authority;
							if (auth?.actor.kind === 'member') {
								const visible = can_open(m, auth, target.app)
									? yield* visibleKeys(auth, keys)
									: new Set<string>();
								if (!keys.every((key) => visible.has(key)))
									return Option.some(refused('not_found', 'No such page.', 404));
							}
						}
					}
				}
				return Option.none();
			}
			const current = yield* Effect.serviceOption(SessionAuthority);
			const selected = Option.isSome(current)
				? yield* current.value.of(request)
				: yield* authority(request);
			if (Option.isSome(selected) && selected.value.actor.kind === 'visitor')
				return Option.fromNullishOr(yield* visitorGate(request, selected.value, path));
			// Norbius belongs to the live workspace: a preview reads no transcript or models (its callables refuse in `FuselageHostLive`)
			if (c.live !== undefined && (path === PATHS.agent || path.startsWith(`${PATHS.agent}/`)))
				return Option.some(refused('forbidden', NOT_IN_PREVIEW, 403));
			if (path === SHELL || path.startsWith(`${SHELL}/`))
				return Option.fromNullishOr(yield* shell(request, path, yield* x));
			return Option.none();
		}).pipe(
			// a failed boot still names its workspace, so the failure card can offer its recovery
			Effect.catch((e) => Effect.succeed(Option.some(response_error(e, bootFailure(request))))),
			Effect.catchCause((cause) =>
				Effect.logWarning(cause).pipe(
					Effect.as(Option.some(response_error(cause, bootFailure(request))))
				)
			)
		);
	const bootFailure = (request: HttpServerRequest.HttpServerRequest) =>
		request.method === 'GET' && requestUrl(request).pathname === SHELL
			? { workspace: shellWorkspace() }
			: {};
	return { authority, handle, publicPage };
});
/** The one shell's way to resolve a caller: what it remembers of them lives as long as the shell does. */
export const session_authority = Effect.map(makeShell, (shell) => shell.authority);
export const authority_of = (request: HttpServerRequest.HttpServerRequest) =>
	Effect.flatMap(SessionAuthority, (session) => session.of(request)).pipe(
		Effect.map(Option.getOrNull)
	);
export const ShellRoutes = Layer.unwrap(
	makeShell.pipe(
		Effect.map((shell) =>
			Layer.mergeAll(
				Layer.succeed(ShellHandler, { handle: shell.handle, publicPage: shell.publicPage }),
				Layer.succeed(SessionAuthority, { of: shell.authority })
			)
		)
	)
);
