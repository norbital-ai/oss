// The one wire: paths, headers, bodies and live frames shared by the host handler and the page client.
// Pure data and pure functions; the bodies' types are their Schemas' (`schema.ts`).
import type { ActOutcome, EngineActor } from '../engine/contracts.ts';
import { FuselageError, CODE } from './errors.ts';
import type { NoticeLink, WireError } from './schema.ts';

export const FUSELAGE = '/__fuselage';
/** The integrations a member may connect (a canonical path keeps no trailing slash). */
export const INTEGRATION_LIST = `${FUSELAGE}/integrations`;
/** An integration instance's management routes; its `test` verb may invoke an authored guest body. */
export const INTEGRATIONS = `${INTEGRATION_LIST}/`;
/** A workspace path under its public URL, which may carry a path (`https://host/acme`: one host serving many workspaces). */
export const under = (publicUrl: string, path: string): string =>
	`${publicUrl.replace(/\/+$/, '')}${path}`;
/** The path a workspace is served under (`/acme`), `''` at the root; cookies and the service worker are scoped to it. */
export const base_path = (publicUrl: string): string =>
	new URL(publicUrl).pathname.replace(/\/+$/, '');
/**
 * The one spelling of a workspace path (every host's workspace URL scheme): repeated slashes collapse and a trailing slash
 * goes, the root `/` aside. A host answers any other spelling with one 308 to this one, query kept.
 *
 * Every host serves the same workspace-relative paths: an untethered host at its root, a tethered one under its
 * `public_url` base. `/` (shell home), `/sign-in[?next=<path>]`, the canonical system routes (`/workspace/*`,
 * `/personal/*`, `/app/<app>/<page>`, `/kiosk/<kiosk>/<page>`, `/invite/<id>`),
 * `/__fuselage/*` (the wire, {@link PATHS}), `/hooks/integration/<instance>` and `/hooks/oauth/callback`, then the PWA
 * manifest and client files.
 */
export const canonical_path = (path: string): string =>
	path.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
/** The wire table's data endpoints; hooks, the manifest and host ops are routed by their own owners. */
export const PATHS = {
	q: `${FUSELAGE}/q`,
	act: `${FUSELAGE}/act`,
	sync_control: `${FUSELAGE}/sync`,
	live: `${FUSELAGE}/live`,
	files: `${FUSELAGE}/files/`,
	session: {
		code: `${FUSELAGE}/session/code`,
		verify: `${FUSELAGE}/session/verify`,
		signout: `${FUSELAGE}/session/signout`,
		invitation: `${FUSELAGE}/session/invitation`,
		email_change: `${FUSELAGE}/session/email-change`,
		/** `GET`: how this workspace signs people in — by email, by mobile number — and whether newcomers may sign up. */
		methods: `${FUSELAGE}/session/methods`
	},
	push: `${FUSELAGE}/push`,
	/**
	 * `GET`: the signed-in member's notices created after the stream opened, each `{ id, title, body, path }` as an
	 * event whose `id` is its `at`; `Last-Event-ID` (or `?since=`) also replays the unread ones after that instant.
	 */
	notices: `${FUSELAGE}/notices`,
	openapi: `${FUSELAGE}/openapi.json`,
	/** The in-app agent panel: `GET ?conversation=` the transcript, `GET /models` the models the member may pick. Everything live rides `/live`. */
	agent: `${FUSELAGE}/agent`,
	/**
	 * `GET ?id=` the approval view of one request, for a participant or an authorized reader of its referenced record
	 * (the views the caller may see are the `approvals` read).
	 */
	approval: `${FUSELAGE}/approval`,
	/** `GET ?model=&id=` (repeated): whether deleting those records would commit (`allow`), be held for approval (`approve`) or be refused (`deny`). */
	delete_verdict: `${FUSELAGE}/delete-verdict`,
	/** `POST`: streams `filter.describe` progress steps and final filter/sort over SSE. */
	filter_describe: `${FUSELAGE}/filter/describe`
} as const;
const hasControlChar = (value: string): boolean => {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
};
/** A safe workspace-relative path (`/` without protocol-relative `//` or `/\` or ASCII control characters). */
export const is_safe_notice_path = (path: string): boolean =>
	/^\/(?![/\\])/.test(path) && !hasControlChar(path);
/** A safe external URL (`http://` or `https://` without ASCII control characters). */
export const is_safe_notice_url = (url: string): boolean => {
	if (hasControlChar(url)) return false;
	try {
		const parsed = new URL(url);
		return parsed.protocol === 'http:' || parsed.protocol === 'https:';
	} catch {
		return false;
	}
};
/** The workspace path a notice opens: its linked record over approvals, its workspace path, or approvals. */
export const notice_path = (link: NoticeLink | null): string => {
	if (link === null) return '/personal/approvals';
	if ('model' in link)
		return `/personal/approvals?record=${encodeURIComponent(link.model)}/${encodeURIComponent(link.id)}`;
	if ('path' in link) return is_safe_notice_path(link.path) ? link.path : '/personal/approvals';
	return '/personal/approvals';
};
/** The full clickable URL for a notice (external URL when given, else under the workspace's `publicUrl`). */
export const notice_url = (publicUrl: string, link: NoticeLink | null): string =>
	link !== null && 'url' in link && is_safe_notice_url(link.url)
		? link.url
		: under(publicUrl, notice_path(link));
