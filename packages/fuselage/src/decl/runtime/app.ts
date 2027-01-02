// The workspace and its navigation: `workspace()`, `app()` with its page files, `group()`.
// The path supplies an app or group's name and the compiler checks its child declarations.
import { Schema } from 'effect';
import type { Checked, Exact } from '../fields.ts';
import type { LocalizedMessage, MessageKey, MsgArgs, StaticMsg } from '../ctx.ts';
import type {
	AppName,
	ModelName,
	PersonalIntegrationName,
	PolicyName,
	WorkspaceIntegrationName
} from '../names.ts';
import type {
	ExternalPolicyName,
	KioskPolicyName,
	MemberPolicyName,
	VisitorPolicyName
} from '../policy-types.ts';
import type { CurrencyCode, IanaZone, NonEmpty, Rate } from '../values.ts';
import type { ChildName, GroupName, PageName } from './names.ts';
import type { ConvertTarget } from './facilities.ts';

/** One secret: the label and help Settings shows; its value is supplied at runtime and sealed in the tenant store. */
type SecretDecl = { label: string; description?: string };
type SecretDeclFor = { label: StaticMsg; description?: StaticMsg };
/**
 * Declares secret names and their Settings labels in `src/+secrets.ts`. This is metadata, never a place for values.
 * Administrators supply values at runtime; the host seals them in the tenant store. Refer to a declared name when
 * configuring an integration rather than copying its value into source or browser code. Once the
 * declaration is live, administrators configure values in native Settings → Secrets (write-only form); the value is
 * never read back or sent through chat.
 * @param spec UPPER_SNAKE names with labels and optional help text.
 * @returns The declaration unchanged; declaring a name neither supplies nor verifies its runtime value.
 * @example
 * export default secrets({ SERVICE_TOKEN: { label: 'Service token', description: 'Pair in Settings.' } });
 */
export function secrets<const E extends Record<string, SecretDecl>>(
	spec: E &
		Exact<
			E,
			{
				[N in keyof E]: N extends Uppercase<N & string>
					? SecretDeclFor
					: 'error: secret names are UPPER_SNAKE';
			}
		>
): E {
	return spec;
}
type Memberships<Model extends string> = {
	model: Model;
	bundles?: { assignments: Model; levels: Model };
};
/** Extra requirements for member navigation. A route is visible only when the caller can read
 * a row for every required key through the model's named query. Ordinary model policies govern data. */
