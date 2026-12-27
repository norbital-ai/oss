import { membershipModels, membershipWriter } from '../identity/teams.ts';
// Policies → Authority: held grants union into arms per named query and path, write arms carry the
// columns they admit per write path and whether a `check` judges them, and an administrator (or a platform run) bypasses
// authored policy. A grant names queries and filters their rows; it never changes a query's fields. Plus what a write
// and a read consult of it: `moves` and the read scope; the write judge itself is `write/act.ts`'s.
import { Effect, Record as EffectRecord, Result } from 'effect';
import type { Json } from '../../decl/values.ts';
import type { Arm, Authority, DeleteArm, EngineActor, EraseArm, LimitRule, WriteArm } from '../contracts.ts';
import {
	layered,
	layers,
	type EngineManifest,
	type GrantData,
	type LimitData,
	type ReadGrantData
} from '../manifest.ts';
import { DEFAULT_QUERY, SYSTEM_COLUMN_SET, type Pred, type Var } from '@norbital-ai/store';
import { SYSTEM } from '../../system/index.ts';
import { compile_var, evaluate_var, type ActorVars } from '@norbital-ai/store/vars';
import { acting_member } from './actor.ts';
import { or, toPred, TRUE } from './pred.ts';
import { FuselageError } from '../../protocol/errors.ts';

/** Whom an Authority is compiled for: resolved by `identity/actor`. */
export type Holder = {
	actor: EngineActor;
	policies: readonly string[];
	/** Bypasses grants, `moves` and approval flows; preserves checks, edges, `edit` and write callbacks. */
	admin: boolean;
	/** A platform run: the workspace's own work, unscoped like an admin but never an administrator. */
	platform?: boolean;
	teamTree?: readonly string[];
	/** Whether the workspace permits internal staff members to connect personal MCP servers (`AgentSettings.personal_mcp`). */
	personalMcp?: boolean;
};

const WRITES = ['create', 'update'] as const;
/** Protected identity lifecycle writes use native verbs; sys_user separately exposes own name and preferences. */
const IDENTITY = ['sys_user', 'sys_invitation', 'sys_api_key'] as const;
const isIdentity = (c: string) => IDENTITY.some((i) => i === c);
const KERNEL = '$directory';
/** The synthetic policy tag for `capabilities.personal_connections`: own-row access on allowed personal integrations. */
export const PERSONAL_CONNECTIONS = '$personal_connections';
/** The `sys_user` query the kernel directory grants: id and name. */
const DIRECTORY_QUERY = 'directory';

type Mutable = {
	read: { [query: string]: { [path: string]: Arm[] } };
	create: WriteArm[];
	update: WriteArm[];
	delete: DeleteArm[];
	erase: EraseArm[];
	moves: { [field: string]: 'all' | readonly string[] };
};
const emptyModel = (): Mutable => ({
	read: {},
	create: [],
	update: [],
	delete: [],
	erase: [],
	moves: {}
});

/** The queries `c` declares: `default` and each named one, in declaration order. */
export const queriesOf = (m: EngineManifest, c: string): readonly string[] =>
	Object.keys(layered(m).exposures[c]?.queries ?? {});
/** The read paths `c`'s query `query` declares (its root first), each with the model behind it. */
const pathsOf = (
	m: EngineManifest,
	c: string,
	query: string
): readonly (readonly [string, string])[] => {
	const spec = layered(m).exposures[c];
	const read = spec?.queries[query] ?? {};
	const declared = Object.entries(layers(m)[c] ?? {}).filter(([path]) => Object.hasOwn(read, path));
	return declared.length === 0 ? [[c, c]] : declared;
};
/**
 * One policy's read arms of a query. The root scope also applies to history when this policy grants it.
 */
const readArms = Effect.fnUntraced(function* (
	m: EngineManifest,
	c: string,
	query: string,
	policy: string,
	read: ReadGrantData
): Effect.fn.Return<{ readonly [path: string]: Arm }, FuselageError> {
	const out: { [path: string]: Arm } = {};
	for (const [path, model] of pathsOf(m, c, query)) {
		const scope = read.scopes?.[path];
		out[path] = {
			policy,
			where: scope === undefined ? TRUE : yield* toPred(m, model, scope, true),
			...(path === c && read.history === true ? { history: true } : {})
		};
	}
	return out;
});
const narrowed = new WeakMap<EngineManifest, Map<string, ReadonlyMap<string, readonly string[]>>>();
/**
 * By query of `c`, the others that show nothing it does not: each of their paths is one of its own, with no field more.
 * Whoever holds a query may read these too, of the same rows: they are that query with something left out.
 */
