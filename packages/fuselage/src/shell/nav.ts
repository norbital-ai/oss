// The shell's navigation: which apps an actor sees, the nav tree of apps and groups, the URL of a
// page or record, and the canonical route a URL names. Pure: the host and the browser share it.
import { appPageAdmits } from '../engine/access/authority.kernel.ts';
import type { Authority, EngineActor } from '../engine/contracts.ts';
import type { EngineManifest } from '../engine/manifest.ts';
import { FUSELAGE } from '../protocol/wire.ts';
import type { AutomationExposure, ModelExposure } from '@norbital-ai/ui';
import { Schema } from 'effect';
import { FieldsSchema } from '../protocol/public-page.ts';
import { automation_fields } from '../decl/runtime/automation-input.ts';
import type { ManifestItem } from './finder/manifest.ts';
import type { ReadCatalog } from '../protocol/read-answer.ts';
import type { OperationOutputs } from '../protocol/output-contract.ts';
import type { WorkspaceThemeDataType } from '../decl/theme.ts';
import type { NoticeChoice } from '../decl/workspace-client.ts';
import type { HostSurface, ShellNotice } from '@norbital-ai/host-api';

type AppSpec = EngineManifest['apps'][string];
/** Browser route metadata; agent availability comes from the authorized boot surfaces. */
export type ShellManifest = Pick<EngineManifest, 'workspace' | 'apps'> &
	Partial<Pick<EngineManifest, 'groups'>>;

export type NavPage = {
	name: string;
	title: string;
	icon?: string;
	section?: string;
	landmarks?: AppSpec['pages'][string]['landmarks'];
	portal?: true;
	href: string;
};
export type NavNode =
	| {
			kind: 'app';
			name: string;
			title: string;
			description: string;
			icon: string;
			banner?: string;
			href: string;
			pages: NavPage[];
	  }
	| {
			kind: 'group';
			name: string;
			title: string;
			description?: string;
			icon: string;
			href: string;
			children: NavNode[];
	  };

/** The apps a nav tree opens, groups flattened: the shell renders no other app's page. */
export const nav_apps = (nodes: readonly NavNode[]): string[] =>
	nodes.flatMap((node) => (node.kind === 'app' ? [node.name] : nav_apps(node.children)));

type NavigationVisibility = NonNullable<EngineManifest['workspace']['navigation_visibility']>;
/** Required switches accumulate from the containing app to its page. */
export const route_keys = (rule: NavigationVisibility, app: string, page: string) => [
	...(rule.apps?.[app] ?? []),
	...(rule.pages?.[`${app}/${page}`] ?? [])
];

export function visible_navigation(
	nodes: readonly NavNode[],
	rule: NavigationVisibility,
	visible: ReadonlySet<string>
): NavNode[] {
	return nodes.flatMap((node): NavNode[] => {
		if (node.kind === 'group') {
			const children = visible_navigation(node.children, rule, visible);
			const first = children[0];
			return first
				? [
						{
							...node,
							children,
							href: children.some((c) => c.href === node.href) ? node.href : first.href
						}
					]
				: [];
		}
		const pages = node.pages.filter((p) =>
			route_keys(rule, node.name, p.name).every((key) => visible.has(key))
		);
		const first = pages[0];
		return first ? [{ ...node, pages, href: first.href }] : [];
	});
}
export const has_nav_page = (nodes: readonly NavNode[], app: string, page: string): boolean =>
	nodes.some((node) =>
		node.kind === 'group'
			? has_nav_page(node.children, app, page)
			: node.name === app && node.pages.some((p) => p.name === page)
	);

/** Exact workspace pages the in-app assistant may request; never URLs, API routes or sign-in actions. */
export function navigation_paths(
	nodes: readonly NavNode[],
	admin: boolean,
	personalConnections = false
): string[] {
	const pages = (items: readonly NavNode[]): string[] =>
		items.flatMap((node) =>
			node.kind === 'group' ? pages(node.children) : node.pages.map((page) => page.href)
		);
	return [
		'/',
		'/install',
		'/personal/approvals',
		'/personal/approvals/ongoing',
		'/personal/approvals/completed',
		'/personal/settings',
		'/personal/settings/preferences',
		'/personal/settings/notifications',
		'/personal/settings/memory',
		'/personal/settings/browser',
		'/workspace/bulletin',
		'/personal/connection',
		'/personal/connection/skills',
		...(personalConnections ? ['/personal/connection/channels', '/personal/connection/mcp'] : []),
		...pages(nodes),
		...(admin
			? [
					'/workspace/organization',
					'/workspace/organization/general',
					'/workspace/organization/appearance',
					'/workspace/organization/billing',
					'/workspace/organization/assistant',
					'/workspace/organization/notifications',
					'/workspace/organization/access',
					'/workspace/organization/retention',
					'/workspace/organization/teams',
					'/workspace/organization/policies',
					'/workspace/connection',
					'/workspace/connection/integrations',
					'/workspace/connection/channels',
					'/workspace/connection/mcp',
					'/workspace/connection/skills',
					'/workspace/connection/envoys',
					'/workspace/connection/api-keys',
					'/workspace/secrets',
					'/workspace/command-center',
					...COMMAND_CENTER_TABS.map((tab) => `/workspace/command-center/${tab}`)
				]
			: [])
	];
}