type NavigationVisibility<Model extends string, App extends string> = {
	model: Model;
	query: string;
	field: string;
	apps?: Partial<Record<App, readonly string[]>>;
	pages?: Partial<Record<`${App}/${string}`, readonly string[]>>;
};
type WorkspaceBase = {
	/** The workspace's IANA zone: `today`, date defaults and document numbers are read in it. */
	tz: IanaZone;
	/** The default locale tag. */
	locale: string;
	/**
	 * Languages the workspace is authored and translated into (BCP-47 tags; default `['en']`). English (`'en'`) is always
	 * the workspace basis. With more than one, every text a declaration, notice or page shows names a message key.
	 */
	languages?: readonly string[];
	/** The default currency of money fields that name none. */
	currency?: CurrencyCode;
	/** App order in the launcher. */
	apps?: readonly string[];
	/** On the member home route, open the preferred granted app, or optionally the only granted app of a non-admin. */
	landing?: { app: string; single_app?: true };
	navigation_visibility?: NavigationVisibility<string, string>;
	/**
	 * Requires AI facilities and declares embedding models. Allowed chat models and monthly USD caps (workspace, default
	 * member, per policy) are runtime settings in `sys_config` under `agent`, applied at the next step; an empty allowed
	 * list permits the host catalogue, else its first model is the fallback. `limits.<policy>.agent` still limits rate.
	 */
	ai?: { embeddings?: readonly string[] };
	/**
	 * The document formats Markdown or HTML converts to (`ctx.convert.document`, notice attachments, a
	 * file sync's document export); the host must serve each. A declared target the host does not serve is a check
	 * warning and fails `Unavailable` when used.
	 */
	convert?: { to: readonly ConvertTarget[] };
	/** Origins pages may connect to beyond the workspace. */
	csp?: { connect?: readonly `https://${string}`[] };
	/** `triage: false` turns off System 1 triage of the in-app agent. */
	agent?: { triage?: false };
	/** Who may join without an invitation; absent, only invited members join. */
	signup?: Signup;
	/**
	 * Optional supplementary teams for staff, on a protected workspace model with a member ref to sys_user,
	 * a team ref to sys_team and a nullable date until (the last inclusive day in the workspace zone). Direct member
	 * writes are disallowed; an administrator or a guarded automation issues or revokes grants. Existing sessions see
	 * changes on the next request. Bundles optionally join assignments (member, role, until) to levels (role, team).
	 */
	memberships?: Memberships<string>;
	/** Built-in workspace integrations offered under Settings → Connections → Channels (custom `src/integration/*` are listed automatically, under Integrations); each entry must state its explicit `title` and `description`. */
	connections?: readonly {
		readonly type: string;
		readonly title: string;
		readonly description: string;
	}[];
	/** Built-in personal integrations (`personal_whatsapp`, `personal_email`) opted into for named member policies. */
	personal_connections?: readonly {
		readonly type: string;
		readonly policies: NonEmpty<string>;
	}[];
	/** Rate limits per policy, applied to every caller holding it. */
	limits?: { readonly [policy: string]: { readonly [key: string]: unknown } };
};
/**
 * Self sign-up: a newcomer proves an address (`via`: a code by email, by SMS to a mobile number, or either) and becomes
 * an external member holding `policies`. `party` names the record that is them — the row of `model` whose
 * `match[email | phone]` field holds the proven address — so a guest already on file (a customer who booked without an
 * account) is promoted to a registered member bound to their own rows (`{ var: 'actor.party' }`). An administrator can close
 * sign-up in Settings without a release.
 *
 * Sign-in codes go only to active members, open invitations and newcomers this admits; any other address is
 * `not_member` before a code is sent. Sign-up texts are capped at 50 an hour per workspace and 10 per address.
 */
type PartyMatch = { email: string; phone?: string } | { email?: string; phone: string };
type Signup = {
	via: NonEmpty<'email' | 'phone'>;
	policies: NonEmpty<string>;
	/**
	 * The link to the party record lasts only while that record holds the proven address, rechecked on every request:
	 * when the address changes or the record goes, the old holder sees nothing and the new holder takes it. A party
	 * named on an invitation is never rechecked.
	 */
	party?: { model: string; match: PartyMatch };
	/**
	 * A stranger's code is paid for: the public page or kiosk they join on must pass this bot check first. Members sign
	 * in without it. The workspace's own sign-in page has no widget, so it stops offering sign-up; a host with no
	 * `challenge` facility refuses strangers, except a local one. The host's facility chooses the provider.
	 */
	challenge?: true;
};
type ExternalOrAny = [ExternalPolicyName] extends [never] ? PolicyName : ExternalPolicyName;
type MemberOrAny = [MemberPolicyName] extends [never] ? PolicyName : MemberPolicyName;
type VisitorOrAny = [VisitorPolicyName] extends [never] ? PolicyName : VisitorPolicyName;
type KioskOrAny = [KioskPolicyName] extends [never] ? PolicyName : KioskPolicyName;

