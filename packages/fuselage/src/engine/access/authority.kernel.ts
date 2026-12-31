// Pure zero-dependency authority compilation kernel: query narrowing & arm lending,
// column allowlist intersection, verb-grant membership guards, state-move merging & admissibility,
// rate-limit merging, and sync-owned local column projection (`./authority.ts` and `authority.verify.tla.ts`).

/** Write-column allowlist keyed by write path (`model` or `model.child`). */
export type ColumnAllowlist = Readonly<Record<string, readonly string[]>>;

/** Per-field state-move grants (`'all'` admits every declared edge; array admits explicit `from->to` edges). */
export type StateMoveGrants = Readonly<Record<string, 'all' | readonly string[]>>;

/**
 * Computes, for each query `wide`, every other query `narrow` whose paths and fields are a subset
 * of `wide` (ignoring `systemColumns`). Holders of `wide` may read `narrow` on the same rows.
 */
export function computeNarrowerQueries(
	shows: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>,
	systemColumns: ReadonlySet<string>
): ReadonlyMap<string, readonly string[]> {
	const out = new Map<string, readonly string[]>();
	for (const [held, wide] of shows) {
		const narrower: string[] = [];
		for (const [name, paths] of shows) {
			if (name === held) continue;
			let subset = true;
			for (const [path, fields] of paths) {
				const more = wide.get(path);
				if (more === undefined) {
					subset = false;
					break;
				}
				for (const field of fields) {
					if (!more.has(field) && !systemColumns.has(field)) {
						subset = false;
						break;
					}
				}
				if (!subset) break;
			}
			if (subset) narrower.push(name);
		}
		out.set(held, narrower);
	}
	return out;
}

/**
 * Propagates read arms from each directly granted query to every strictly narrower query not
 * already granted directly, tagging each lent arm with `{ lent: true }`.
 */
export function lendNarrowerReadArms<A extends { readonly lent?: true }>(
	read: Readonly<Record<string, Readonly<Record<string, readonly A[]>>>>,
	narrower: ReadonlyMap<string, readonly string[]>,
	pathsForQuery: (query: string) => readonly string[]
): Readonly<Record<string, Readonly<Record<string, readonly A[]>>>> {
	const out: Record<string, Record<string, readonly A[]>> = {};
	for (const [query, paths] of Object.entries(read)) {
		out[query] = { ...paths };
	}
	for (const [held, arms] of Object.entries(read)) {
		for (const name of narrower.get(held) ?? []) {
			if (Object.hasOwn(read, name)) continue;
			const at = (out[name] ??= {});
			for (const path of pathsForQuery(name)) {
				const lentArms = (arms[path] ?? []).map((arm): A => ({ ...arm, lent: true }));
				at[path] = [...(at[path] ?? []), ...lentArms];
			}
		}
	}
	return out;
}

/**
 * Intersects a policy's requested write columns against the model exposure's declared allowlist.
 * When `granted` is omitted, admits every declared column; when `granted` is provided and `declared`
 * lists paths, drops undeclared paths and undeclared columns so a policy can never widen exposure.
 */
export function intersectWriteColumns(
	declared: ColumnAllowlist,
	granted: ColumnAllowlist | undefined
): ColumnAllowlist {
	if (granted === undefined) return declared;
	const declaredKeys = Object.keys(declared);
	if (declaredKeys.length === 0) return granted;
	const out: Record<string, readonly string[]> = {};
	for (const [path, cols] of Object.entries(granted)) {
		const allowed = declared[path];
		if (allowed === undefined) continue;
		const allowedSet = new Set(allowed);
		const seen = new Set<string>();
		const filtered: string[] = [];
		for (const col of cols) {
			if (allowedSet.has(col) && !seen.has(col)) {
				seen.add(col);
				filtered.push(col);
			}
		}
		if (filtered.length > 0) out[path] = filtered;
	}
	return out;
}

/**
 * Whether `compile_authority` may attach write/delete/erase grants to `model`:
 * - Under admin/platform bypass, native identity models (`isIdentityModel`) keep their dedicated admin verbs.
 * - Under authored policies, `protectedMembership` models cannot receive policy write grants.
 */