const APP_PREFIX = '/app/';
const KIOSK_PREFIX = '/kiosk/';
/** The session cookie, the admin's preview-as target and the visitor's idempotency id. */
export const COOKIES = {
	session: '__Host-fuselage-session',
	preview: '__Host-fuselage-preview',
	visitor: '__Host-fuselage-visitor'
} as const;
/** Plain HTTP must not depend on browser exceptions for Secure cookies. */
export const cookie_names = (secure: boolean, path = '') =>
	!secure
		? { session: 'fuselage-session', preview: 'fuselage-preview', visitor: 'fuselage-visitor' }
		: path === '' || path === '/'
			? COOKIES
			: {
					session: '__Secure-fuselage-session',
					preview: '__Secure-fuselage-preview',
					visitor: '__Secure-fuselage-visitor'
				};
export const cookie_site = (secure: boolean): string =>
	secure ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax';
const readHeader = (
	headers: Headers | Readonly<Record<string, string | undefined>>,
	name: string
): string | null => (headers instanceof Headers ? headers.get(name) : (headers[name] ?? null));
export function cross_site(
	request: {
		readonly method: string;
		readonly headers: Headers | Readonly<Record<string, string | undefined>>;
	},
	publicUrl: string
): boolean {
	if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS')
		return false;
	const site = readHeader(request.headers, 'sec-fetch-site');
	if (site === 'cross-site' || site === 'same-site') return true;
	const origin = readHeader(request.headers, 'origin');
	if (origin !== null) return origin !== new URL(publicUrl).origin;
	if (site === 'same-origin') return false;
	const cookie = readHeader(request.headers, 'cookie');
	if (cookie === null || cookie.trim() === '') return false;
	const auth = readHeader(request.headers, 'authorization');
	return auth === null || !/^Bearer\s+\S+/i.test(auth.trim());
}
/** The public app a visitor page's requests run under; it only ever narrows the caller to that app's visitor. */
export const VISITOR_APP = 'Fuselage-App';
export const SHELL = `${FUSELAGE}/shell`;
/** The browser's base path: the host names it in `<meta name="fuselage-base">` when the workspace is served under a path (`/acme`). */
export const base = (): string =>
	typeof document === 'undefined'
		? ''
		: (document.querySelector('meta[name="fuselage-base"]')?.getAttribute('content') ?? '');
/** The browser URL of a workspace path (`/personal/approvals` → `/acme/personal/approvals`); anything else as it is. */
export const based = (path: string): string =>
	path.startsWith('/') && !path.startsWith('//') ? `${base()}${path}` : path;
/** A browser URL as the workspace names it (`/acme/personal/approvals` → `/personal/approvals`), or `null` for one outside the workspace. */
export function logical(u: string | URL): URL | null {
	const x = new URL(u, location.href);
	if (x.origin !== location.origin) return null;
	const at = base();
	if (at === '') return x;
	if (x.pathname !== at && !x.pathname.startsWith(`${at}/`)) return null;
	x.pathname = x.pathname.slice(at.length) || '/';
	return x;
}

export type ShellBoot = {
	workspace: {
		name: string;
		locale: string;
		languages?: readonly string[];
		tz: string;
		logo?: string;
		theme?: WorkspaceThemeDataType;
		environment?: string;
		handle?: string;
		apex?: string;
		sso?: string;
		live?: string;
		recovery?: string;
		billing?: string;
		organization?: true;
		organization_rename_url?: string;
		skills?: true;
		feedback?: true;
		usage?: true;
	};
	actor: EngineActor | null;
	/** The policies the actor holds. */
	policies: readonly string[];
	name: string | null;
	admin: boolean;
	/** The member, team, or policy being previewed and the administrator previewing. */
	preview:
		| { user: string; by: string; impersonate?: true }
		| { team: string; name: string; by: string }
		| { policy: string; by: string }
		| null;
	/** The host's banner for this member (`ShellPorts.notice`: a billing notice). */
	notice?: ShellNotice;
	/** The release's client hash: the document's first boot names the graph it runs (`adopt_release`). */
	client?: string;
	/** Where this host serves Studio's bundle (`StudioPort.bundle`), under the workspace; absent: it serves none. */
	studio_bundle?: string;
	/** Host-declared sidebar surfaces served by `studio_bundle` (`StudioPort.surfaces`). */
	host_surfaces?: readonly HostSurface[];
	nav: NavNode[];
	surfaces: Surfaces;
	kiosks: {
		readonly name: string;
		readonly title: string;
		readonly icon?: string;
		readonly href: string;
	}[];
	startable: readonly {
		readonly name: string;
		readonly description: string;
		readonly needs_input?: boolean;
	}[];
	envoys: { readonly [envoy: string]: string };
	/** Personal integration definitions this member may connect in `/personal/connection`. */
	personal_connections?: readonly string[];
	/** The host's page where this member signs in to sites by hand for Norbius (`ShellPorts.browser_sign_ins`). */
	browser_sign_ins?: string;
	push: string | null;
	/** A staff member's notification channels: every notice is in their inbox, and on each channel that is on. */
	notifications?: NoticeChoice;
	visitor: { app: string; site_key?: string } | null;
	catalog: { readonly [model: string]: ModelExposure };
	read_catalog: ReadCatalog;
	automations: Readonly<Record<string, AutomationExposure>>;
	operation_outputs: OperationOutputs;
	search: readonly ManifestItem[];
	ai_unconfigured?: true;
	contract: string;
};