type SignupFor = {
	via: NonEmpty<'email' | 'phone'>;
	policies: NonEmpty<ExternalOrAny>;
	party?: { model: ModelName; match: PartyMatch };
	challenge?: true;
};
type WorkspaceFor = {
	tz: IanaZone;
	locale: string;
	/**
	 * Languages the workspace is authored and translated into (BCP-47 tags; default `['en']`). English (`'en'`) is always
	 * the workspace basis. With more than one, every text a declaration, notice or page shows names a message key. A voice
	 * call with Norbius is held in these alone, each in its standard spoken form.
	 */
	languages?: readonly string[];
	currency?: CurrencyCode;
	/** App order in the launcher. */
	apps?: readonly AppName[];
	landing?: { app: AppName; single_app?: true };
	navigation_visibility?: NavigationVisibility<ModelName, AppName>;
	ai?: { embeddings?: readonly string[] };
	/** The document formats the converter produces; each is a type-checked target with its own options. */
	convert?: { to: readonly ConvertTarget[] };
	/** Origins pages may fetch (model weights); scripts stay same-origin. */
	csp?: { connect?: readonly `https://${string}`[] };
	/** The in-app agent is triaged where the host binds the port; `false` opts out. */
	agent?: { triage?: false };
	/** Self sign-up by a proven email or mobile number; the build checks `party.match` names text fields. */
	signup?: SignupFor;
	memberships?: Memberships<ModelName>;
	/** Built-in workspace integrations offered under Settings → Connections → Channels (custom `src/integration/*` are listed automatically, under Integrations); `title` and `description` are required so users always see what each connection is for. */
	connections?: readonly {
		readonly type: WorkspaceIntegrationName;
		readonly title: StaticMsg;
		readonly description: StaticMsg;
	}[];
	personal_connections?: readonly {
		readonly type: PersonalIntegrationName;
		readonly policies: NonEmpty<MemberOrAny>;
	}[];
	/**
	 * Rate limits per policy: what a caller holding that policy may send. Undeclared keys take the defaults (`LimitKey`).
	 * @example limits: { field_ops_contractor: { act: '600/min', read: '600/min', agent: '100/h' } }
	 */
	limits?: { [P in PolicyName]?: { [K in LimitKey]?: K extends EnvoyKey ? EnvoyLimit : Limit } };
};

/** A rate limit: `'<n>/<unit>'`, optionally `per` actor or IP; a list applies every rule. */
export type Limit =
	Rate | { rate: Rate; per: 'actor' | 'ip' } | readonly { rate: Rate; per: 'actor' | 'ip' }[];
/** A rate limit on an envoy's inbound traffic, counted `per` sender or per subject. */
type EnvoyLimit =
	| Rate
	| { rate: Rate; per: 'sender' | 'subject' }
	| readonly { rate: Rate; per: 'sender' | 'subject' }[];
type EnvoyKey = 'envoys.receive';
/**
 * What a `limits` entry throttles: acts, reads, agent turns, registration, uploads, page PDF previews
 * (`convert`, `ctx.preview_pdf`; default `30/min`) or envoy traffic. Requests only: automation bodies are never limited,
 * and manual starts have a separate fixed quota per automation and starter (30 a minute).
 *
 * `actor` is a member or an API key. Undeclared keys take defaults: for either, `act 600/min`, `read 3000/min`,
 * `upload 120/min`, `convert 30/min`, `agent 100/h`; for visitors, per IP, `act 120/h`, `read 600/min`, `upload 20/h`,
 * `register 20/h`. Windows are fixed and counted in the serving process's memory (acts, messages to the agent and manual
 * starts also persist theirs). A refusal is
 * `429` with `Retry-After` and `{ code: 'rate_limited' }`.
 */
export type LimitKey = 'act' | 'read' | 'agent' | 'register' | 'upload' | 'convert' | EnvoyKey;

