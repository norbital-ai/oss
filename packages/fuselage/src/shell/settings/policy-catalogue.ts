// Pure read-only Policy & Rate Limits catalogue projector for Settings -> Organization -> Policies
// and Norbius `describe_workspace('system')`. Policies and policy-bound rate limits remain 100%
// static in workspace source; this module projects `EngineManifest` plus runtime usage into
// `PolicySummary[]` with exact resolved limits (`workspace` vs `default` vs `platform`).
import { Option, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import { manifestAccess } from '../../engine/access/manifest-access.ts';
import type { EngineManifest, GrantData, LimitData } from '../../engine/manifest.ts';
import type {
	PolicyGrantView,
	PolicyLimitView,
	PolicySummary
} from '../../protocol/shell-schemas.ts';

/** Engine member defaults (`engine/access/authority.ts` `DEFAULTS`). */
export const MEMBER_RATE_DEFAULTS: readonly Omit<PolicyLimitView, 'source'>[] = [
	{ key: 'act', rate: '600/min', per: 'actor' },
	{ key: 'read', rate: '3000/min', per: 'actor' },
	{ key: 'upload', rate: '120/min', per: 'actor' },
	{ key: 'convert', rate: '30/min', per: 'actor' },
	{ key: 'agent', rate: '100/h', per: 'actor' }
];

/** Engine visitor defaults (`engine/access/authority.ts` `VISITOR_DEFAULTS`). */
export const VISITOR_RATE_DEFAULTS: readonly Omit<PolicyLimitView, 'source'>[] = [
	{ key: 'act', rate: '120/h', per: 'ip' },
	{ key: 'register', rate: '20/h', per: 'ip' },
	{ key: 'upload', rate: '20/h', per: 'ip' },
	{ key: 'read', rate: '600/min', per: 'ip' }
];

/** Fixed platform quota per `(automation, actor)` (`engine/callables/index.ts` `START_LIMIT`). */
export const START_RATE_LIMIT: PolicyLimitView = {
	key: 'start',
	rate: '30/min',
	per: 'actor',
	source: 'platform'
};

/** Fixed platform auth & sign-up anti-abuse walls (`engine/identity/session.ts`). */
export const PLATFORM_SECURITY_LIMITS: readonly PolicyLimitView[] = [
	{ key: 'session.send_code', rate: '5/h', per: 'subject', source: 'platform' },
	{ key: 'session.verify_code', rate: '20/h', per: 'subject', source: 'platform' },
	{ key: 'session.ip', rate: '60/h', per: 'ip', source: 'platform' },
	{ key: 'signup.sms', rate: '50/h', per: 'subject', source: 'platform' },
	{ key: 'signup.sms.ip', rate: '10/h', per: 'ip', source: 'platform' }
];

export type PolicyCatalogueUsage = {
	readonly teams: readonly {
		readonly id: string;
		readonly name: string;
		readonly policies: readonly string[];
	}[];
	readonly envoys: readonly {
		readonly id: string;
		readonly name: string;
		readonly policies: readonly string[];
	}[];
	readonly instances: readonly {
		readonly id: string;
		readonly name: string;
		readonly integration: string;
		readonly owner?: string | null | undefined;
		readonly configuration: Json;
	}[];
};

const McpPoliciesConfig = Schema.Struct({
	policies: Schema.Array(Schema.String)
});
const decodeMcpPolicies = Schema.decodeUnknownOption(McpPoliciesConfig);

const projectMoves = (
	manifest: EngineManifest,
	model: string,
	moves: NonNullable<GrantData['update']>['moves']
): NonNullable<PolicyGrantView['update']>['moves'] => {
	if (moves === undefined) return null;
	if (moves === 'all') {
		const entries = Object.entries(manifest.models[model]?.fields ?? {})
			.filter(([, field]) => field.kind === 'state')
			.map(([field]) => [field, 'all' as const] as const);
		return entries.length === 0 ? null : Object.fromEntries(entries);
	}
	const entries = Object.entries(moves).map(([field, edges]) => [field, [...edges]] as const);
	return entries.length === 0 ? null : Object.fromEntries(entries);
};

const projectGrant = (
	manifest: EngineManifest,
	model: string,
	grant: GrantData
): PolicyGrantView => ({
	model,
	queries: Object.entries(grant.queries ?? {})
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, query]) => {
			const scopes = query.scopes ?? {};
			return {
				name,
				scoped: Object.keys(scopes).length > 0,
				scopes,
				history: query.history === true
			};
		}),
	create:
		grant.create === undefined
			? null
			: {
					restricted_fields: grant.create.columns !== undefined,
					conditional: grant.create.where !== undefined,
					verdict: grant.create.verdict === true
				},
	update:
		grant.update === undefined
			? null
			: {
					restricted_fields: grant.update.columns !== undefined,
					conditional: grant.update.where !== undefined,
					verdict: grant.update.verdict === true,
					moves: projectMoves(manifest, model, grant.update.moves)
				},
	delete:
		grant.delete === undefined
			? null
			: {
					conditional: grant.delete.where !== undefined,
					verdict: grant.delete.verdict === true
				},
	erase: grant.erase !== undefined
});

