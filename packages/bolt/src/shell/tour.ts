import { Schema } from 'effect';
import { SHELL_ZH } from './i18n.ts';
import { command_center_tabs, type NavNode, type ShellBoot } from './nav.ts';

export type TourMenu = 'more' | 'account';
export interface TourTarget {
	id: string;
	label: string;
	parent?: string;
	menu?: TourMenu;
	groups?: readonly string[];
	path?: string;
	scope?: true;
	toolbar?: string;
	panel?: 'envoys' | 'connections';
}
type TourAccess = Pick<
	ShellBoot,
	'actor' | 'visitor' | 'preview' | 'workspace' | 'surfaces' | 'ai_unconfigured'
>;
type TourContext = TourAccess &
	Pick<ShellBoot, 'admin' | 'nav' | 'personal_connections' | 'catalog'>;
export function canTour(b: TourAccess): boolean {
	return (
		b.actor?.kind === 'member' &&
		!b.actor.external &&
		b.visitor === null &&
		b.preview === null &&
		b.workspace.live === undefined &&
		b.surfaces.agent &&
		!b.ai_unconfigured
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
		utility('organization', 'Organization', '/settings/organization');
		utility('integrations', 'Integrations', '/settings/integrations');
		targets.push({
			id: 'envoys',
			label: 'New envoy',
			path: '/settings/integrations',
			panel: 'envoys',
			parent: 'integrations'
		});
		if (sharedConnections)
			targets.push({
				id: 'shared',
				label: 'Shared workspace connections',
				path: '/settings/integrations',
				panel: 'connections',
				parent: 'integrations'
			});
	}
	if (command_center_tabs(b.surfaces, b.admin, false).includes('telemetry')) {
		utility('command-center', 'Command center', '/command-center');
		targets.push({
			id: 'metrics',
			label: 'Workspace metrics',
			path: '/command-center/telemetry',
			parent: 'command-center'
		});
	}
	if (b.surfaces.studio) utility('studio', 'Workspace Studio', '/studio');
	if (b.personal_connections?.length) {
		targets.push(
			{ id: 'account', label: 'Open account menu' },
			{ id: 'my-connections', label: 'My connections', menu: 'account', parent: 'account' }
		);
		for (const key of b.personal_connections)
			targets.push({
				id: 'personal:' + key,
				label: 'Personal connection: ' + key,
				path: '/connections',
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
				for (const [key, spec] of Object.entries(page.landmarks ?? {})) {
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
/** Suggest an accessible page whose landmarks do not require a selected record or a configured integration. */
export function alternativeDestination(catalogue: readonly TourTarget[], page: string) {
	const pages = catalogue.filter((t) => t.id.startsWith('page:') && !t.id.includes('#') && t.path);
	return pages.find((t) => t.path !== page) ?? pages[0] ?? catalogue.find((t) => t.id === 'my-connections');
}

/** Some product names are unambiguous even when the viewer's catalogue omits the corresponding control. */
function unavailableShellGoal(goal: string, catalogue: readonly TourTarget[]): boolean {
	const requests: readonly [RegExp, string][] = [
		[/\bworkspace metrics\b|工作区指标/i, 'metrics'],
		[/\bcommand cent(?:er|re)\b|指挥中心/i, 'command-center'],
		[/\b(?:new envoy|create an? envoy)\b|新建使者|创建使者/i, 'envoys'],
		[/\bworkspace studio\b|工作区工作室/i, 'studio']
	];
	return requests.some(([name, id]) => name.test(goal) && !catalogue.some((target) => target.id === id));
}

export const TourPlan = Schema.Struct({
	alternative: Schema.optionalKey(Schema.String),
	session: Schema.String,
	steps: Schema.Array(TourStep),
	// The host identifies controls which should already exist on the initiating screen.
	checks: Schema.Array(Schema.Struct({ id: Schema.String, sidebar: Schema.Boolean }))
});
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
	direction: Schema.Literals(['next', 'back', 'end', 'ack', 'check']),
	outcome: Schema.optionalKey(Schema.Literals(['unavailable', 'recovered', 'finished']))
});
export const TourPosition = Schema.Struct({
	index: Schema.Int,
	revision: Schema.Int,
	target: Schema.NullOr(
		Schema.Struct({
			id: Schema.String,
			label: Schema.String,
			groups: Schema.optionalKey(Schema.Array(Schema.String)),
			menu: Schema.optionalKey(Schema.Literals(['more', 'account'])),
			path: Schema.optionalKey(Schema.String),
			scope: Schema.optionalKey(Schema.Literal(true)),
			toolbar: Schema.optionalKey(Schema.String),
			panel: Schema.optionalKey(Schema.Literals(['envoys', 'connections']))
		})
	)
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
			if (language === 'zh') caption = `此链接打开「${SHELL_ZH[t.label] ?? t.label}」。`;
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
			const label = locale.toLowerCase().startsWith('zh') ? SHELL_ZH[t.label] ?? t.label : t.label;
			return namesLink(goal, label) && namesLink(last.caption, label);
		});
		const [link] = links;
		if (links.length === 1 && link && !append(link.id, link.label, new Set())) return null;
	}
	return steps;
}

/** Admit the whole reply before deciding whether a reachable destination needs separate consent. */
export function verifiedOutline(proposal: unknown, catalogue: readonly TourTarget[], locale: string, goal: string, page: string) {
	const empty = Array.isArray(proposal) && proposal.length === 0;
	if (!empty) {
		const steps = preflight(proposal, catalogue, locale, goal);
		if (!steps) return null;
		if (!unavailableShellGoal(goal, catalogue)) return { steps };
	}
	const alternative = alternativeDestination(catalogue, page);
	if (!alternative) return null;
	const steps = preflight([{ id: alternative.id, caption: alternative.label }], catalogue, locale);
	return steps ? { steps, alternative: alternative.label } : null;
}

/** Scoped to one active workspace release. Each async reveal must acknowledge under fresh grants. */
export class TourSessions {
	private readonly sessions = new Map<
		string,
		{
			owner: string;
			tab: string;
			steps: TourStep[];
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
			path,
			index: -1,
			revision: 0,
			pending: false,
			expires: now + 900_000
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
		const index =
			m.direction === 'ack' || m.direction === 'check'
				? s.index
				: s.index + (m.direction === 'next' ? 1 : -1);
		const step = s.steps[index];
		const target = step && catalogue.find((t) => t.id === step.id);
		if (!target || catalogue.filter((t) => t.id === target.id).length !== 1) return null;
		if (m.direction === 'check') return { index, revision: s.revision, target };
		s.path = target.path ?? s.path;
		s.index = index;
		s.revision++;
		s.pending = m.direction !== 'ack';
		return { index, revision: s.revision, target };
	}
}