/**
 * `src/+workspace.ts`, exactly one: timezone, locale, app order, workspace capabilities, opted-in built-in `connections` and rate limits per policy.
 * Declarations are found by path and named by it; each takes one literal (`model` and `integration` first repeat
 * their name, which must match the path), and every callback sits inside the declaration that invokes it. Each check
 * reads their data shapes from the declarations themselves: nothing is generated for an author to keep.
 * ```text
 * src/+workspace.ts, +secrets.ts
 * src/data/model/<name>/+model.ts, +<sync>.sync.ts, +representation.svelte    (folders may nest; the leaf names the model)
 * src/data/custom_field/<name>/+custom_field.ts, +renderer.svelte
 * src/access_control/policy/+<name>.policy.ts
 * src/integration/<name>/+integration.ts, +integration.svelte, +settings.svelte, +<view>.view.svelte
 * src/automation/+<name>.automation.ts
 * src/agent/+agent.md, +agent.external.md, skill/<name>/+skill.md
 * src/app/, src/i18n/+messages.ts, src/lib/ (strictly UI/client-only: .svelte, .svelte.ts, browser/Intl adapters, client PageContext glue)
 * src/service/<domain>/+service.ts, +verify.tla.ts, +<name>.verify.tla.ts, io.ts (pure zero-dep isomorphic services, colocated formal verification specs, and optional thin shared server ctx glue in io.ts)
 * assets/ (small files served at /assets/*; a name with a leading dot is neither shipped nor served)
 * seed/ (public/ ships in the release, +seeder.ts)
 * migrations/ (generated, editable SQL and its proofs)
 * ```
 * Visual theme (palette, accent, corner radius and light/dark token overrides) is a runtime workspace setting in
 * Settings → Organization → Appearance (`ctx.settings.set_theme`), not a source declaration. Templates that want a
 * non-default starting theme seed a `sys_config` row with `key: 'theme'` in `seed/public/sys_config.json`.
 * @param spec Workspace settings; integration accounts and credentials are created at runtime.
 * @returns The typed declaration unchanged. Compilation validates its references against this workspace's names.
 * @example
 * export default workspace({
 *   tz: 'Asia/Singapore',
 *   locale: 'en-SG',
 *   apps: ['crm'],
 *   connections: [
 *     { type: 'whatsapp', title: 'Sales WhatsApp', description: 'Syncs customer chats for deal tracking.' },
 *     { type: 'email', title: 'Sales Inbox', description: 'Syncs customer emails and attachments.' }
 *   ]
 * });
 */
export function workspace<const S extends WorkspaceBase>(
	spec: S & Checked<WorkspaceBase, S, Exact<S, WorkspaceFor>>
): S {
	return spec;
}

/**
 * Semantic page landmarks for walkthroughs, by key. The owning component decides whether each landmark is mounted and
 * visible: a page anchors its own control (`ctx.ui.landmarks?.anchor('<key>')`), and a view or tab strip takes its key
 * as `landmark`, a view (`landmark="orders"`) giving `orders:new` and `orders:actions` too. `toolbar` names the view
 * whose actions menu holds the control.
 */
export const PageLandmarks = Schema.Record(
	Schema.String,
	Schema.Struct({
		label: Schema.String,
		model: Schema.String,
		access: Schema.Literals(['read', 'create', 'update', 'upsert']),
		scope: Schema.optionalKey(Schema.Literal(true)),
		toolbar: Schema.optionalKey(Schema.String)
	})
);
const PagePolicies = Schema.Union([Schema.Literal('admin'), Schema.NonEmptyArray(Schema.String)]);
const appContent = {
	title: Schema.String,
	description: Schema.String,
	icon: Schema.String,
	banner: Schema.optionalKey(Schema.String),
	/**
	 * Origins allowed to frame the app's pages; by default only the workspace itself. Framing grants no data authority:
	 * embedded sessions use `SameSite=None; Secure; Partitioned` cookies, one session per embedding site.
	 */
	embed: Schema.optionalKey(Schema.Array(Schema.TemplateLiteral(['https://', Schema.String]))),
	requires: Schema.optionalKey(
		Schema.Array(Schema.Literals(['location', 'location:background', 'notifications', 'camera']))
	),
	pages: Schema.Record(
		Schema.String,
		Schema.Struct({
			title: Schema.String,
			icon: Schema.optionalKey(Schema.String),
			section: Schema.optionalKey(Schema.String),
			landmarks: Schema.optionalKey(PageLandmarks),
			portal: Schema.optionalKey(Schema.Literal(true)),
			policies: Schema.optionalKey(PagePolicies)
		})
	)
};
const SignedInAudience = Schema.Literals(['members', 'external', 'all']);
const AppPolicies = Schema.NonEmptyArray(Schema.String);
const MemberAppPolicies = Schema.Union([Schema.Literal('admin'), AppPolicies]);
const PublicAudience = Schema.Struct({
	public: AppPolicies,
	external: Schema.optionalKey(AppPolicies),
	challenge: Schema.optionalKey(Schema.Literal(true))
});
export const AppData = Schema.Union([
	Schema.Struct({
		...appContent,
		shell: Schema.optionalKey(Schema.Never),
		policies: MemberAppPolicies,
		launchers: Schema.optionalKey(Schema.Never),
		audience: Schema.optionalKey(SignedInAudience)
	}),
	Schema.Struct({
		...appContent,
		shell: Schema.optionalKey(Schema.Never),
		policies: Schema.optionalKey(Schema.Never),
		launchers: Schema.optionalKey(Schema.Never),
		audience: PublicAudience
	}),
	Schema.Struct({
		...appContent,
		shell: Schema.Literal('kiosk'),
		policies: AppPolicies,
		launchers: Schema.optionalKey(Schema.Array(Schema.String)),
		audience: Schema.optionalKey(SignedInAudience)
	}),
	Schema.Struct({
		...appContent,
		shell: Schema.Literal('kiosk'),
		policies: Schema.optionalKey(Schema.Never),
		launchers: Schema.optionalKey(Schema.Never),
		audience: PublicAudience
	})
]);

