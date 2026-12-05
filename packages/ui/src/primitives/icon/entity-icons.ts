// Canonical entity→icon mapping. Every entity/concept in the Norbital
// system maps to exactly one icon. All icon consumers resolve through this
// registry — never hardcode icon strings directly.
//
// References may point to Iconify or a Fuselage concept's own icon (`concept:*`,
// `@norbital-ai/ui/brand`'s `ConceptIcon`). Render them through `IconWrapper`
// so product concepts never drift to a substitute glyph in another surface.

export const ENTITY_ICONS = {
	// ── Data types (Postgres column types) ──────────────────────────
	datatype: {
		bool: 'lucide:toggle-left',
		instant_range: 'lucide:calendar-range',
		enum: 'lucide:list',
		extension: 'lucide:puzzle',
		file: 'lucide:file-image',
		geolocation: 'lucide:map-pin',
		instant: 'lucide:clock',
		money: 'lucide:banknote',
		numeric: 'lucide:hash',
		range: 'lucide:sliders-horizontal',
		record_ref: 'lucide:link',
		relationship: 'lucide:table-2',
		team: 'lucide:users',
		text: 'lucide:text',
		user: 'lucide:user',
		uuid: 'lucide:key'
	},

	// ── System modules / features ───────────────────────────────────
	module: {
		accessControl: 'concept:policies',
		agents: 'concept:agents',
		applications: 'concept:apps',
		approvals: 'concept:approvals',
		automations: 'concept:automations',
		workspaceStudio: 'concept:studio',
		builtin: 'lucide:blocks',
		customApps: 'concept:apps',
		dataBrowser: 'concept:models',
		moduleStudio: 'concept:studio',
		permissions: 'concept:policies',
		tasks: 'lucide:list-todo'
	},

	// ── Common UI states ────────────────────────────────────────────
	state: {
		success: 'lucide:circle-check',
		error: 'lucide:circle-x',
		info: 'lucide:info',
		warning: 'lucide:triangle-alert',
		empty: 'lucide:package-open',
		loading: 'lucide:loader-circle'
	},

	// ── Shared UI / common entities ─────────────────────────────────
	ui: {
		add: 'lucide:plus',
		calendar: 'lucide:calendar',
		chart: 'lucide:chart-line',
		close: 'lucide:x',
		dashboard: 'lucide:layout-dashboard',
		delete: 'lucide:trash-2',
		document: 'lucide:file-text',
		edit: 'lucide:square-pen',
		externalLink: 'lucide:external-link',
		filter: 'lucide:filter',
		maximize: 'lucide:maximize-2',
		moreHorizontal: 'lucide:ellipsis',
		moreVertical: 'lucide:ellipsis-vertical',
		play: 'lucide:play',
		search: 'lucide:search',
		settings: 'lucide:settings',
		share: 'lucide:share-2',
		star: 'lucide:star',
		variable: 'lucide:braces'
	}
} as const;

type EntityCategory = keyof typeof ENTITY_ICONS;
export type EntityName = { [C in EntityCategory]: keyof (typeof ENTITY_ICONS)[C] }[EntityCategory];

export function resolveIcon(name: EntityName | (string & {})): string {
	for (const category of Object.values(ENTITY_ICONS)) {
		const icon = Object.entries(category).find(([key]) => key === name)?.[1];
		if (icon !== undefined) return icon;
	}
	return name;
}