export const narrowerThan = (m: EngineManifest, c: string): ReadonlyMap<string, readonly string[]> => {
	const known = narrowed.get(m) ?? new Map<string, ReadonlyMap<string, readonly string[]>>();
	narrowed.set(m, known);
	const made = known.get(c);
	if (made !== undefined) return made;
	const shows = new Map(queriesOf(m, c).map((name) => [name, new Map(pathsOf(m, c, name).map(([path, model]) => [path, new Set(exposed(m, c, path, model, name))]))]));
	const out = new Map([...shows].map(([held, wide]): [string, readonly string[]] => [
		held,
		[...shows].flatMap(([name, paths]) =>
			name !== held && [...paths].every(([path, fields]) => {
				const more = wide.get(path);
				return more !== undefined && [...fields].every((field) => more.has(field) || SYSTEM_COLUMN_SET.has(field));
			}) ? [name] : []
		)
	]));
	known.set(c, out);
	return out;
};
type Reads = { readonly [query: string]: { readonly [path: string]: readonly Arm[] } };
/** What `read` grants, and of the same rows each query narrower than one it grants and not granted itself (`Arm.lent`). */
const withNarrower = (m: EngineManifest, c: string, read: Reads): Reads => {
	const narrower = narrowerThan(m, c),
		out: { [query: string]: { [path: string]: readonly Arm[] } } = { ...read };
	for (const [held, arms] of Object.entries(read))
		for (const name of narrower.get(held) ?? []) {
			if (Object.hasOwn(read, name)) continue;
			const at = (out[name] ??= {});
			for (const [path] of pathsOf(m, c, name))
				at[path] = [...(at[path] ?? []), ...(arms[path] ?? []).map((arm): Arm => ({ ...arm, lent: true }))];
		}
	return out;
};
/** The policy name of the read an open approval request grants its approvers. */
export const APPROVAL = '$approval';
/**
 * `base` plus what an open approval request grants whoever may decide it: the `default` query of each record it
 * holds, and those narrower, read only. One more arm in the union a read is; the member's own grants stand beside it. Its key names the
 * held set, so nothing remembered for another set answers for this one.
 */
export const withHeld = Effect.fnUntraced(function* (
	m: EngineManifest,
	base: Authority,
	held: readonly { readonly collection: string; readonly id: string }[]
): Effect.fn.Return<Authority, FuselageError> {
	if (base.admin || held.length === 0) return base;
	const ids = new Map<string, string[]>();
	for (const { collection, id } of held) ids.set(collection, [...(ids.get(collection) ?? []), id]);
	const models: { [model: string]: Authority['models'][string] } = { ...base.models };
	for (const [c, of] of ids) {
		if (!queriesOf(m, c).includes(DEFAULT_QUERY)) continue;
		const arms = yield* readArms(m, c, DEFAULT_QUERY, APPROVAL, { scopes: { [c]: { id: { in: of } } } });
		const was = models[c] ?? emptyModel();
		const lent = withNarrower(m, c, { [DEFAULT_QUERY]: EffectRecord.map(arms, (arm) => [arm]) });
		const read: { [query: string]: { readonly [path: string]: readonly Arm[] } } = { ...was.read };
		for (const [name, paths] of Object.entries(lent))
			read[name] = { ...read[name], ...EffectRecord.map(paths, (more, path) => [...(read[name]?.[path] ?? []), ...more]) };
		models[c] = { ...was, read };
	}
	const set = held.map(({ collection, id }) => `${collection}:${id}`).sort().join(',');
	return { ...base, key: `${base.key}+held:${set}`, models };
});
/** A create or update arm: the columns it admits per write path (default: every column `c` declares), optional `where`/`refuse` and its `check`. */
const writeArm = Effect.fnUntraced(function* (
	m: EngineManifest,
	c: string,
	op: (typeof WRITES)[number],
	policy: string,
	g: GrantData[(typeof WRITES)[number]]
): Effect.fn.Return<WriteArm | undefined, FuselageError> {
	if (g === undefined) return undefined;
	const declared = layered(m).exposures[c]?.[op]?.columns ?? {};
	return {
		policy,
		columns: g.columns ?? declared,
		...(g.where === undefined ? {} : { where: yield* toPred(m, c, g.where) }),
		...(g.refuse === undefined ? {} : { refuse: g.refuse }),
		check: g.verdict === true
	};
});

