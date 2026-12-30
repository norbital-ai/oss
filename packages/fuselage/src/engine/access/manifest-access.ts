// Pure <1ms static manifest access introspection (`manifestAccess(m)`):
// Computes immediately from compiled `EngineManifest` both:
//   1. `policies`: everything each policy can access (apps/pages, kiosks, models/queries/lent queries/writes/moves,
//      automations, syncs, tools, personal connections, limits, extends closure).
//   2. `surfaces`: every policy reaching each app page, kiosk, representation, automation, sync, and model verb.
import type { EngineManifest, GrantData } from '../manifest.ts';
import type { PolicyAudience } from '../../decl/policy-types.ts';
import { appPageAdmits, resolvePolicyExtends } from './authority.kernel.ts';
import { narrowerThan } from './authority.ts';

/** Summary of one policy's effective read, write, history, and state-move access to a single model. */
export type PolicyModelAccess = {
	readonly model: string;
	readonly queries: readonly string[];
	readonly lent_queries: readonly string[];
	readonly history_queries: readonly string[];
	readonly create: boolean;
	readonly update: boolean;
	readonly delete: boolean;
	readonly erase: boolean;
	readonly moves: Readonly<Record<string, 'all' | readonly string[]>>;
};

/** Complete static projection of everything one declared policy can open, read, write, start, or connect. */
export type PolicyAccessSummary = {
	readonly name: string;
	readonly audience: PolicyAudience;
	readonly description: string;
	readonly extends: readonly string[];
	readonly effective_policies: readonly string[];
	readonly apps: Readonly<Record<string, readonly string[]>>;
	readonly launchable_kiosks: readonly string[];
	readonly executed_kiosks: readonly string[];
	readonly models: readonly PolicyModelAccess[];
	readonly automations: readonly string[];
	readonly syncs: readonly string[];
	readonly tools: readonly string[];
	readonly personal_connections: readonly string[];
};

/** Reverse index listing every policy admitted to each app page, kiosk, automation, sync, and record representation. */
export type SurfaceAccessMatrix = {
	readonly pages: Readonly<Record<string, readonly string[] | 'admin'>>;
	readonly kiosks: Readonly<
		Record<string, { readonly policies: readonly string[]; readonly launchers: readonly string[] }>
	>;
	readonly automations: Readonly<
		Record<string, { readonly policies: readonly string[]; readonly starters: readonly string[] }>
	>;
	readonly syncs: Readonly<
		Record<string, { readonly policies: readonly string[]; readonly starters: readonly string[] }>
	>;
	readonly representations: Readonly<Record<string, readonly string[]>>;
};

/** Bidirectional static access index (`policies` and `surfaces`) computed directly from an `EngineManifest`. */
export type ManifestAccess = {
	readonly policies: Readonly<Record<string, PolicyAccessSummary>>;
	readonly surfaces: SurfaceAccessMatrix;
};

const mergeMoves = (
	acc: Record<string, 'all' | readonly string[]>,
	incoming: NonNullable<GrantData['update']>['moves'],
	stateFields: readonly string[]
) => {
	if (incoming === undefined) return;
	if (incoming === 'all') {
		for (const f of stateFields) acc[f] = 'all';
		return;
	}
	for (const [f, edges] of Object.entries(incoming)) {
		if (acc[f] === 'all') continue;
		acc[f] = [...new Set([...(acc[f] ?? []), ...edges])];
	}
};