export function canGrantModelWrites(
	model: string,
	protectedMembership: readonly string[],
	bypass: boolean,
	isIdentityModel: boolean
): boolean {
	if (bypass) return !isIdentityModel;
	return !protectedMembership.includes(model);
}

/**
 * Monotonically merges `incoming` state-move grants into `current` across policies (`'all'` absorbs
 * every edge list regardless of policy order; explicit edge lists union without duplicates).
 */
export function mergeStateMoveGrants(
	current: StateMoveGrants,
	incoming: 'all' | Readonly<Record<string, readonly string[]>> | undefined,
	stateFields: readonly string[]
): Record<string, 'all' | readonly string[]> {
	const next: Record<string, 'all' | readonly string[]> = { ...current };
	if (incoming === 'all') {
		for (const field of stateFields) next[field] = 'all';
		return next;
	}
	if (incoming === undefined) return next;
	for (const [field, edges] of Object.entries(incoming)) {
		const existing = next[field];
		if (existing === 'all') continue;
		next[field] = [...new Set([...(existing ?? []), ...edges])];
	}
	return next;
}

/**
 * Admits a state transition `from -> to` on `field` iff `bypass` (admin), no-op (`from === to`),
 * `moves[field] === 'all'`, or `${from}->${to}` is explicitly granted.
 */
export function admitStateMove(
	moves: StateMoveGrants | undefined,
	field: string,
	from: string,
	to: string,
	bypass: boolean
): boolean {
	if (bypass || from === to) return true;
	const granted = moves?.[field];
	return granted === 'all' || (granted ?? []).includes(`${from}->${to}`);
}

/** Merges declared policy rate limits ahead of fallback defaults, keeping defaults only for undeclared keys. */
export function mergePolicyLimits<Rule extends { readonly key: string }>(
	declared: readonly Rule[],
	defaults: readonly Rule[]
): readonly Rule[] {
	const declaredKeys = new Set(declared.map((rule) => rule.key));
	return [...declared, ...defaults.filter((rule) => !declaredKeys.has(rule.key))];
}

/** Computes the local editable columns of a read-only sync-owned model (`update` columns outside `create`). */
export function resolveSyncOwnedLocalColumns(
	createColumns: readonly string[] | undefined,
	updateColumns: readonly string[] | undefined
): readonly string[] {
	const createSet = new Set(createColumns ?? []);
	return (updateColumns ?? []).filter((field) => !createSet.has(field));
}

/** Selects the queries a caller's views may open for a model (admin gets `[defaultQuery]`, others only directly granted queries in declaration order). */
export function selectOwnQueries(
	declaredQueries: readonly string[],
	isAdmin: boolean,
	defaultQuery: string,
	grantsItself: (query: string) => boolean
): readonly string[] {
	if (isAdmin) return [defaultQuery];
	return declaredQueries.filter(grantsItself);
}

/**
 * Cycle-safe transitive closure of policy `extends`: a parent shares its child's audience, and a
 * `system` policy may also extend `member` policies (never the reverse).
 * Returns each held policy followed by all transitively inherited ancestors in deterministic order.
 */
export function resolvePolicyExtends(
	held: readonly string[],
	policies: Readonly<
		Record<string, { readonly audience: string; readonly extends?: readonly string[] | undefined }>
	>
): readonly string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const visit = (name: string, child?: string) => {
		if (seen.has(name)) return;
		const spec = Object.hasOwn(policies, name) ? policies[name] : undefined;
		if (spec === undefined) return;
		if (
			child !== undefined &&
			spec.audience !== child &&
			!(child === 'system' && spec.audience === 'member')
		)
			return;
		seen.add(name);
		out.push(name);
		for (const parent of spec.extends ?? []) visit(parent, spec.audience);
	};
	for (const name of held) visit(name);
	return out;
}