/** The fields `root`'s query `query` exposes at `path`, its FKs included. */
export function exposed(
	m: EngineManifest,
	root: string,
	path: string,
	model: string,
	query: string = DEFAULT_QUERY
): readonly string[] {
	const all = layered(m);
	const spec = all.exposures[root];
	const f = spec?.queries[query]?.[path]?.fields;
	const fks = Object.keys(all.relationships)
		.filter((k) => k.slice(0, k.indexOf('.')) === model)
		.map((k) => k.slice(k.indexOf('.') + 1));
	// a system row's `revision`, `created_at` and the like are its own fields, read as every row's system columns are
	const sys = Object.hasOwn(SYSTEM.models, model);
	const own = [
		...Object.keys(all.models[model]?.fields ?? {}),
		...Object.keys(all.models[model]?.computed ?? {}),
		...fks
	].filter((x) => !sys || !SYSTEM_COLUMN_SET.has(x));
	return f === undefined || f === 'all' ? own : f;
}

/**
 * The kernel directory grant: staff read staff, externals read themselves and their party, each as
 * `sys_user`'s `directory` query (id, name).
 */
function directory(actor: EngineActor): Arm | undefined {
	if (actor.kind !== 'member') return undefined;
	const self: Pred = {
		t: 'cmp',
		field: 'id',
		op: 'eq',
		arg: { _tag: 'Var', text: 'actor.id' }
	};
	return {
		policy: KERNEL,
		where: actor.external
			? or([
					self,
					{
						t: 'cmp',
						field: 'party_id',
						op: 'eq',
						arg: { _tag: 'Var', text: 'actor.party' }
					}
				])
			: { t: 'cmp', field: 'kind', op: 'eq', arg: { _tag: 'Lit', value: 'staff' } }
	};
}

// ── limits ──
const DEFAULTS: readonly LimitRule[] = [
	{ key: 'act', rate: '600/min', per: 'actor' },
	{ key: 'read', rate: '3000/min', per: 'actor' },
	{ key: 'upload', rate: '120/min', per: 'actor' },
	{ key: 'convert', rate: '30/min', per: 'actor' },
	{ key: 'agent', rate: '100/h', per: 'actor' }
];
// a visitor's limits all count per IP, anonymous user or not; `register` is the per-IP ceiling on minting anonymous users
const VISITOR_DEFAULTS: readonly LimitRule[] = [
	{ key: 'act', rate: '120/h', per: 'ip' },
	{ key: 'register', rate: '20/h', per: 'ip' },
	{ key: 'upload', rate: '20/h', per: 'ip' },
	{ key: 'read', rate: '600/min', per: 'ip' }
];
function limitRules(key: string, v: LimitData | readonly LimitData[]): LimitRule[] {
	const one = (x: LimitData): LimitRule =>
		typeof x === 'string'
			? { key, rate: x, per: key.startsWith('envoys.') ? 'sender' : 'actor' }
			: { key, ...x };
	return typeof v === 'string' || 'rate' in v ? [one(v)] : v.map(one);
}