export function environment_label(environment: string | undefined): string | null {
	const e = environment?.trim() ?? '';
	return e === '' || e === 'production' ? null : e === 'development' ? 'local' : e;
}

const appOf = (m: ShellManifest, name: string) => m.apps[name];
export const kiosk_of = (m: ShellManifest, name: string) => {
	const app = appOf(m, name);
	return app?.shell === 'kiosk' ? app : undefined;
};
export const kiosk_policies = (app: NonNullable<ReturnType<typeof kiosk_of>>) =>
	typeof app.audience === 'object' ? app.audience.public : app.policies;
export const can_open_kiosk = (
	app: NonNullable<ReturnType<typeof kiosk_of>>,
	authority: Authority,
	name: string
) => {
	if (audience_of(app) === 'public') return true;
	if (authority.actor.kind !== 'member') return false;
	if (authority.admin) return true;
	const direct = new Set(authority.policies);
	if (app.launchers !== undefined && app.launchers.some((p) => direct.has(p))) return true;
	return holdsApp(authority, name);
};
const holdsApp = (authority: Authority, name: string) =>
	authority.capabilities.apps.some(
		(app) => app === '*' || app === name || name.startsWith(`${app}/`)
	);

export function audience_of(spec: AppSpec | undefined): 'members' | 'external' | 'all' | 'public' {
	const a = spec?.audience ?? 'members';
	return typeof a === 'object' ? 'public' : a;
}
export const challenge_of = (m: ShellManifest, app: string): true | undefined => {
	const a = appOf(m, app)?.audience;
	return typeof a === 'object' ? a.challenge : undefined;
};

export function can_open(m: ShellManifest, auth: Authority, app: string): boolean {
	const spec = appOf(m, app);
	if (spec === undefined || spec.shell === 'kiosk') return false;
	const audience = audience_of(spec),
		actor = auth.actor;
	if (actor.kind === 'visitor') return actor.app === app;
	if (actor.kind !== 'member') return false;
	if (auth.admin) return true;
	if (audience === 'public') return holds_public(auth, app);
	if (audience !== 'all' && audience !== (actor.external ? 'external' : 'members')) return false;
	return holdsApp(auth, app);
}

export function frame_policy(m: ShellManifest, path: string): string {
	const r = route(m, new URL(path, 'http://x'));
	const embed =
		r.kind === 'kiosk'
			? kiosk_of(m, r.kiosk)?.embed
			: r.kind === 'page'
				? appOf(m, r.app)?.embed
				: undefined;
	return `${["frame-ancestors 'self'", ...(embed ?? [])].join(' ')}; img-src 'self' data: blob:`;
}

export const holds_public = (auth: Authority, app: string): boolean =>
	auth.actor.kind === 'member' && !auth.admin && auth.capabilities.apps.includes(app);

export function href(
	app: string,
	page?: string,
	record?: { model: string; id: string; approval?: string }
): string {
	const path = `${APP_PREFIX}${app}${page === undefined || page === leafOf(app) ? '' : `/${page}`}`;
	if (record === undefined) return path;
	const suffix =
		record.approval === undefined ? '' : `@approval:${encodeURIComponent(record.approval)}`;
	return `${path}?record=${encodeURIComponent(record.model)}/${encodeURIComponent(record.id)}${suffix}`;
}
const leafOf = (app: string) => app.split('/').at(-1);
export function kiosk_href(kiosk: string, page?: string): string {
	return `${KIOSK_PREFIX}${kiosk}${page === undefined ? '' : `/${page}`}`;
}

export function kiosk_nav(
	m: EngineManifest,
	authority: Authority | null
): { name: string; title: string; icon?: string; href: string }[] {
	return Object.entries(m.apps)
		.sort(([left], [right]) => left.localeCompare(right))
		.flatMap(([name, spec]) => {
			if (
				spec.shell !== 'kiosk' ||
				(audience_of(spec) !== 'public' &&
					(authority === null || !can_open_kiosk(spec, authority, name)))
			)
				return [];
			const page = Object.keys(spec.pages)[0];
			return page === undefined
				? []
				: [
						{
							name,
							title: spec.title,
							...(spec.icon === undefined ? {} : { icon: spec.icon }),
							href: kiosk_href(name, page)
						}
					];
		});
}

export function automation_inputs(
	m: EngineManifest,
	authority: Authority
): Readonly<Record<string, AutomationExposure>> {
	if (authority.actor.kind === 'visitor') return {};
	return Object.fromEntries(
		(authority.admin ? Object.keys(m.automations) : authority.automations).flatMap<
			readonly [string, AutomationExposure]
		>((name) => {
			const spec = m.automations[name];
			return spec === undefined
				? []
				: [
						[
							name,
							{
								input: Schema.decodeUnknownSync(FieldsSchema)(automation_fields(spec.input)),
								mode: spec.mode ?? 'job',
								description: spec.description
							}
						]
					];
		})
	);
}