export type SurfaceAppSpec = {
	readonly shell?: 'kiosk' | undefined;
	readonly audience?:
		| 'members'
		| 'external'
		| 'all'
		| {
				readonly public: readonly string[];
				readonly external?: readonly string[] | undefined;
		  }
		| undefined;
	readonly policies?: 'admin' | readonly string[] | undefined;
	readonly launchers?: readonly string[] | undefined;
	readonly pages: Readonly<
		Record<string, { readonly policies?: 'admin' | readonly string[] | undefined }>
	>;
};

/** Whether a single page of an app is open to a caller holding `heldPolicies` (or `admin`). */
export function appPageAdmits(
	app: SurfaceAppSpec,
	pageName: string,
	heldPolicies: ReadonlySet<string>,
	admin: boolean
): boolean {
	if (!Object.hasOwn(app.pages, pageName)) return false;
	const page = app.pages[pageName];
	const pagePolicies = page?.policies;
	if (app.shell === 'kiosk') {
		if (admin) return true;
		if (typeof app.audience === 'object' && app.audience !== null && 'public' in app.audience)
			return app.audience.public.some((p) => heldPolicies.has(p));
		const kioskPolicies = Array.isArray(app.policies) ? app.policies : [];
		const launchers = app.launchers ?? [];
		return (
			kioskPolicies.some((p) => heldPolicies.has(p)) || launchers.some((p) => heldPolicies.has(p))
		);
	}
	if (admin) return true;
	if (pagePolicies === 'admin') return false;
	if (Array.isArray(pagePolicies)) return pagePolicies.some((p) => heldPolicies.has(p));
	if (app.policies === 'admin') return false;
	if (Array.isArray(app.policies)) return app.policies.some((p) => heldPolicies.has(p));
	if (typeof app.audience === 'object' && app.audience !== null && 'public' in app.audience) {
		return (
			app.audience.public.some((p) => heldPolicies.has(p)) ||
			(app.audience.external ?? []).some((p) => heldPolicies.has(p))
		);
	}
	return false;
}

/** Whether at least one page of `app` is open to `heldPolicies` (or `admin`). */
export function appAdmits(
	app: SurfaceAppSpec,
	heldPolicies: ReadonlySet<string>,
	admin: boolean
): boolean {
	return Object.keys(app.pages).some((pageName) =>
		appPageAdmits(app, pageName, heldPolicies, admin)
	);
}

/**
 * Pure order-independent `ctx.match` evaluation with explicit `'admin'` token:
 * - Effective admin enters the unique bucket containing `'admin'` (else fails closed `'revoked'`).
 * - Non-admin enters the bucket containing one of `actorPolicies` (else fails closed `'revoked'`).
 */
export function evalPolicyMatch<K extends string>(
	actorPolicies: readonly string[],
	effectiveAdmin: boolean,
	buckets: Readonly<Record<K, readonly string[]>>
): K | 'revoked' {
	if (effectiveAdmin) {
		for (const kind in buckets) {
			if (Object.hasOwn(buckets, kind) && buckets[kind].includes('admin')) return kind;
		}
		return 'revoked';
	}
	for (const kind in buckets) {
		if (
			Object.hasOwn(buckets, kind) &&
			buckets[kind].some((p) => p !== 'admin' && actorPolicies.includes(p))
		)
			return kind;
	}
	return 'revoked';
}

export type PreviewSessionResult =
	| { readonly allowed: false; readonly effectiveAdmin: false; readonly policy: null }
	| { readonly allowed: true; readonly effectiveAdmin: boolean; readonly policy: string | null };

/**
 * Pure Admin Policy Preview transition kernel:
 * - Non-admins can neither enter nor exit preview (`allowed: false`).
 * - Entering preview (`targetPolicy !== null`) deterministically sets `effectiveAdmin = false`.
 * - Exiting preview (`targetPolicy === null`) unconditionally restores `effectiveAdmin = true` for `realAdmin`.
 */
export function resolvePreviewSession(
	realAdmin: boolean,
	targetPolicy: string | null
): PreviewSessionResult {
	if (!realAdmin) return { allowed: false, effectiveAdmin: false, policy: null };
	if (targetPolicy === null) return { allowed: true, effectiveAdmin: true, policy: null };
	return { allowed: true, effectiveAdmin: false, policy: targetPolicy };
}
