import { Option, Schema } from 'effect';
import { shell_zh } from './i18n.ts';
import { command_center_tabs, type NavNode, type ShellBoot } from './nav.ts';
import { readPreference, writePreference } from './preferences.ts';

export type TourMenu = 'more' | 'account';
const Absent = Schema.optionalKey(Schema.Never);
const tourTargetBase = {
	id: Schema.String,
	label: Schema.String
};
const TourTargetSchema = Schema.Union([
	Schema.Struct({
		...tourTargetBase,
		path: Schema.String,
		panel: Schema.Literals(['envoys', 'connections']),
		menu: Absent,
		groups: Absent,
		scope: Absent,
		toolbar: Absent
	}),
	Schema.Struct({
		...tourTargetBase,
		path: Schema.String,
		scope: Schema.optionalKey(Schema.Literal(true)),
		toolbar: Schema.optionalKey(Schema.String),
		menu: Absent,
		groups: Absent,
		panel: Absent
	}),
	Schema.Struct({
		...tourTargetBase,
		menu: Schema.Literals(['more', 'account']),
		groups: Absent,
		path: Absent,
		scope: Absent,
		toolbar: Absent,
		panel: Absent
	}),
	Schema.Struct({
		...tourTargetBase,
		groups: Schema.Array(Schema.String),
		menu: Absent,
		path: Absent,
		scope: Absent,
		toolbar: Absent,
		panel: Absent
	}),
	Schema.Struct({
		...tourTargetBase,
		menu: Absent,
		groups: Absent,
		path: Absent,
		scope: Absent,
		toolbar: Absent,
		panel: Absent
	})
]);
export type TourTarget = typeof TourTargetSchema.Type & { readonly parent?: string };
type TourAccess = Pick<ShellBoot, 'actor' | 'visitor' | 'preview' | 'workspace'>;
type TourContext = TourAccess &
	Pick<ShellBoot, 'admin' | 'nav' | 'personal_connections' | 'catalog' | 'surfaces'>;
/** A signed-in member's own workspace tab walks a tour; an overview needs no Norbius, a goal does (`planner`). */
export function canTour(b: TourAccess): boolean {
	return (
		b.actor?.kind === 'member' &&
		!b.actor.external &&
		b.visitor === null &&
		b.preview === null &&
		b.workspace.live === undefined
	);
}