/** Compiles once per `key`; the caller caches by that key. */
export const compile_authority = Effect.fn('Fuselage.compile_authority')(function* (
	m: EngineManifest,
	holder: Holder,
	key: string
): Effect.fn.Return<Authority, FuselageError> {
	const bypass = holder.admin || holder.platform === true;
	const protectedMembership = ['sys_team', ...(membershipWriter(holder.actor, holder.admin) ? [] : membershipModels(m.workspace))];
	const policySpecs = holder.policies.flatMap((name) => {
		const spec = Object.hasOwn(m.policies, name) ? m.policies[name] : undefined;
		return spec === undefined ? [] : [{ name, spec }];
	}); // an unknown policy confers nothing
	const policies = policySpecs.map(({ name }) => name);
	const cols: { [c: string]: Mutable } = {};
	const col = (c: string) => (cols[c] ??= emptyModel());
	const addRead = (c: string, query: string, arms: { readonly [path: string]: Arm }) => {
		const at = (col(c).read[query] ??= {});
		for (const [path, arm] of Object.entries(arms)) (at[path] ??= []).push(arm);
	};
	if (bypass) {
		// an admin manages the integration instances too; identity is the admin verbs'
		const all = layered(m).exposures;
		for (const c of [
			...Object.keys(m.exposures),
			...(holder.admin ? [...IDENTITY, 'sys_integration', 'sys_workspace', 'sys_team'] : [])
		]) {
			const a = col(c),
				open: Arm = { policy: '$admin', where: TRUE };
			for (const query of queriesOf(m, c))
				addRead(c, query, yield* readArms(m, c, query, open.policy, { history: true }));
			if (!isIdentity(c)) {
				for (const op of WRITES)
					a[op].push({ policy: '$admin', columns: all[c]?.[op]?.columns ?? {}, check: false });
				a.delete.push({ policy: '$admin', check: false });
			}
			for (const [f, k] of Object.entries(m.models[c]?.fields ?? {}))
				if (k.kind === 'state') a.moves[f] = 'all';
		}
	} else {
		for (const { name: p, spec } of policySpecs)
			for (const [c, g] of Object.entries(spec.grants)) {
				const a = col(c);
				for (const [query, read] of Object.entries(g.queries ?? {}))
					addRead(c, query, yield* readArms(m, c, query, p, read));
				// Supplementary identity grants are written by a guarded automation or a native administrator.
				if (protectedMembership.includes(c)) continue;
				for (const op of WRITES) {
					const w = yield* writeArm(m, c, op, p, g[op]);
					if (w) a[op].push(w);
				}
				if (g.delete !== undefined)
					a.delete.push({
						policy: p,
						...(g.delete.where === undefined ? {} : { where: yield* toPred(m, c, g.delete.where) }),
						...(g.delete.refuse === undefined ? {} : { refuse: g.delete.refuse }),
						check: g.delete.verdict === true
					});
				// an administrator erases unscoped; a platform run never erases
				if (g.erase !== undefined) a.erase.push({ policy: p });
				const moves = g.update?.moves;
				if (moves === 'all')
					for (const [f, k] of Object.entries(m.models[c]?.fields ?? {})) {
						if (k.kind === 'state') a.moves[f] = 'all';
					}
				else
					for (const [f, edges] of Object.entries(moves ?? {})) {
						const had = a.moves[f];
						a.moves[f] = had === 'all' ? 'all' : [...new Set([...(had ?? []), ...edges])];
					}
			}
		const kernel = directory(holder.actor);
		if (kernel !== undefined)
			addRead(
				'sys_user',
				DIRECTORY_QUERY,
				Object.fromEntries(
					pathsOf(m, 'sys_user', DIRECTORY_QUERY).map(([path]) => [
						path,
						path === 'sys_user' ? kernel : { policy: KERNEL, where: TRUE }
					])
				)
			);
	}
	// Staff read the teams: a verdict names the teams that hold a policy as a flow's approvers. A run reads them by a grant.
	if (!bypass && holder.actor.kind === 'member' && !holder.actor.external)
		addRead('sys_team', DEFAULT_QUERY, yield* readArms(m, 'sys_team', DEFAULT_QUERY, KERNEL, {}));
	// The same generated update as any record: the matching personal read arm scopes a
	// member's write to their own row, without lending directory or access-control fields.
	if (holder.actor.kind === 'member') {
		const personal = '$personal';
		addRead('sys_user', 'personal', {
			sys_user: {
				policy: personal,
				where: { t: 'cmp', field: 'id', op: 'eq', arg: { _tag: 'Var', text: 'actor.id' } }
			}
		});
		col('sys_user').update.push({
			policy: personal,
			columns: { sys_user: ['name', 'preferences', 'time_zone'] },
			check: false
		});
		addRead('sys_workspace', 'default', { sys_workspace: { policy: KERNEL, where: TRUE } });
	}
	const caps = {
		apps: new Set<string>(),
		syncs: new Set<string>(),
		tools: new Set<string>(),
		personal_connections: new Set<string>()
	};
	const automations = new Set<string>();
	const declared: LimitRule[] = [];
	for (const { name: policyName, spec } of policySpecs) {
		for (const k of ['apps', 'syncs', 'tools', 'personal_connections'] as const)
			for (const x of spec.capabilities?.[k] ?? []) caps[k].add(x);
		// a visitor holds only the calls its public policies name: never a job, a run or its result
		for (const x of spec.capabilities?.automations ?? [])
			if (holder.actor.kind !== 'visitor' || m.automations[x]?.mode === 'call') automations.add(x);
		for (const [k, v] of Object.entries(m.workspace.limits?.[policyName] ?? {}))
			declared.push(...limitRules(k, v));
	}
	if (holder.personalMcp === true && holder.actor.kind === 'member' && !holder.actor.external) {
		caps.personal_connections.add('personal_mcp');
	}
	// Personal connections capability compiles into native own-row sys_integration grants (member-only, never envoy/external).
	if (
		!bypass &&
		holder.actor.kind === 'member' &&
		!holder.actor.external &&
		caps.personal_connections.size > 0
	) {
		const allowed = [...caps.personal_connections];
		addRead('sys_integration', DEFAULT_QUERY, {
			sys_integration: {
				policy: PERSONAL_CONNECTIONS,
				where: {
					t: 'and',
					of: [
						{ t: 'cmp', field: 'owner', op: 'eq', arg: { _tag: 'Var', text: 'actor.id' } },
						{ t: 'in', field: 'integration', negated: false, args: allowed }
					]
				}
			}
		});
		const sysInt = col('sys_integration');
		sysInt.create.push({
			policy: PERSONAL_CONNECTIONS,
			columns: { sys_integration: ['integration', 'name', 'owner', 'configuration', 'listen', 'classifier'] },
			check: false
		});
		sysInt.update.push({
			policy: PERSONAL_CONNECTIONS,
			columns: { sys_integration: ['name', 'active', 'configuration', 'import_start', 'listen', 'classifier'] },
			check: false
		});
		sysInt.delete.push({ policy: PERSONAL_CONNECTIONS, check: false });
	}
	const defaults = holder.actor.kind === 'visitor' ? VISITOR_DEFAULTS : DEFAULTS;
	const limits = [...declared, ...defaults.filter((d) => !declared.some((x) => x.key === d.key))];
	const models = bypass ? cols : EffectRecord.map(cols, (model, c) => ({ ...model, read: withNarrower(m, c, model.read) }));
	const list = <T>(s: Set<T>) => [...s];
	return {
		key,
		actor: holder.actor,
		admin: holder.admin,
		policies,
		models,
		automations: bypass ? Object.keys(m.automations) : list(automations),
		capabilities: {
			apps: list(caps.apps),
			syncs: list(caps.syncs),
			tools: list(caps.tools),
			personal_connections:
				holder.actor.kind === 'member' && !holder.actor.external
					? list(caps.personal_connections)
					: []
		},
		limits,
		teamTree: holder.teamTree ?? []
	};
});