type SignedInAudience = typeof SignedInAudience.Type;
/** `challenge: true`: each request that needs one passes the host's bot check (its `challenge` facility). */
type PublicAudience<V extends string, E extends string = never> = {
	public: NonEmpty<V>;
	external?: [E] extends [never] ? never : NonEmpty<E>;
	challenge?: true;
};
type AppAccess<M extends string, E extends string, V extends string, K extends string> =
	| {
			shell?: never;
			audience?: 'members';
			policies: 'admin' | NonEmpty<M>;
			launchers?: never;
	  }
	| {
			shell?: never;
			audience: 'external';
			policies: NonEmpty<E>;
			launchers?: never;
	  }
	| {
			shell?: never;
			audience: 'all';
			policies: 'admin' | NonEmpty<M | E>;
			launchers?: never;
	  }
	| {
			shell?: never;
			audience: PublicAudience<V, E>;
			policies?: never;
			launchers?: never;
	  }
	| {
			/** Serves the pages at `/kiosk/<app>/<page>` under fixed conjunctive policies (drops admin). */
			shell: 'kiosk';
			audience?: SignedInAudience;
			/** A signed-in kiosk caller's entire authority on its pages. */
			policies: NonEmpty<K>;
			/** Optional member roles allowed to launch `/kiosk/<app>` from the launcher (kiosk device teams and admins always can). */
			launchers?: readonly M[];
	  }
	/** A kiosk open to the public: whoever stands at it, a signed-in member included, is its visitor. */
	| { shell: 'kiosk'; audience: PublicAudience<V>; policies?: never; launchers?: never };

/**
 * Device permissions (`location`, `location:background`, `notifications`, `camera`) an app's `requires` holds its pages
 * behind until the member grants them.
 */
export type DeviceRequirement = NonNullable<AppSpec['requires']>[number];
/** An app's pages and audience. The kiosk shell runs under its assigned policies. */
export type AppSpec = typeof AppData.Type;
type AppContent = Omit<AppSpec, 'shell' | 'audience' | 'policies' | 'launchers'>;
type Page = AppSpec['pages'][string];
type PageFor<P extends string = PolicyName> = Omit<Page, 'title' | 'section' | 'policies'> & {
	title: StaticMsg;
	section?: StaticMsg;
	policies?: 'admin' | NonEmpty<P>;
};
type AppFor<S> = Omit<AppContent, 'pages' | 'title' | 'description'> & {
	title: StaticMsg;
	description: StaticMsg;
} & AppAccess<MemberOrAny, ExternalOrAny, VisitorOrAny, KioskOrAny> & {
		/**
		 * Key order is nav order; every page file needs an entry (build `app/page-unlisted`). A kiosk's pages open to the
		 * kiosk's own policies, so they declare none.
		 */
		pages: {
			[P in PageName<AppName>]?: S extends { readonly shell: 'kiosk' }
				? Omit<PageFor, 'policies'>
				: PageFor<
						S extends { readonly policies: readonly (infer A extends string)[] }
							? A
							: S extends {
										readonly audience: {
											readonly public: readonly (infer V extends string)[];
											readonly external: readonly (infer E extends string)[];
										};
								  }
								? V | E
								: MemberOrAny | ExternalOrAny | VisitorOrAny
					>;
		};
	};