/** All effects reachable from a tour are navigation or presentation state owned by the shell. */
export function tourTargets(
	b: TourContext,
	sharedConnections = false,
	translate: (key: string) => string = (key) => key
): TourTarget[] {
	if (!canTour(b)) return [];
	const targets: TourTarget[] = [];
	const utility = (id: string, label: string, path: string) => {
		if (!targets.some((t) => t.id === 'more')) targets.push({ id: 'more', label: 'More' });
		targets.push(
			{ id: 'link:' + id, label, menu: 'more', parent: 'more' },
			{ id, label, path, parent: 'link:' + id }
		);
	};
	if (b.admin && b.surfaces.settings) {
		utility('organization', 'Organization', '/workspace/organization');
		utility('integrations', 'Connections', '/workspace/connection');
		targets.push({
			id: 'envoys',
			label: 'New envoy',
			path: '/workspace/connection/envoys',
			panel: 'envoys',
			parent: 'integrations'
		});
		if (sharedConnections)
			targets.push({
				id: 'shared',
				label: 'Shared workspace connections',
				path: '/workspace/connection/integrations',
				panel: 'connections',
				parent: 'integrations'
			});
	}
	if (command_center_tabs(b.surfaces, b.admin, false).includes('metrics')) {
		utility('command-center', 'Command center', '/workspace/command-center');
		targets.push({
			id: 'metrics',
			label: 'Workspace metrics',
			path: '/workspace/command-center/metrics',
			parent: 'command-center'
		});
	}
	if (b.surfaces.inbox && b.preview === null) utility('improvements', 'Bulletin', '/workspace/bulletin');
	if (b.surfaces.studio) utility('studio', 'Foundry', '/workspace/foundry');
	if (b.personal_connections?.length) {
		targets.push(
			{ id: 'account', label: 'Open account menu' },
			{ id: 'my-connections', label: 'My connections', menu: 'account', parent: 'account' }
		);
		for (const key of b.personal_connections)
			targets.push({
				id: 'personal:' + key,
				label: translate('Personal connection: {name}').replace('{name}', key),
				path: key === 'personal_mcp' ? '/personal/connection/mcp' : '/personal/connection/channels',
				parent: 'my-connections'
			});
	}
	function pages(nodes: NavNode[], groups: string[], labels: string[]) {
		for (const node of nodes) {
			const id = 'nav:' + node.name;
			const parent = groups.at(-1);
			const item = {
				id,
				label: translate(node.title),
				groups,
				...(parent ? { parent: 'nav:' + parent } : {})
			};
			if (node.kind === 'group') {
				const before = targets.length;
				pages(node.children, [...groups, node.name], [...labels, translate(node.title)]);
				if (targets.length > before) targets.splice(before, 0, item);
				continue;
			}
			if (node.pages.some((p) => !p.portal)) targets.push(item);
			for (const page of node.pages) {
				if (page.portal || !/^\/app\/[\w/-]+$/.test(page.href)) continue;
				targets.push({
					id: 'page:' + page.href,
					label: [...labels, item.label, translate(page.title)]
						.filter((label, index, trail) => label !== trail[index - 1])
						.join(' / '),
					path: page.href,
					parent: id
				});
				// a view's own actions-menu landmark comes before the items inside it, which otherwise add that step themselves
				const landmarks = Object.entries(page.landmarks ?? {}).toSorted(
					([, a], [, b]) => Number(a.toolbar !== undefined) - Number(b.toolbar !== undefined)
				);
				for (const [key, spec] of landmarks) {
					const model = b.catalog[spec.model];
					if (
						!model ||
						(spec.access === 'create' && (!model.create || model.create.proposal_only)) ||
						(spec.access === 'update' && !model.update) ||
						(spec.access === 'upsert' &&
							!(model.create && !model.create.proposal_only && model.update))
					)
						continue;
					const pageId = 'page:' + page.href;
					const toolbar = spec.toolbar;
					const parent = toolbar ? pageId + '#' + toolbar + ':actions' : pageId;
					if (toolbar && !targets.some((t) => t.id === parent))
						targets.push({
							id: parent,
							path: page.href,
							label: 'View actions',
							parent: pageId
						});
					targets.push({
						id: pageId + '#' + key,
						label: translate(spec.label),
						...(spec.scope ? { scope: true as const } : {}),
						path: page.href,
						parent,
						...(toolbar ? { toolbar } : {})
					});
				}
			}
		}
	}
	pages(b.nav, [], []);
	return targets;
}

export const TourStep = Schema.Struct({ id: Schema.String, caption: Schema.String });
export type TourStep = typeof TourStep.Type;
/** Some product names are unambiguous even when the viewer's catalogue omits the corresponding control. */
function unavailableShellGoal(goal: string, catalogue: readonly TourTarget[]): boolean {
	const requests: readonly [RegExp, string][] = [
		[/\bworkspace metrics\b|工作区指标/i, 'metrics'],
		[/\bcommand cent(?:er|re)\b|控制台|指挥中心/i, 'command-center'],
		[/\b(?:new envoy|create an? envoy)\b|新建渠道助手|创建渠道助手|新建使者|创建使者/i, 'envoys'],
		[/\b(?:workspace studio|foundry)\b|构建工坊|工作区工作室/i, 'studio']
	];
	return requests.some(
		([name, id]) => name.test(goal) && !catalogue.some((target) => target.id === id)
	);
}