/** A generated write moves a state only along an edge its grant lists (`'all'`: every declared edge). */
export function admitMove(
	auth: Authority,
	model: string,
	field: string,
	from: string,
	to: string
): boolean {
	if (auth.admin || from === to) return true;
	const moves = auth.models[model]?.moves[field];
	return moves === 'all' || (moves ?? []).includes(`${from}->${to}`);
}

/** A caller's arms of `model`'s query `query` at `path` (default: the root); `undefined` = that query is not granted. */
export function grantedArms(
	auth: Authority,
	model: string,
	query: string = DEFAULT_QUERY,
	path: string = model
): readonly Arm[] | undefined {
	const arms = auth.models[model]?.read[query]?.[path];
	return arms === undefined || arms.length === 0 ? undefined : arms;
}
/** Read predicates at a root's layer: one named query, or every granted query when omitted. Admins are unscoped. */
export function readPredicates(
	authority: Authority,
	path: string,
	query?: string
): readonly Pred[] | undefined {
	if (authority.admin) return undefined;
	const dot = path.indexOf('.');
	const grants = authority.models[dot < 0 ? path : path.slice(0, dot)]?.read ?? {};
	const arms = query === undefined
		? Object.values(grants).flatMap((paths) => paths[path] ?? [])
		: grants[query]?.[path] ?? [];
	return arms.map((arm) => arm.where);
}
/**
 * The rows an `update`, `delete` or `erase` may target: the `default` query root scope of each policy granting that verb, never
 * another query's (a public card query does not widen what its holder's write grant reaches). A granting policy that
 * reads no `default` query of the model (a device reading only its own named query) reaches its own queries' root
 * scopes, never another policy's. `undefined` for an admin.
 */