/** The resolved navigation target for UI and CTA rendering, or `null` when the notice carries no valid link. */
export const notice_target = (
	link: NoticeLink | null
):
	| { readonly kind: 'path'; readonly href: string; readonly label?: string }
	| { readonly kind: 'url'; readonly href: string; readonly label?: string }
	| null => {
	if (link === null) return null;
	const label = link.label;
	if ('url' in link)
		return is_safe_notice_url(link.url)
			? { kind: 'url', href: link.url, ...(label === undefined ? {} : { label }) }
			: null;
	if ('path' in link)
		return is_safe_notice_path(link.path)
			? { kind: 'path', href: link.path, ...(label === undefined ? {} : { label }) }
			: null;
	return { kind: 'path', href: notice_path(link), ...(label === undefined ? {} : { label }) };
};
/** The most one agent-panel attachment holds; a larger file is refused whole, before and at upload. */
export const ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** The service worker web push needs, served by the shell host with `Service-Worker-Allowed: /`. */
export const SW = `${FUSELAGE}/sw.js`;
export const HEADERS = {
	key: 'Idempotency-Key',
	retry: 'Idempotency-Retry',
	contract: 'Fuselage-Contract',
	challenge: 'Fuselage-Challenge',
	/** Set by the host alone: an upload it already stored, whose bytes never reach the engine (its `Stored` JSON). */
	stored: 'Fuselage-Stored',
	/** A kiosk page's requests name their kiosk; the host runs them as its assigned policies (never the caller's). */
	kiosk: 'Fuselage-Kiosk'
} as const;

export type {
	AgentConversation,
	AgentRow,
	Frame,
	LiveBody,
	LiveErrorCode,
	PatchOp,
	PushBody,
	WireRead
} from './schema.ts';

/** An outcome's status (200, 202, 409, 504, a refusal 400/403/404/429 or 422); 202 is two kinds, told apart by `kind`. */
const OUTCOME_STATUS: { readonly [K in Exclude<ActOutcome['kind'], 'refused'>]: number } = {
	committed: 200,
	pending_approval: 202,
	running: 202,
	conflict: 409,
	unknown: 504
};
const REFUSED_STATUS: {
	readonly [C in Extract<ActOutcome, { kind: 'refused' }>['code']]?: number;
} = {
	invalid_input: 400,
	forbidden: 403,
	locked: 403,
	not_found: 404,
	rate_limited: 429
};
/** Every `rate_limited` refusal's one message; the shell translates it (shell/i18n.ts). */
export const RATE_LIMITED = 'Too many requests. Wait a moment and try again.';
export const status_of = (o: ActOutcome): number =>
	o.kind === 'refused' ? (REFUSED_STATUS[o.code] ?? 422) : OUTCOME_STATUS[o.kind];
/** The client's reading of a transport failure's status (`status_of` reversed): the refusal it stands for, else `null` (the outcome is unknown). */
const STATUS_REFUSAL: {
	readonly [status: number]: 'invalid_input' | 'forbidden' | 'not_found' | 'rate_limited';
} = {
	400: 'invalid_input',
	401: 'forbidden',
	403: 'forbidden',
	404: 'not_found',
	429: 'rate_limited'
};
export const refusal_of_status = (
	status: number
): 'invalid_input' | 'forbidden' | 'not_found' | 'rate_limited' | null =>
	STATUS_REFUSAL[status] ?? null;
/** A transport failure as it is answered: a `FuselageError` by its code at `CODE`'s status, anything else a 500 that names nothing. */
export const wire_error = (e: unknown): { status: number; body: WireError } =>
	e instanceof FuselageError
		? { status: CODE[e.code].status, body: { error: { code: e.code, message: e.message } } }
		: { status: 500, body: { error: { code: 'internal', message: 'The request failed.' } } };
/** Public and API-key actors receive codes only (and the structured `field`, `row` and `data`). */
export function redact(o: ActOutcome, actor: EngineActor): ActOutcome {
	return o.kind === 'refused' && (actor.kind === 'envoy' || actor.kind === 'api_key')
		? {
				kind: 'refused',
				code: o.code,
				message: o.code,
				...(o.field === undefined ? {} : { field: o.field }),
				...(o.row === undefined ? {} : { row: o.row }),
				...(o.data === undefined ? {} : { data: o.data })
			}
		: o;
}