const TourChecks = Schema.Array(Schema.Struct({ id: Schema.String, sidebar: Schema.Boolean }));
const WalkableTourPlanFields = {
	session: Schema.String,
	steps: Schema.Array(TourStep),
	// The host identifies controls which should already exist on the initiating screen.
	checks: TourChecks
};
export const DirectRoutePlan = Schema.Struct({
	outcome: Schema.Literal('route'),
	...WalkableTourPlanFields
});
export const WorkaroundRoutePlan = Schema.Struct({
	outcome: Schema.Literal('workaround'),
	note: Schema.NonEmptyString,
	...WalkableTourPlanFields
});
export const WalkableTourPlan = Schema.Union([DirectRoutePlan, WorkaroundRoutePlan]);
export const RejectedTourPlan = Schema.Union([
	Schema.Struct({ outcome: Schema.Literal('missing'), message: Schema.String }),
	Schema.Struct({ outcome: Schema.Literal('gibberish'), message: Schema.String })
]);
/**
 * What Norbius made of a goal, one of four mutually exclusive shapes:
 * - `route`: direct steps to walk — carries no workaround note.
 * - `workaround`: no direct target exists, so a required `note` explains the indirect path alongside `steps`.
 * - `missing`: a real request no route serves (`message` only, never `steps`); offered to build (admin) or feedback.
 * - `gibberish`: not a request this workspace could serve (`message` only, never `steps`).
 */
export const TourPlan = Schema.Union([
	DirectRoutePlan,
	WorkaroundRoutePlan,
	...RejectedTourPlan.members
]);
/** One live or completed progress step streamed while `POST /__fuselage/shell/tour/plan` runs. */
const TourPlanStepSchema = Schema.Struct({
	id: Schema.String,
	label: Schema.String,
	detail: Schema.optionalKey(Schema.String),
	status: Schema.Literals(['running', 'done', 'error'])
});
export type TourPlanStep = typeof TourPlanStepSchema.Type;
/** One SSE event emitted by `POST /__fuselage/shell/tour/plan`. */
export const TourPlanStreamEvent = Schema.Union([
	Schema.Struct({ t: Schema.Literal('step'), step: TourPlanStepSchema }),
	Schema.Struct({ t: Schema.Literal('done'), value: TourPlan }),
	Schema.Struct({
		t: Schema.Literal('error'),
		code: Schema.String,
		message: Schema.String,
		status: Schema.optionalKey(Schema.Int)
	})
]);
export type TourPlanStreamEvent = typeof TourPlanStreamEvent.Type;
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));
/**
 * Verified target labels seen so far in a streaming JSON guide reply: only unique IDs present in this member's
 * catalogue are echoed, so unverified model text never reaches the progress display.
 */
export function matchedStreamTargets(
	partial: string,
	catalogue: readonly TourTarget[],
	locale = 'en'
): string[] {
	const zh = locale.toLowerCase().startsWith('zh');
	const seen = new Set<string>();
	const labels: string[] = [];
	const pattern = /"id"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
	for (const match of partial.matchAll(pattern)) {
		const decoded = decodeJsonString(`"${match[1]}"`);
		if (Option.isNone(decoded) || seen.has(decoded.value)) continue;
		const id = decoded.value;
		const matches = catalogue.filter((item) => item.id === id);
		const target = matches[0];
		if (matches.length !== 1 || !target) continue;
		seen.add(id);
		labels.push(zh ? (shell_zh()[target.label] ?? target.label) : target.label);
	}
	return labels;
}
export function initialChecks(steps: TourStep[], catalogue: TourTarget[], path: string) {
	return steps.flatMap(({ id }) => {
		const t = catalogue.find((item) => item.id === id);
		if (!t) return [];
		const sidebar = id === 'more' || id === 'account' || t.groups?.length === 0;
		const mountedPage = t.path === path && !t.panel && !t.toolbar && !t.scope;
		return sidebar || mountedPage ? [{ id, sidebar }] : [];
	});
}
export const TourMove = Schema.Struct({
	session: Schema.String,
	tab: Schema.String,
	revision: Schema.Int,
	path: Schema.String,
	direction: Schema.Literals(['next', 'back', 'repeat', 'end', 'ack', 'check']),
	outcome: Schema.optionalKey(Schema.Literals(['unavailable', 'recovered', 'finished']))
});
export const TourPosition = Schema.Struct({
	index: Schema.Int,
	revision: Schema.Int,
	/** The page path this step runs on when moving across pages (including returning via Back or Repeat). */
	path: Schema.optionalKey(Schema.String),
	target: Schema.NullOr(TourTargetSchema)
});

