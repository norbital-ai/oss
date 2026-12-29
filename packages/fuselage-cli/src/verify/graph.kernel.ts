// Pure zero-dependency graph verification algorithms for compiled `EngineManifest` laws:
// state reachability, policy transition liveness, and unguarded write-trigger cycle detection.
// Directly imported by `manifest-spec.ts` and `graph.verify.tla.ts`.

export type StateGraph = Readonly<{
	readonly initial: string;
	readonly transitions: Readonly<Record<string, readonly string[]>>;
}>;

export type PolicyMoveGrant = Readonly<{
	readonly moves: 'all' | readonly string[];
}>;

export type TriggerEdge = Readonly<{
	readonly from: string;
	readonly to: string;
	readonly via: string;
	readonly guarded: boolean;
}>;

/** Returns every declared state not reachable from `graph.initial` along `transitions`. */
export const findUnreachableStates = (graph: StateGraph): readonly string[] => {
	const reachable = new Set<string>();
	const queue: string[] = [graph.initial];
	while (queue.length > 0) {
		const cur = queue.shift();
		if (cur === undefined || reachable.has(cur)) continue;
		reachable.add(cur);
		for (const next of graph.transitions[cur] ?? []) {
			if (!reachable.has(next)) queue.push(next);
		}
	}
	return Object.keys(graph.transitions).filter((state) => !reachable.has(state));
};

/** Returns non-terminal states with no policy granting an outgoing move (empty when no policy grants updates). */
export const findPolicyTrappedStates = (
	graph: StateGraph,
	grants: readonly PolicyMoveGrant[]
): readonly string[] => {
	if (grants.length === 0) return [];
	const allowedFrom = new Set<string>();
	for (const grant of grants) {
		if (grant.moves === 'all') {
			for (const [state, tos] of Object.entries(graph.transitions)) {
				if (tos.length > 0) allowedFrom.add(state);
			}
		} else {
			for (const edge of grant.moves) {
				const arrow = edge.indexOf('->');
				if (arrow > 0) allowedFrom.add(edge.slice(0, arrow));
			}
		}
	}
	const trapped: string[] = [];
	for (const [state, tos] of Object.entries(graph.transitions)) {
		if (tos.length > 0 && !allowedFrom.has(state)) trapped.push(state);
	}
	return trapped;
};

/** Detects cycles reachable through unguarded write-trigger edges (`guarded: false`) via 3-color DFS. */
export const findUnguardedTriggerCycles = (edges: readonly TriggerEdge[]): readonly string[] => {
	const graph = new Map<string, TriggerEdge[]>();
	for (const edge of edges) {
		const list = graph.get(edge.from) ?? [];
		list.push(edge);
		graph.set(edge.from, list);
	}

	const state = new Map<string, 'visiting' | 'done'>();
	const stack: string[] = [];
	const cycles: string[] = [];
	const dfs = (node: string): void => {
		state.set(node, 'visiting');
		for (const edge of graph.get(node) ?? []) {
			if (edge.guarded) continue;
			if (state.get(edge.to) === 'visiting') {
				cycles.push(`${[...stack, node].join(' -> ')} --(${edge.via})--> ${edge.to}`);
			} else if (!state.has(edge.to)) {
				stack.push(`${node} --(${edge.via})-->`);
				dfs(edge.to);
				stack.pop();
			}
		}
		state.set(node, 'done');
	};
	for (const node of graph.keys()) {
		if (!state.has(node)) dfs(node);
	}
	return cycles;
};