export function startable_automations(
	m: EngineManifest,
	authority: Authority
): { name: string; description: string; needs_input: boolean }[] {
	if (authority.actor.kind === 'visitor') return [];
	return (authority.admin ? Object.keys(m.automations) : authority.automations)
		.toSorted()
		.flatMap((name) => {
			const spec = m.automations[name];
			return spec === undefined
				? []
				: [
						{
							name,
							description: spec.description,
							needs_input: Object.values(spec.input ?? {}).some((field) => field.optional !== true)
						}
					];
		});
}

export function nav(m: ShellManifest, auth: Authority): NavNode[] {
	const groups = m.groups ?? {};
	const node = (name: string): NavNode | null => {
		const g = groups[name];
		if (g !== undefined) {
			const children = childrenOf(name)
				.map(node)
				.filter((n) => n !== null);
			const first = children.find((c) => c.name === `${name}/${g.default_child}`) ?? children[0];
			if (first === undefined) return null;
			return {
				kind: 'group',
				name,
				title: g.title,
				...(g.description === undefined ? {} : { description: g.description }),
				icon: g.icon,
				href: first.href,
				children
			};
		}
		const a = appOf(m, name);
		if (a === undefined || !can_open(m, auth, name)) return null;
		const directSet = new Set(auth.policies);
		const pages = Object.entries<AppSpec['pages'][string]>(a.pages)
			.filter(([p, s]) => s.policies === undefined || appPageAdmits(a, p, directSet, auth.admin))
			.map(([p, s]): NavPage => ({
				name: p,
				...s,
				href: href(name, p)
			}));
		if (pages.length === 0) return null;
		return {
			kind: 'app',
			name,
			title: a.title,
			description: a.description,
			icon: a.icon,
			...(a.banner === undefined ? {} : { banner: a.banner }),
			href: pages[0]?.href ?? href(name),
			pages
		};
	};
	const all = [...Object.keys(m.apps), ...Object.keys(groups)];
	const childrenOf = (parent: string | null) => {
		const depth = parent === null ? 1 : parent.split('/').length + 1;
		const names = all.filter(
			(n) => n.split('/').length === depth && (parent === null || n.startsWith(`${parent}/`))
		);
		const order =
			parent === null ? (m.workspace.apps ?? []) : [`${parent}/${groups[parent]?.default_child}`];
		const rank = (n: string) => {
			const i = order.indexOf(n);
			return i < 0 ? order.length : i;
		};
		return names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
	};
	return childrenOf(null)
		.map(node)
		.filter((n) => n !== null);
}

export type Surfaces = {
	inbox: boolean;
	runs: boolean;
	settings: boolean;
	agent: boolean;
	studio: boolean;
};
export function surfaces(
	m: Pick<EngineManifest, 'agent'>,
	actor: EngineActor,
	admin: boolean,
	studio = false,
	preview = false
): Surfaces {
	if (actor.kind !== 'member')
		return { inbox: false, runs: false, settings: false, agent: false, studio: false };
	const staff = !actor.external;
	return {
		inbox: staff && !preview,
		runs: staff && !preview,
		settings: staff && admin && !preview,
		agent: !preview && (staff ? m.agent.internal : m.agent.external) !== undefined,
		studio: staff && studio && !preview
	};
}

// ── Canonical system route grammar (`/<workspace|personal>/<module>/<subview>[/<id>[/<panel>[/<leaf>]]]`) ──

export const SKILL_TIERS = ['system', 'external', 'custom'] as const;
export type SkillTier = (typeof SKILL_TIERS)[number];
export type SkillPanel = 'overview' | 'files';

export type IntegrationPanel =
	| { readonly kind: 'activity' | 'settings' | 'account' }
	| { readonly kind: 'view'; readonly name: string };
export type ChannelPanel = IntegrationPanel | { readonly kind: 'messages' };
export type McpPanel =
	| { readonly kind: 'tools'; readonly tool?: string }
	| { readonly kind: 'activity' | 'settings' | 'account' };
export type EnvoyPanel =
	| { readonly kind: 'sessions'; readonly session?: string }
	| { readonly kind: 'overview' | 'channels' | 'activity' };
export type SkillRoute = {
	readonly tier: SkillTier;
	readonly item?: { readonly name: string; readonly panel?: SkillPanel };
};

export type WorkspaceConnectionRoute =
	| { readonly kind: 'root' }
	| {
			readonly kind: 'integrations';
			readonly item?: { readonly id: string; readonly panel?: IntegrationPanel };
	  }
	| {
			readonly kind: 'channels';
			readonly item?: { readonly id: string; readonly panel?: ChannelPanel };
	  }
	| { readonly kind: 'mcp'; readonly item?: { readonly id: string; readonly panel?: McpPanel } }
	| { readonly kind: 'skills'; readonly at?: SkillRoute }
	| {
			readonly kind: 'envoys';
			readonly item?: { readonly id: string; readonly panel?: EnvoyPanel };
	  }
	| { readonly kind: 'api_keys'; readonly id?: string };