/** Check the complete model reply before accepting any of it. Insert the trusted reveal prerequisites. */
export function preflight(
	proposal: unknown,
	catalogue: readonly TourTarget[],
	locale = 'en',
	goal = ''
): TourStep[] | null {
	if (!Array.isArray(proposal) || !proposal.length || proposal.length > 12) return null;
	const steps: TourStep[] = [];
	const append = (id: string, caption: string, visiting: Set<string>): boolean => {
		const matches = catalogue.filter((t) => t.id === id);
		const t = matches[0];
		if (matches.length !== 1 || !t || visiting.has(id)) return false;
		if (steps.some((s) => s.id === id)) return true;
		visiting.add(id);
		if (
			t.parent &&
			!append(t.parent, catalogue.find((x) => x.id === t.parent)?.label ?? '', visiting)
		)
			return false;
		// A shell menu link navigates. Its caption must agree with the real control in both the outline and the player.
		if (t.menu === 'more' && id.startsWith('link:')) {
			const language = locale.toLowerCase().split('-')[0];
			if (language === 'zh') caption = `此链接打开“${shell_zh()[t.label] ?? t.label}”。`;
			else if (language === 'en') caption = `This link opens ${t.label}.`;
			else caption = t.label;
		}
		steps.push({ id, caption });
		return steps.length <= 20;
	};
	for (const p of proposal) {
		if (
			!p ||
			typeof p !== 'object' ||
			Object.keys(p).some((k) => k !== 'id' && k !== 'caption') ||
			typeof p.id !== 'string' ||
			typeof p.caption !== 'string' ||
			!p.caption.trim() ||
			p.caption.length > 360 ||
			!append(p.id, p.caption.trim(), new Set())
		)
			return null;
	}
	// A plan that promises a particular link can end one step early on its opener.
	// Only reveal a uniquely named child already available to this member.
	const last = steps.at(-1);
	if (last && (last.id === 'more' || last.id === 'account') && goal) {
		const namesLink = (text: string, label: string) =>
			text.toLowerCase().includes(label.toLowerCase());
		const links = catalogue.filter((t) => {
			if (t.menu !== last.id || t.parent !== last.id) return false;
			const label = locale.toLowerCase().startsWith('zh')
				? (shell_zh()[t.label] ?? t.label)
				: t.label;
			return namesLink(goal, label) && namesLink(last.caption, label);
		});
		const [link] = links;
		if (links.length === 1 && link && !append(link.id, link.label, new Set())) return null;
	}
	return steps;
}

/**
 * "Show me around", planned from the member's catalogue alone with no model, in well under a second: each top-level
 * sidebar item, then each page (its title), as many as one outline walks.
 */
export function overview(catalogue: readonly TourTarget[], locale = 'en'): TourStep[] {
	const zh = locale.toLowerCase().startsWith('zh');
	const candidates = [
		...catalogue.filter((t) => t.groups?.length === 0),
		...catalogue.filter((t) => t.id.startsWith('page:') && !t.id.includes('#'))
	].map(
		(t): TourStep => ({
			id: t.id,
			caption:
				t.path === undefined
					? zh
						? `侧边栏中的“${t.label}”。`
						: `${t.label}, in the sidebar.`
					: zh
						? `“${t.label}”页面。`
						: `The ${t.label} page.`
		})
	);
	const proposal: TourStep[] = [];
	let steps: TourStep[] = [];
	for (const candidate of candidates) {
		if (proposal.length === 12) break;
		// each candidate brings the reveals it needs; past the outline's limit the overview stops
		const next = preflight([...proposal, candidate], catalogue, locale);
		if (next === null) break;
		proposal.push(candidate);
		steps = next;
	}
	return steps;
}