/**
 * `src/app/<a>/+app.ts`: declares an app's title, description, icon, admission (`policies` / `audience` / `launchers`),
 * and its pages in nav order. Each page (`+<page>.page.svelte`) renders records, tables, forms and views under an
 * automatically sealed `AppPageContext`.
 * @example
 * export default app({
 * 	title: 'Sales',
 * 	description: 'Orders and customers',
 * 	icon: 'lucide:store',
 * 	policies: ['sales_rep'],
 * 	pages: { orders: { title: 'Orders' } }
 * });
 */
export function app<const S extends AppSpec>(
	spec: S & Checked<AppSpec, S, AppFor<S> & Exact<S, AppFor<S>>>
): S {
	return spec;
}

/** A group literal: its title, description, icon and the child it opens. */
export const GroupSpec = Schema.Struct({
	title: Schema.String,
	description: Schema.optionalKey(Schema.String),
	icon: Schema.String,
	default_child: Schema.String
});
export type GroupSpec = typeof GroupSpec.Type;
/**
 * `src/app/<g>/+group.ts`: a folder of apps shown as one entry in the nav, opening `default_child`.
 * It admits nobody itself: each app under it declares its own `policies` or `audience`.
 * @example
 * export default group({ title: 'HR', icon: 'lucide:briefcase-business', default_child: 'people' });
 */
export function group<const S extends GroupSpec>(
	spec: S &
		Checked<
			GroupSpec,
			S,
			Exact<
				S,
				Omit<GroupSpec, 'default_child' | 'title' | 'description'> & {
					title: StaticMsg;
					description?: StaticMsg;
					default_child: ChildName<GroupName>;
				}
			>
		>
): S {
	return spec;
}

/** Options for a locale message catalogue (`messages(entries, options)`). */
export type MessagesOptions = {
	/** Opt in to a sparse locale override: missing base keys fall back to the base catalogue instead of failing `check/messages-missing`. */
	readonly partial?: boolean;
};

/** Non-enumerable symbol tagging a sparse (`{ partial: true }`) locale catalogue. */
export const PARTIAL_MESSAGES: unique symbol = Symbol.for('norbital.fuselage.partial_messages');

/**
 * `src/i18n/+messages.ts` (the base catalogue) and `src/i18n/+<locale>.messages.ts`: message keys to text with `{name}`
 * placeholders. A locale mirrors the base's keys (checked by `Verify`), except native model captions
 * (`models.<model>.label|singular|fields.<field>…`), which it may translate alone: the base humanizes the declared
 * name. Pass `{ partial: true }` on a locale file to supply only sparse overrides while falling back to the base text.
 * Every locale ships, and the viewer's choice selects one at boot; pages read it with `fuselage.t`.
 * @example
 * export default messages({ 'app.crm.title': 'CRM', 'jobs.assigned': 'Assigned to {name}' });
 */
export function messages<const M extends { readonly [key: string]: string }>(
	spec: M,
	options?: MessagesOptions
): M {
	if (options?.partial !== true) return spec;
	const out: M = { ...spec };
	Object.defineProperty(out, PARTIAL_MESSAGES, { value: true });
	return out;
}

/**
 * Builds a typed, locale-aware message payload (`{ key, values? }`) for server-side notifications (`ctx.notify`).
 * Placeholders in `values` are checked at compile time against the base catalogue (`src/i18n/+messages.ts`) and
 * resolved per recipient/viewer locale at display and delivery time.
 * @example
 * yield* ctx.notify({ to, title: msg('notice.ledger_attention.title', { name: row.name }) });
 */
export function msg<K extends MessageKey>(key: K, ...args: MsgArgs<K>): LocalizedMessage {
	const values = args[0];
	return values === undefined ? { key } : { key, values };
}