export function writePredicates(
	authority: Authority,
	model: string,
	verb: 'update' | 'delete' | 'erase'
): readonly Pred[] | undefined {
	if (authority.admin) return undefined;
	const grants = authority.models[model];
	const policies = new Set((grants?.[verb] ?? []).map((arm) => arm.policy));
	const own = (query: string) =>
		(grants?.read[query]?.[model] ?? []).filter((arm) => arm.lent !== true && policies.has(arm.policy));
	const scoped = new Set(own(DEFAULT_QUERY).map((arm) => arm.policy));
	return Object.keys(grants?.read ?? {})
		.flatMap((query) =>
			own(query).filter((arm) => query === DEFAULT_QUERY || !scoped.has(arm.policy))
		)
		.map((arm) => arm.where);
}
/** Whether a policy grants the query itself, not one wider than it: what the generic views choose among. */
const grantsItself = (auth: Authority, model: string, query: string): boolean =>
	grantedArms(auth, model, query)?.some((arm) => arm.lent !== true) === true;
/** Whether the caller reads any query of `model`. */
export const readsAny = (auth: Authority, model: string): boolean => {
	const predicates = readPredicates(auth, model);
	return predicates === undefined || predicates.length > 0;
};
/**
 * The query a caller's generic views read `model` as: `default` when granted, else the first named query it holds in
 * declaration order; `undefined` when it reads none.
 */
export function viewQuery(m: EngineManifest, auth: Authority, model: string): string | undefined {
	if (auth.admin) return DEFAULT_QUERY;
	return queriesOf(m, model).find((name) => grantsItself(auth, model, name));
}
/**
 * The queries a caller's record views try one row of `model` through, in order: its view query first, then every other
 * query it holds. A row only a broader policy's named query grants (a crew's board beside the member's own rows in
 * `default`) opens in that query.
 */
export function recordQueries(m: EngineManifest, auth: Authority, model: string): readonly string[] {
	if (auth.admin) return [DEFAULT_QUERY];
	return queriesOf(m, model).filter((name) => grantsItself(auth, model, name));
}

/** The root arms whose query grant includes history. */
export const historyArms = (authority: Authority, model: string, query: string) =>
	grantedArms(authority, model, query)?.filter((arm) => arm.history === true) ?? [];

export const writable_columns = (
	authority: Authority,
	model: string,
	verb: 'create' | 'update'
): ReadonlySet<string> | 'all' => {
	if (authority.admin) return 'all';
	return new Set(
		(authority.models[model]?.[verb] ?? []).flatMap((arm) => arm.columns[model] ?? [])
	);
};
/** What the actor variables read off an authority. */
export function actorVarsOf(authority: Authority): ActorVars {
	// the system identity (an automation run) names no person: its `actor.*` operands match nothing
	const actor = authority.actor;
	const member = acting_member(actor);
	return {
		id: member?.id ?? (actor.kind === 'visitor' && actor.anonymous === true ? actor.visitor : null),
		email: member?.email ?? null,
		phone: member?.phone ?? null,
		party: member?.party?.id ?? null,
		visitor: actor.kind === 'visitor' ? actor.visitor : null,
		instance:
			actor.kind === 'envoy'
				? actor.instance
				: actor.kind === 'system' && 'instance' in actor.by
					? actor.by.instance
					: null,
		teams: member === null ? [] : member.teams,
		team_tree: authority.teamTree
	};
}
/** Actor variables have one interpretation across SQL, live evaluation and write admission. */
export const operand_value = (operand: Var, authority: Authority): Result.Result<Json, FuselageError> => {
	const c = compile_var(operand.text);
	if ('error' in c) return Result.fail(FuselageError.make('invalid', 'decode', c.error));
	return Result.succeed(evaluate_var(c, { actor: actorVarsOf(authority) }));
};

/**
 * A model a read-only remote sync owns (a sync with `read` and no `write`): its rows come from that sync, so
 * every other writer, administrators included, changes only its local fields (`update` columns outside `create`, which
 * only the sync writes) and never creates or deletes one. A read+write sync leaves the fields editable (each edit reaches the outbox).
 */
export function sync_owned(
	m: EngineManifest,
	model: string
): { readonly sync: string; readonly local: readonly string[] } | undefined {
	const spec = m.exposures[model];
	for (const [name, s] of Object.entries(spec?.syncs ?? {}))
		if (s.with !== 'file' && s.read === true && s.write !== true)
			return {
				sync: `${model}.sync.${name}`,
				local: (spec?.update?.columns[model] ?? []).filter((f) => !(spec?.create?.columns[model] ?? []).includes(f))
			};
	return undefined;
}