const DirectRouteReply = Schema.Struct({
	outcome: Schema.Literal('route'),
	steps: Schema.Unknown
});
const WorkaroundReply = Schema.Struct({
	outcome: Schema.Literal('workaround'),
	note: Schema.String,
	steps: Schema.Unknown
});
const RejectedReply = Schema.Struct({
	outcome: Schema.Literals(['missing', 'gibberish']),
	message: Schema.String
});
const hasOnlyKeys = (value: unknown, allowed: readonly string[]): boolean => {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const keys = Object.keys(value);
	return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
};
export type VerifiedOutline =
	| { readonly outcome: 'route'; readonly steps: TourStep[] }
	| { readonly outcome: 'workaround'; readonly note: string; readonly steps: TourStep[] }
	| { readonly outcome: 'missing'; readonly message: string }
	| { readonly outcome: 'gibberish'; readonly message: string };
/**
 * Admit the whole reply only in its own strict shape: a direct `route` carries only `steps`, a `workaround` carries a
 * non-empty `note` and `steps`, and `missing`/`gibberish` carry only `message` (never `steps`). A named shell control
 * this member cannot reach is `missing` whatever the model proposed instead.
 */
export function verifiedOutline(
	reply: unknown,
	catalogue: readonly TourTarget[],
	locale: string,
	goal: string
): VerifiedOutline | null {
	if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null;
	const outcome = Reflect.get(reply, 'outcome');
	if (outcome === 'route') {
		if (!hasOnlyKeys(reply, ['outcome', 'steps'])) return null;
		const decoded = Schema.decodeUnknownOption(DirectRouteReply)(reply);
		if (decoded._tag === 'None') return null;
		if (unavailableShellGoal(goal, catalogue)) return { outcome: 'missing', message: '' };
		const steps = preflight(decoded.value.steps, catalogue, locale, goal);
		return steps ? { outcome: 'route', steps } : null;
	}
	if (outcome === 'workaround') {
		if (!hasOnlyKeys(reply, ['outcome', 'note', 'steps'])) return null;
		const decoded = Schema.decodeUnknownOption(WorkaroundReply)(reply);
		if (decoded._tag === 'None') return null;
		const note = decoded.value.note.trim().slice(0, 400);
		if (!note) return null;
		if (unavailableShellGoal(goal, catalogue)) return { outcome: 'missing', message: '' };
		const steps = preflight(decoded.value.steps, catalogue, locale, goal);
		return steps ? { outcome: 'workaround', note, steps } : null;
	}
	if (outcome === 'missing' || outcome === 'gibberish') {
		if (!hasOnlyKeys(reply, ['outcome', 'message'])) return null;
		const decoded = Schema.decodeUnknownOption(RejectedReply)(reply);
		if (decoded._tag === 'None') return null;
		if (unavailableShellGoal(goal, catalogue)) return { outcome: 'missing', message: '' };
		const message = decoded.value.message.trim().slice(0, 400);
		if (!message) return null;
		return { outcome: decoded.value.outcome, message };
	}
	return null;
}

/** A tour's session is held from planning until it is ended or expires. */
export const TOUR_SESSION_TTL_MS = 900_000;

export const TourSurfaceSchema = Schema.Literals(['open', 'minimized']);
export type TourSurface = typeof TourSurfaceSchema.Type;
export const SavedTourPhase = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal('prompting'),
		surface: TourSurfaceSchema,
		expectedPath: Schema.String
	}),
	Schema.Struct({
		kind: Schema.Literal('failed'),
		surface: TourSurfaceSchema,
		message: Schema.String
	}),
	Schema.Struct({
		kind: Schema.Literal('rejected'),
		surface: TourSurfaceSchema,
		plan: RejectedTourPlan,
		expectedPath: Schema.String
	}),
	Schema.Struct({
		kind: Schema.Literal('route-outline'),
		surface: TourSurfaceSchema,
		plan: WalkableTourPlan,
		expectedPath: Schema.String,
		replanning: Schema.Boolean
	}),
	Schema.Struct({
		kind: Schema.Literal('stepping'),
		surface: TourSurfaceSchema,
		plan: WalkableTourPlan,
		index: Schema.Int,
		expectedPath: Schema.String,
		replanning: Schema.Boolean
	})
]);
export const SavedTourState = Schema.Struct({
	version: Schema.Literal(1),
	tab: Schema.String,
	goal: Schema.String,
	asked: Schema.String,
	revision: Schema.Int,
	originPath: Schema.String,
	expiresAt: Schema.Number,
	phase: SavedTourPhase
});
export type SavedTourState = typeof SavedTourState.Type;
const SavedTourJson = Schema.fromJsonString(SavedTourState);
const decodeSavedTour = Schema.decodeUnknownOption(SavedTourJson);
const encodeSavedTour = Schema.encodeSync(SavedTourJson);