export type PersonalConnectionRoute =
	| { readonly kind: 'root' }
	| {
			readonly kind: 'channels';
			readonly item?: { readonly id: string; readonly panel?: ChannelPanel };
	  }
	| { readonly kind: 'mcp'; readonly item?: { readonly id: string; readonly panel?: McpPanel } }
	| { readonly kind: 'skills'; readonly at?: SkillRoute };

export const COMMAND_CENTER_TABS = [
	'metrics',
	'activity',
	'logs',
	'audit',
	'queue',
	'people',
	'memory'
] as const;
export type CommandCenterTab = (typeof COMMAND_CENTER_TABS)[number];

export type CommandCenterRoute =
	| { readonly kind: 'root' }
	| { readonly kind: 'metrics' | 'activity' | 'logs' }
	| { readonly kind: 'audit'; readonly id?: string }
	| {
			readonly kind: 'queue';
			readonly tab?:
				| { readonly kind: 'runs'; readonly run?: string }
				| { readonly kind: 'automations'; readonly name?: string };
	  }
	| {
			readonly kind: 'people';
			readonly tab?: { readonly kind: 'members' | 'invitations'; readonly id?: string };
	  }
	| { readonly kind: 'memory'; readonly owner?: 'workspace' | string };

export type OrganizationSubRoute =
	| {
			readonly kind:
				| 'general'
				| 'appearance'
				| 'billing'
				| 'assistant'
				| 'notifications'
				| 'access'
				| 'retention';
	  }
	| { readonly kind: 'teams'; readonly id?: string }
	| { readonly kind: 'policies'; readonly name?: string };

export type WorkspaceRoute =
	| { readonly kind: 'connection'; readonly sub: WorkspaceConnectionRoute }
	| { readonly kind: 'organization'; readonly sub?: OrganizationSubRoute }
	| { readonly kind: 'secrets'; readonly name?: string }
	| { readonly kind: 'command_center'; readonly sub: CommandCenterRoute }
	| { readonly kind: 'foundry'; readonly path: string }
	| { readonly kind: 'bulletin'; readonly path: string }
	| { readonly kind: 'host_surface'; readonly surface: string; readonly path: string };

export type PersonalSettingsSubRoute =
	| { readonly kind: 'preferences' | 'notifications' | 'browser' }
	| { readonly kind: 'memory'; readonly id?: string };

export type PersonalApprovalsSubRoute =
	{ readonly kind: 'ongoing' | 'completed' } | { readonly kind: 'request'; readonly id: string };

export type PersonalRoute =
	| { readonly kind: 'connection'; readonly sub: PersonalConnectionRoute }
	| { readonly kind: 'settings'; readonly sub?: PersonalSettingsSubRoute }
	| { readonly kind: 'approvals'; readonly sub?: PersonalApprovalsSubRoute };

export type Route =
	| { readonly kind: 'home' }
	| {
			readonly kind: 'page';
			readonly app: string;
			readonly page: string;
			readonly record?: {
				readonly model: string;
				readonly id: string;
				readonly approval?: string;
			};
	  }
	| { readonly kind: 'kiosk'; readonly kiosk: string; readonly page: string }
	| { readonly kind: 'workspace'; readonly route: WorkspaceRoute }
	| { readonly kind: 'personal'; readonly route: PersonalRoute }
	| { readonly kind: 'sign_in'; readonly next?: string }
	| { readonly kind: 'invite'; readonly id: string }
	| { readonly kind: 'verify_email'; readonly token: string }
	| { readonly kind: 'install' }
	| { readonly kind: 'not_found' };

/** The compiled page module a page or kiosk route names. */
export const page_chunk_key = (r: Route): string | null =>
	r.kind === 'page'
		? `${r.app}/${r.page}`
		: r.kind === 'kiosk'
			? `kiosk/${r.kiosk}/${r.page}`
			: null;

/**
 * Canonical root component key for the shell's persistent record sheet, derived purely from the
 * active route (never from a tunneled record's model/collection). Keeps width and full-screen
 * expansion state consistent while tunneling deeper through linked records and restores the exact
 * persisted width/full-screen state immediately when opening a `?record=…` URL directly.
 */
export const record_sheet_key = (r: Route): string => {
	switch (r.kind) {
		case 'page':
			return `page:${r.app}/${r.page}`;
		case 'kiosk':
			return `kiosk:${r.kiosk}/${r.page}`;
		case 'workspace':
			return `workspace:${r.route.kind}`;
		case 'personal':
			return `personal:${r.route.kind}`;
		default:
			return `route:${r.kind}`;
	}
};

/**
 * A preview environment opens only application modules (and personal preferences); workspace administration
 * URLs return to the apps launcher.
 */
export function preview_route(r: Route, preview: boolean): Route {
	if (!preview) return r;
	if (r.kind === 'workspace') return { kind: 'home' };
	if (
		r.kind === 'personal' &&
		!(r.route.kind === 'settings' && r.route.sub?.kind === 'preferences')
	) {
		return { kind: 'home' };
	}
	return r;
}