const declaredLimitRules = (
	key: string,
	value: LimitData | readonly LimitData[],
	envoyOnly: boolean
): PolicyLimitView[] => {
	const one = (item: LimitData): PolicyLimitView => {
		const raw: {
			readonly key: string;
			readonly rate: string;
			readonly per: PolicyLimitView['per'];
		} =
			typeof item === 'string'
				? { key, rate: item, per: key.startsWith('envoys.') ? 'sender' : 'actor' }
				: { key, rate: item.rate, per: item.per };
		// `envoys.*` with `per: 'subject'` keys on the envoy instance (`envoys/index.ts:105`);
		// `agent` on an envoy-only policy keys on the envoy (`envoys/index.ts:109`).
		const per: PolicyLimitView['per'] =
			key.startsWith('envoys.') && raw.per === 'subject'
				? 'envoy'
				: key === 'agent' && envoyOnly && raw.per === 'actor'
					? 'envoy'
					: raw.per;
		return { key: raw.key, rate: raw.rate, per, source: 'workspace' };
	};
	return typeof value === 'string' || 'rate' in value ? [one(value)] : value.map(one);
};

/**
 * Pure projection of `EngineManifest` and runtime usage (`teams`, `envoys`, `instances`) into
 * sorted `PolicySummary[]`. Reflects `engine/access/authority.ts` defaults (`VISITOR_DEFAULTS` for
 * public apps & public kiosks, `DEFAULTS` for member kiosks & members), `envoys/index.ts` `per envoy`
 * bucketing (with no synthetic default for `envoys.receive`), and fixed platform `START_LIMIT`.
 */