export function loadSavedTour(key: string, now = Date.now()): SavedTourState | null {
	const raw = readPreference(key);
	if (raw === null) return null;
	const decoded = decodeSavedTour(raw);
	if (Option.isNone(decoded) || decoded.value.expiresAt <= now) {
		writePreference(key, null);
		return null;
	}
	const saved = decoded.value;
	if (
		saved.phase.kind === 'stepping' &&
		(saved.phase.index < 0 || saved.phase.index >= saved.phase.plan.steps.length)
	) {
		writePreference(key, null);
		return null;
	}
	return saved;
}
export function hasSavedTour(key: string, now = Date.now()): boolean {
	return loadSavedTour(key, now) !== null;
}
export function saveTourState(key: string, state: SavedTourState): void {
	writePreference(key, encodeSavedTour(state));
}
export function clearSavedTour(key: string): void {
	writePreference(key, null);
}

/** Scoped to one active workspace release. Each async reveal must acknowledge under fresh grants. */
export class TourSessions {
	private readonly sessions = new Map<
		string,
		{
			owner: string;
			tab: string;
			steps: TourStep[];
			originPath: string;
			stepPaths: string[];
			index: number;
			revision: number;
			pending: boolean;
			expires: number;
			path: string;
		}
	>();
	start(id: string, owner: string, tab: string, steps: TourStep[], now: number, path: string) {
		for (const [key, s] of this.sessions) if (s.expires <= now) this.sessions.delete(key);
		if (this.sessions.size >= 1024) return false;
		this.sessions.set(id, {
			owner,
			tab,
			steps,
			originPath: path,
			stepPaths: [],
			path,
			index: -1,
			revision: 0,
			pending: false,
			expires: now + TOUR_SESSION_TTL_MS
		});
		return true;
	}
	move(
		owner: string,
		m: typeof TourMove.Type,
		catalogue: TourTarget[],
		now: number
	): typeof TourPosition.Type | null {
		const s = this.sessions.get(m.session);
		if (!s || s.owner !== owner || s.tab !== m.tab || s.expires <= now) return null;
		if (m.direction === 'end') {
			this.sessions.delete(m.session);
			return { index: -1, revision: s.revision, target: null };
		}
		if (m.path !== s.path || m.revision !== s.revision || (m.direction === 'ack') !== s.pending)
			return null;
		if (m.direction === 'repeat' && s.index < 0) return null;
		const index =
			m.direction === 'ack' || m.direction === 'check'
				? s.index
				: m.direction === 'repeat'
					? 0
					: s.index + (m.direction === 'next' ? 1 : -1);
		const step = s.steps[index];
		const target = step && catalogue.find((t) => t.id === step.id);
		if (!target || catalogue.filter((t) => t.id === target.id).length !== 1) return null;
		if (m.direction === 'check') return { index, revision: s.revision, target };
		const nextPath =
			m.direction === 'ack'
				? s.path
				: m.direction === 'repeat'
					? (target.path ?? s.originPath)
					: m.direction === 'back'
						? (target.path ?? s.stepPaths[index] ?? s.originPath)
						: (target.path ?? s.path);
		const movedPage = m.direction !== 'ack' && nextPath !== s.path;
		s.path = nextPath;
		if (m.direction === 'repeat') s.stepPaths = [nextPath];
		else if (m.direction === 'next') s.stepPaths[index] = nextPath;
		s.index = index;
		s.revision++;
		s.pending = m.direction !== 'ack';
		return { index, revision: s.revision, ...(movedPage ? { path: nextPath } : {}), target };
	}
}