/** Computes complete bidirectional static access summaries from a compiled `EngineManifest`. */
export function manifestAccess(m: EngineManifest): ManifestAccess {
	const policies: Record<string, PolicyAccessSummary> = {};
	const policyNames = Object.keys(m.policies).sort();

	for (const name of policyNames) {
		const spec = m.policies[name];
		if (spec === undefined) continue;
		const effective = resolvePolicyExtends([name], m.policies);
		const heldSet = new Set([name]);

		// Apps & pages (direct admission)
		const apps: Record<string, string[]> = {};
		const launchableKiosks: string[] = [];
		const executedKiosks: string[] = [];
		for (const [appName, app] of Object.entries(m.apps).sort(([a], [b]) => a.localeCompare(b))) {
			if (app.shell === 'kiosk') {
				if (typeof app.audience === 'object' && app.audience !== null && 'public' in app.audience) {
					if (app.audience.public.includes(name)) executedKiosks.push(appName);
				} else {
					if (Array.isArray(app.policies) && app.policies.includes(name))
						executedKiosks.push(appName);
					if ((app.launchers ?? []).includes(name)) launchableKiosks.push(appName);
				}
				continue;
			}
			const openPages = Object.keys(app.pages).filter((pg) =>
				appPageAdmits(app, pg, heldSet, false)
			);
			if (openPages.length > 0) apps[appName] = openPages;
		}

		// Models (inherited via extends + narrowerThan lending)
		const byModel = new Map<
			string,
			{
				queries: Set<string>;
				history: Set<string>;
				create: boolean;
				update: boolean;
				delete: boolean;
				erase: boolean;
				moves: Record<string, 'all' | readonly string[]>;
			}
		>();
		const tools = new Set<string>();
		for (const effName of effective) {
			const effSpec = m.policies[effName];
			if (effSpec === undefined) continue;
			for (const tool of effSpec.tools ?? []) tools.add(tool);
			for (const [model, g] of Object.entries(effSpec.grants)) {
				let entry = byModel.get(model);
				if (entry === undefined) {
					entry = {
						queries: new Set(),
						history: new Set(),
						create: false,
						update: false,
						delete: false,
						erase: false,
						moves: {}
					};
					byModel.set(model, entry);
				}
				for (const [q, rg] of Object.entries(g.queries ?? {})) {
					entry.queries.add(q);
					if (rg.history === true) entry.history.add(q);
				}
				if (g.create !== undefined) entry.create = true;
				if (g.update !== undefined) {
					entry.update = true;
					const stateFields = Object.entries(m.models[model]?.fields ?? {})
						.filter(([, f]) => f.kind === 'state')
						.map(([k]) => k);
					mergeMoves(entry.moves, g.update.moves, stateFields);
				}
				if (g.delete !== undefined) entry.delete = true;
				if (g.erase !== undefined) entry.erase = true;
			}
		}

		const models: PolicyModelAccess[] = [...byModel.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([model, entry]) => {
				const lent = new Set<string>();
				const narrowMap = narrowerThan(m, model);
				for (const q of entry.queries) {
					for (const n of narrowMap.get(q) ?? []) {
						if (!entry.queries.has(n)) lent.add(n);
					}
				}
				return {
					model,
					queries: [...entry.queries].sort(),
					lent_queries: [...lent].sort(),
					history_queries: [...entry.history].sort(),
					create: entry.create,
					update: entry.update,
					delete: entry.delete,
					erase: entry.erase,
					moves: entry.moves
				};
			});

		// Automations, syncs, personal connections (direct admission)
		const automations = Object.entries(m.automations)
			.filter(([, a]) => {
				const starters: readonly string[] = a.starters ?? [];
				return starters.includes(name);
			})
			.map(([k]) => k)
			.sort();
		const syncs: string[] = [];
		for (const [model, exp] of Object.entries(m.exposures)) {
			for (const [syncName, s] of Object.entries(exp.syncs ?? {})) {
				if ((s.starters ?? []).includes(name)) syncs.push(`${model}.${syncName}`);
			}
		}
		syncs.sort();
		const personalConnections = new Set<string>();
		if (spec.audience === 'member') {
			for (const [intName, intSpec] of Object.entries(m.integrations)) {
				const intPolicies: readonly string[] = intSpec.policies ?? [];
				if (intSpec.scope === 'personal' && intPolicies.includes(name))
					personalConnections.add(intName);
			}
			for (const entry of m.workspace.personal_connections ?? []) {
				if (entry.policies.includes(name)) personalConnections.add(entry.type);
			}
		}

		policies[name] = {
			name,
			audience: spec.audience,
			description: spec.description,
			extends: spec.extends ?? [],
			effective_policies: effective,
			apps,
			launchable_kiosks: launchableKiosks,
			executed_kiosks: executedKiosks,
			models,
			automations,
			syncs,
			tools: [...tools].sort(),
			personal_connections: [...personalConnections].sort()
		};
	}

	// Surface reverse matrix
	const pages: Record<string, readonly string[] | 'admin'> = {};
	const kiosks: Record<
		string,
		{ readonly policies: readonly string[]; readonly launchers: readonly string[] }
	> = {};
	for (const [appName, app] of Object.entries(m.apps).sort(([a], [b]) => a.localeCompare(b))) {
		if (app.shell === 'kiosk') {
			const pols =
				typeof app.audience === 'object' && app.audience !== null && 'public' in app.audience
					? app.audience.public
					: Array.isArray(app.policies)
						? app.policies
						: [];
			kiosks[appName] = { policies: [...pols], launchers: [...(app.launchers ?? [])] };
			continue;
		}
		for (const [pg, pgSpec] of Object.entries(app.pages)) {
			const key = `${appName}/${pg}`;
			if (
				pgSpec.policies === 'admin' ||
				(pgSpec.policies === undefined && app.policies === 'admin')
			) {
				pages[key] = 'admin';
			} else {
				pages[key] = policyNames.filter((p) => appPageAdmits(app, pg, new Set([p]), false));
			}
		}
	}
	const automations: Record<
		string,
		{ readonly policies: readonly string[]; readonly starters: readonly string[] }
	> = {};
	for (const [autoName, a] of Object.entries(m.automations).sort(([x], [y]) =>
		x.localeCompare(y)
	)) {
		automations[autoName] = { policies: [...a.policies], starters: [...(a.starters ?? [])] };
	}
	const syncs: Record<
		string,
		{ readonly policies: readonly string[]; readonly starters: readonly string[] }
	> = {};
	for (const [model, exp] of Object.entries(m.exposures)) {
		for (const [syncName, s] of Object.entries(exp.syncs ?? {})) {
			syncs[`${model}.${syncName}`] = {
				policies: [...(s.policies ?? [])],
				starters: [...(s.starters ?? [])]
			};
		}
	}
	const representations: Record<string, readonly string[]> = {};
	for (const model of Object.keys(m.exposures).sort()) {
		representations[model] = policyNames.filter((p) => {
			const summary = policies[p];
			if (summary === undefined || summary.audience === 'system') return false;
			return summary.models.some(
				(ma) => ma.model === model && (ma.queries.length > 0 || ma.create)
			);
		});
	}

	return {
		policies,
		surfaces: { pages, kiosks, automations, syncs, representations }
	};
}