export function policyCatalogue(
	manifest: EngineManifest,
	usage: PolicyCatalogueUsage
): PolicySummary[] {
	const mcpServersByPolicy = new Map<string, { id: string; name: string }[]>();
	for (const instance of usage.instances) {
		if (instance.integration !== 'mcp' || (instance.owner ?? null) !== null) continue;
		const parsed = decodeMcpPolicies(instance.configuration);
		if (Option.isNone(parsed)) continue;
		for (const policy of parsed.value.policies) {
			const list = mcpServersByPolicy.get(policy) ?? [];
			list.push({ id: instance.id, name: instance.name });
			mcpServersByPolicy.set(policy, list);
		}
	}

	const publicAppsByPolicy = new Map<string, string[]>();
	const publicKiosksByPolicy = new Map<string, string[]>();
	const memberKiosksByPolicy = new Map<string, string[]>();
	for (const [appName, app] of Object.entries(manifest.apps)) {
		if (app.shell === 'kiosk') {
			if (typeof app.audience === 'object' && app.audience !== null && 'public' in app.audience) {
				for (const policy of app.audience.public) {
					const list = publicKiosksByPolicy.get(policy) ?? [];
					list.push(appName);
					publicKiosksByPolicy.set(policy, list);
				}
			} else if ('policies' in app && Array.isArray(app.policies)) {
				for (const policy of app.policies) {
					const list = memberKiosksByPolicy.get(policy) ?? [];
					list.push(appName);
					memberKiosksByPolicy.set(policy, list);
				}
			}
		} else if (
			typeof app.audience === 'object' &&
			app.audience !== null &&
			'public' in app.audience
		) {
			for (const policy of app.audience.public) {
				const list = publicAppsByPolicy.get(policy) ?? [];
				list.push(appName);
				publicAppsByPolicy.set(policy, list);
			}
		}
	}

	const automationsByPolicy = new Map<string, string[]>();
	for (const [automationName, spec] of Object.entries(manifest.automations)) {
		for (const policy of spec.policies) {
			const list = automationsByPolicy.get(policy) ?? [];
			list.push(automationName);
			automationsByPolicy.set(policy, list);
		}
	}

	const signupPolicies = new Set(manifest.workspace.signup?.policies ?? []);
	const access = manifestAccess(manifest);

	return Object.entries(manifest.policies)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, spec]): PolicySummary => {
			const teams = usage.teams
				.filter((team) => team.policies.includes(name))
				.map(({ id, name: teamName }) => ({ id, name: teamName }))
				.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
			const envoys = usage.envoys
				.filter((envoy) => envoy.policies.includes(name))
				.map(({ id, name: envoyName }) => ({ id, name: envoyName }))
				.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
			const automations = [...new Set(automationsByPolicy.get(name) ?? [])].sort((a, b) =>
				a.localeCompare(b)
			);
			const public_apps = [...new Set(publicAppsByPolicy.get(name) ?? [])].sort((a, b) =>
				a.localeCompare(b)
			);
			const public_kiosks = [...new Set(publicKiosksByPolicy.get(name) ?? [])].sort((a, b) =>
				a.localeCompare(b)
			);
			const member_kiosks = [...new Set(memberKiosksByPolicy.get(name) ?? [])].sort((a, b) =>
				a.localeCompare(b)
			);
			const mcp_servers = (mcpServersByPolicy.get(name) ?? [])
				.slice()
				.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
			const signup = signupPolicies.has(name);
			const summary = access.policies[name];

			const isVisitorPolicy =
				spec.audience === 'visitor' || public_apps.length > 0 || public_kiosks.length > 0;
			const envoyOnly =
				envoys.length > 0 &&
				teams.length === 0 &&
				member_kiosks.length === 0 &&
				!signup &&
				!isVisitorPolicy;

			const declaredEntries = Object.entries(manifest.workspace.limits?.[name] ?? {});
			const declared: PolicyLimitView[] = declaredEntries.flatMap(([key, val]) =>
				declaredLimitRules(key, val, envoyOnly)
			);
			const defaults = isVisitorPolicy ? VISITOR_RATE_DEFAULTS : MEMBER_RATE_DEFAULTS;
			const inherited: PolicyLimitView[] = defaults
				.filter((rule) => !declared.some((entry) => entry.key === rule.key))
				.map((rule) => ({
					key: rule.key,
					rate: rule.rate,
					per: rule.key === 'agent' && envoyOnly ? 'envoy' : rule.per,
					source: 'default' as const
				}));
			const capAutomations = [...(summary?.automations ?? [])];
			const platformLimits: PolicyLimitView[] = capAutomations.length > 0 ? [START_RATE_LIMIT] : [];

			return {
				name,
				audience: spec.audience,
				extends: [...(spec.extends ?? [])],
				description: spec.description,
				grants: Object.entries(spec.grants)
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([model, grant]) => projectGrant(manifest, model, grant)),
				capabilities: {
					apps: Object.keys(summary?.apps ?? {}).sort(),
					automations: capAutomations,
					syncs: [...(summary?.syncs ?? [])],
					tools: [...(summary?.tools ?? [])],
					personal_connections: [...(summary?.personal_connections ?? [])]
				},
				limits: [...declared, ...inherited, ...platformLimits],
				has_custom_limits: declared.length > 0,
				used_by: {
					teams,
					envoys,
					automations,
					public_apps,
					public_kiosks,
					member_kiosks,
					mcp_servers,
					signup
				}
			};
		});
}