/**
 * The command center tabs a viewer gets, in order. Empty: no command center.
 */
export function command_center_tabs(
	s: Surfaces,
	admin: boolean,
	preview: boolean
): readonly CommandCenterTab[] {
	if (preview || !s.runs) return [];
	const lead = admin && s.settings;
	return COMMAND_CENTER_TABS.filter((tab) =>
		tab === 'queue'
			? true
			: tab === 'metrics' || tab === 'activity'
				? lead && s.studio
				: tab === 'people'
					? lead && !preview
					: tab === 'memory'
						? lead && s.agent
						: lead
	);
}

const named = <T extends string>(tabs: readonly T[], value: string | undefined): T | undefined =>
	tabs.find((t) => t === value);

function parseIntegrationPanel(rest: readonly string[]): IntegrationPanel | null {
	if (rest.length === 1) {
		const panel = named(['activity', 'settings', 'account'] as const, rest[0]);
		return panel === undefined ? null : { kind: panel };
	}
	if (rest.length === 2 && rest[0] === 'view' && rest[1]) {
		return { kind: 'view', name: rest[1] };
	}
	return null;
}

function parseChannelPanel(rest: readonly string[]): ChannelPanel | null {
	if (rest.length === 1 && rest[0] === 'messages') return { kind: 'messages' };
	return parseIntegrationPanel(rest);
}

function parseMcpPanel(rest: readonly string[]): McpPanel | null {
	if (rest.length === 1) {
		const panel = named(['tools', 'activity', 'settings', 'account'] as const, rest[0]);
		return panel === undefined ? null : { kind: panel };
	}
	if (rest.length === 2 && rest[0] === 'tools' && rest[1]) {
		return { kind: 'tools', tool: rest[1] };
	}
	return null;
}

function parseEnvoyPanel(rest: readonly string[]): EnvoyPanel | null {
	if (rest.length === 1) {
		const panel = named(['overview', 'channels', 'sessions', 'activity'] as const, rest[0]);
		return panel === undefined ? null : { kind: panel };
	}
	if (rest.length === 2 && rest[0] === 'sessions' && rest[1]) {
		return { kind: 'sessions', session: rest[1] };
	}
	return null;
}

function parseSkillRoute(rest: readonly string[]): SkillRoute | undefined | null {
	if (rest.length === 0) return undefined;
	const tier = named(SKILL_TIERS, rest[0]);
	if (tier === undefined) return null;
	if (rest.length === 1) return { tier };
	const name = rest[1];
	if (!name) return null;
	if (rest.length === 2) return { tier, item: { name } };
	if (rest.length === 3) {
		const panel = named(['overview', 'files'] as const, rest[2]);
		return panel === undefined ? null : { tier, item: { name, panel } };
	}
	return null;
}

function parseWorkspaceConnection(rest: readonly string[]): WorkspaceConnectionRoute | null {
	if (rest.length === 0) return { kind: 'root' };
	const [sub, id, ...tail] = rest;
	switch (sub) {
		case 'integrations': {
			if (id === undefined) return { kind: 'integrations' };
			if (!id) return null;
			if (tail.length === 0) return { kind: 'integrations', item: { id } };
			const panel = parseIntegrationPanel(tail);
			return panel === null ? null : { kind: 'integrations', item: { id, panel } };
		}
		case 'channels': {
			if (id === undefined) return { kind: 'channels' };
			if (!id) return null;
			if (tail.length === 0) return { kind: 'channels', item: { id } };
			const panel = parseChannelPanel(tail);
			return panel === null ? null : { kind: 'channels', item: { id, panel } };
		}
		case 'mcp': {
			if (id === undefined) return { kind: 'mcp' };
			if (!id) return null;
			if (tail.length === 0) return { kind: 'mcp', item: { id } };
			const panel = parseMcpPanel(tail);
			return panel === null ? null : { kind: 'mcp', item: { id, panel } };
		}
		case 'skills': {
			const at = parseSkillRoute(rest.slice(1));
			return at === null ? null : { kind: 'skills', ...(at === undefined ? {} : { at }) };
		}
		case 'envoys': {
			if (id === undefined) return { kind: 'envoys' };
			if (!id) return null;
			if (tail.length === 0) return { kind: 'envoys', item: { id } };
			const panel = parseEnvoyPanel(tail);
			return panel === null ? null : { kind: 'envoys', item: { id, panel } };
		}
		case 'api-keys': {
			if (id === undefined) return { kind: 'api_keys' };
			return tail.length === 0 && id !== '' ? { kind: 'api_keys', id } : null;
		}
		default:
			return null;
	}
}

function parsePersonalConnection(rest: readonly string[]): PersonalConnectionRoute | null {
	if (rest.length === 0) return { kind: 'root' };
	const [sub, id, ...tail] = rest;
	switch (sub) {
		case 'channels': {
			if (id === undefined) return { kind: 'channels' };
			if (!id) return null;
			if (tail.length === 0) return { kind: 'channels', item: { id } };
			const panel = parseChannelPanel(tail);
			return panel === null ? null : { kind: 'channels', item: { id, panel } };
		}
		case 'mcp': {
			if (id === undefined) return { kind: 'mcp' };
			if (!id) return null;
			if (tail.length === 0) return { kind: 'mcp', item: { id } };
			const panel = parseMcpPanel(tail);
			return panel === null ? null : { kind: 'mcp', item: { id, panel } };
		}
		case 'skills': {
			const at = parseSkillRoute(rest.slice(1));
			return at === null ? null : { kind: 'skills', ...(at === undefined ? {} : { at }) };
		}
		default:
			return null;
	}
}

function parseCommandCenter(rest: readonly string[]): CommandCenterRoute | null {
	if (rest.length === 0) return { kind: 'root' };
	const [sub, a, b, ...extra] = rest;
	if (extra.length > 0) return null;
	switch (sub) {
		case 'metrics':
		case 'activity':
		case 'logs':
			return a === undefined ? { kind: sub } : null;
		case 'audit':
			if (b !== undefined) return null;
			return a === undefined ? { kind: 'audit' } : a !== '' ? { kind: 'audit', id: a } : null;
		case 'queue': {
			if (a === undefined) return { kind: 'queue' };
			if (a === 'runs')
				return b === undefined
					? { kind: 'queue', tab: { kind: 'runs' } }
					: b !== ''
						? { kind: 'queue', tab: { kind: 'runs', run: b } }
						: null;
			if (a === 'automations')
				return b === undefined
					? { kind: 'queue', tab: { kind: 'automations' } }
					: b !== ''
						? { kind: 'queue', tab: { kind: 'automations', name: b } }
						: null;
			return null;
		}
		case 'people': {
			if (a === undefined) return { kind: 'people' };
			if (a !== 'members' && a !== 'invitations') return null;
			return b === undefined
				? { kind: 'people', tab: { kind: a } }
				: b !== ''
					? { kind: 'people', tab: { kind: a, id: b } }
					: null;
		}
		case 'memory':
			if (b !== undefined) return null;
			return a === undefined ? { kind: 'memory' } : a !== '' ? { kind: 'memory', owner: a } : null;
		default:
			return null;
	}
}

function parseWorkspace(
	rest: readonly string[],
	hostSurfaces?: readonly HostSurface[]
): WorkspaceRoute | null {
	const [mod, ...tail] = rest;
	if (!mod) return null;
	switch (mod) {
		case 'connection': {
			const sub = parseWorkspaceConnection(tail);
			return sub === null ? null : { kind: 'connection', sub };
		}
		case 'organization': {
			if (tail.length === 0) return { kind: 'organization' };
			const [sub, id, ...extra] = tail;
			if (extra.length > 0) return null;
			const simple = named(
				[
					'general',
					'appearance',
					'billing',
					'assistant',
					'notifications',
					'access',
					'retention'
				] as const,
				sub
			);
			if (simple !== undefined)
				return id === undefined ? { kind: 'organization', sub: { kind: simple } } : null;
			if (sub === 'teams')
				return id === undefined
					? { kind: 'organization', sub: { kind: 'teams' } }
					: id !== ''
						? { kind: 'organization', sub: { kind: 'teams', id } }
						: null;
			if (sub === 'policies')
				return id === undefined
					? { kind: 'organization', sub: { kind: 'policies' } }
					: id !== ''
						? { kind: 'organization', sub: { kind: 'policies', name: id } }
						: null;
			return null;
		}
		case 'secrets':
			if (tail.length === 0) return { kind: 'secrets' };
			return tail.length === 1 && tail[0] ? { kind: 'secrets', name: tail[0] } : null;
		case 'command-center': {
			const sub = parseCommandCenter(tail);
			return sub === null ? null : { kind: 'command_center', sub };
		}
		case 'foundry':
			return { kind: 'foundry', path: tail.join('/') };
		case 'bulletin':
			return { kind: 'bulletin', path: tail.join('/') };
		default: {
			const full = `workspace/${rest.join('/')}`;
			const hs = hostSurfaces?.find((s) => full === s.segment || full.startsWith(`${s.segment}/`));
			if (hs === undefined) return null;
			const subPath = full.length > hs.segment.length ? full.slice(hs.segment.length + 1) : '';
			return { kind: 'host_surface', surface: hs.key, path: subPath };
		}
	}
}

function parsePersonal(rest: readonly string[]): PersonalRoute | null {
	const [mod, ...tail] = rest;
	if (!mod) return null;
	switch (mod) {
		case 'connection': {
			const sub = parsePersonalConnection(tail);
			return sub === null ? null : { kind: 'connection', sub };
		}
		case 'settings': {
			if (tail.length === 0) return { kind: 'settings' };
			const [sub, id, ...extra] = tail;
			if (extra.length > 0) return null;
			const simple = named(['preferences', 'notifications', 'browser'] as const, sub);
			if (simple !== undefined)
				return id === undefined ? { kind: 'settings', sub: { kind: simple } } : null;
			if (sub === 'memory')
				return id === undefined
					? { kind: 'settings', sub: { kind: 'memory' } }
					: id !== ''
						? { kind: 'settings', sub: { kind: 'memory', id } }
						: null;
			return null;
		}
		case 'approvals': {
			if (tail.length === 0) return { kind: 'approvals' };
			if (tail.length !== 1 || !tail[0]) return null;
			if (tail[0] === 'ongoing' || tail[0] === 'completed')
				return { kind: 'approvals', sub: { kind: tail[0] } };
			return { kind: 'approvals', sub: { kind: 'request', id: tail[0] } };
		}
		default:
			return null;
	}
}

/**
 * The route a URL names, at its one canonical spelling only: any legacy or unknown path is `not_found`.
 * An app name is a folder path, so the longest declared app prefix wins.
 */
export function route(m: ShellManifest, url: URL, hostSurfaces?: readonly HostSurface[]): Route {
	let seg: string[];
	try {
		seg = url.pathname.split('/').slice(1).map(decodeURIComponent);
	} catch {
		return { kind: 'not_found' };
	}
	if (seg[0] === 'kiosk') {
		for (let n = seg.length; n > 1; n--) {
			const kiosk = seg.slice(1, n).join('/');
			const spec = kiosk_of(m, kiosk);
			if (spec === undefined) continue;
			const page = seg[n] ?? Object.keys(spec.pages)[0];
			if (seg.length > n + 1 || page === undefined || !Object.hasOwn(spec.pages, page)) break;
			return { kind: 'kiosk', kiosk, page };
		}
		return { kind: 'not_found' };
	}
	switch (seg[0]) {
		case '':
			return seg.length === 1 ? { kind: 'home' } : { kind: 'not_found' };
		case 'workspace': {
			const parsed = parseWorkspace(seg.slice(1), hostSurfaces);
			return parsed === null ? { kind: 'not_found' } : { kind: 'workspace', route: parsed };
		}
		case 'personal': {
			const parsed = parsePersonal(seg.slice(1));
			return parsed === null ? { kind: 'not_found' } : { kind: 'personal', route: parsed };
		}
		case 'sign-in': {
			if (seg.length > 1) return { kind: 'not_found' };
			const next = url.searchParams.get('next'),
				target = next?.startsWith('/') ? new URL(next, url) : undefined;
			return {
				kind: 'sign_in',
				...(target?.origin === url.origin
					? { next: `${target.pathname}${target.search}${target.hash}` }
					: {})
			};
		}
		case 'invite':
			return seg.length === 2 && seg[1] ? { kind: 'invite', id: seg[1] } : { kind: 'not_found' };
		case 'verify-email':
			return seg.length === 2 && seg[1]
				? { kind: 'verify_email', token: seg[1] }
				: { kind: 'not_found' };
		case 'install':
			return seg.length === 1 ? { kind: 'install' } : { kind: 'not_found' };
		case 'app':
			break;
		default:
			return { kind: 'not_found' };
	}
	for (let n = seg.length; n > 1; n--) {
		const app = seg.slice(1, n).join('/'),
			a = appOf(m, app);
		if (a === undefined || a.shell === 'kiosk') continue;
		const rest = seg.slice(n),
			page = rest[0] ?? leafOf(app);
		if (
			rest.length > 1 ||
			page === undefined ||
			!Object.hasOwn(a.pages, page) ||
			href(app, page) !== `${APP_PREFIX}${seg.slice(1).join('/')}`
		)
			return { kind: 'not_found' };
		const record = recordOf(url);
		return { kind: 'page', app, page, ...(record === null ? {} : { record }) };
	}
	return { kind: 'not_found' };
}

function recordOf(url: URL): { model: string; id: string; approval?: string } | null {
	return records_of(url).at(-1) ?? null;
}
export function records_of(url: URL): { model: string; id: string; approval?: string }[] {
	return url.searchParams.getAll('record').flatMap((v) => {
		const [, model, rest] = /^([a-z][a-z0-9_]*)\/(.+)$/.exec(v) ?? [];
		if (model === undefined || rest === undefined) return [];
		const split = rest.lastIndexOf('@approval:');
		const id = split < 0 ? rest : rest.slice(0, split);
		const approval = split < 0 ? undefined : rest.slice(split + '@approval:'.length);
		if (id === '' || (split >= 0 && approval === '')) return [];
		return [approval === undefined ? { model, id } : { model, id, approval }];
	});
}
export function with_records(url: URL, depth: number): URL {
	const next = new URL(url),
		kept = records_of(url).slice(0, depth);
	next.searchParams.delete('record');
	for (const r of kept)
		next.searchParams.append(
			'record',
			r.approval === undefined ? `${r.model}/${r.id}` : `${r.model}/${r.id}@approval:${r.approval}`
		);
	return next;
}

export function is_open_route(m: ShellManifest, r: Route): boolean {
	return (
		r.kind === 'sign_in' ||
		r.kind === 'invite' ||
		r.kind === 'verify_email' ||
		r.kind === 'install' ||
		(r.kind === 'page' && audience_of(appOf(m, r.app)) === 'public') ||
		(r.kind === 'kiosk' && audience_of(kiosk_of(m, r.kiosk)) === 'public')
	);
}
