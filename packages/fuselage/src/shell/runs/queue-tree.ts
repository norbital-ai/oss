// Pure causation-tree builder for the unified Command Center Queue: joins `sys_run` and `sys_conversation` rows by
// their recorded caller links (`trigger.agent.conversation`, `trigger.by.run`, `trigger.by.conversation`,
// `conversation.run`, `conversation.task_run`, `conversation.parent`) into root-grouped trees.
import type { RunView } from '../../engine/runs/rows.ts';
import type { AgentConversation } from '../../protocol/wire.ts';

export type QueueCategory =
	| 'norbius'
	| 'envoy'
	| 'system'
	| 'subagent'
	| 'infer'
	| 'automation'
	| 'effect'
	| 'sync'
	| 'agent'
	| 'fuselage'
	| 'envoys'
	| 'notifications'
	| 'integrations'
	| 'link'
	| 'other';

export type QueueNode =
	| {
			readonly key: string;
			readonly kind: 'run';
			readonly id: string;
			readonly category: QueueCategory;
			readonly namespace: string;
			readonly rawName: string;
			readonly status: RunView['status'];
			readonly at: string;
			readonly latestAt: string;
			readonly parentKey: string | null;
			readonly run: RunView;
			readonly children: readonly QueueNode[];
			readonly descendantCount: number;
	  }
	| {
			readonly key: string;
			readonly kind: 'conversation';
			readonly id: string;
			readonly category: 'norbius' | 'envoy' | 'system' | 'subagent' | 'infer';
			readonly status: AgentConversation['status'] | 'archived';
			readonly at: string;
			readonly latestAt: string;
			readonly parentKey: string | null;
			readonly conversation: AgentConversation;
			readonly children: readonly QueueNode[];
			readonly descendantCount: number;
	  };

export type FlatQueueRow = {
	readonly node: QueueNode;
	readonly depth: number;
	readonly expanded: boolean;
	readonly hasChildren: boolean;
};

export type QueueTree = {
	readonly roots: readonly QueueNode[];
	readonly byKey: ReadonlyMap<string, QueueNode>;
};

export const runKey = (id: string): string => `run:${id}`;
export const convKey = (id: string): string => `conv:${id}`;

/** Split a `sys_run.automation` handle into namespace + local name (`<model>.effect.<verb>`, `agent.turn`, etc.). */
export function runNamespace(automation: string): { readonly namespace: string; readonly name: string } {
	const scoped = /^([^.]+)\.(effect|sync)\.(.+)$/.exec(automation);
	if (scoped !== null) return { namespace: scoped[2] ?? '', name: `${scoped[1]}.${scoped[3]}` };
	const dot = automation.indexOf('.');
	return dot === -1
		? { namespace: 'automation', name: automation }
		: { namespace: automation.slice(0, dot), name: automation.slice(dot + 1) };
}

const RUN_CATEGORIES: Readonly<Record<string, QueueCategory>> = {
	automation: 'automation',
	effect: 'effect',
	sync: 'sync',
	agent: 'agent',
	fuselage: 'fuselage',
	envoys: 'envoys',
	notifications: 'notifications',
	integrations: 'integrations',
	link: 'link'
};

const runCategory = (namespace: string): QueueCategory => RUN_CATEGORIES[namespace] ?? 'other';

export const conversationCategory = (
	c: AgentConversation
): 'norbius' | 'envoy' | 'system' | 'subagent' | 'infer' =>
	c.run != null
		? 'infer'
		: c.parent != null
			? 'subagent'
			: c.kind === 'task'
				? 'system'
				: c.envoy !== null || c.integration !== null
					? 'envoy'
					: 'norbius';

/** The direct parent key recorded on a run's trigger, if any. */
export function runParentKey(run: RunView): string | null {
	const t = run.trigger;
	if (t === null) return null;
	if (t.kind === 'person') return t.agent === undefined ? null : convKey(t.agent.conversation);
	if ('by' in t && t.by !== undefined) {
		if ('run' in t.by) return runKey(t.by.run);
		if ('conversation' in t.by) return convKey(t.by.conversation);
	}
	return null;
}

/** The direct parent key recorded on a conversation, if any. */
export function conversationParentKey(c: AgentConversation): string | null {
	if (c.run != null) return runKey(c.run);
	if (c.task_run != null) return runKey(c.task_run);
	if (c.parent != null) return convKey(c.parent);
	return null;
}

const runAt = (r: RunView): string => r.alive_at ?? r.due_at;

/**
 * Joins runs and workspace conversations into root-grouped causation trees.
 * Roots are sorted newest-first by latest activity across their subtree; children are sorted chronologically
 * oldest-first so expanding a root reads top-to-bottom as an execution trace.
 */
export function buildQueueTree(
	runs: readonly RunView[],
	conversations: readonly AgentConversation[]
): QueueTree {
	type RawNode =
		| {
				readonly key: string;
				readonly kind: 'run';
				readonly id: string;
				readonly category: QueueCategory;
				readonly namespace: string;
				readonly rawName: string;
				readonly status: RunView['status'];
				readonly at: string;
				readonly desiredParent: string | null;
				readonly run: RunView;
		  }
		| {
				readonly key: string;
				readonly kind: 'conversation';
				readonly id: string;
				readonly category: 'norbius' | 'envoy' | 'system' | 'subagent' | 'infer';
				readonly status: AgentConversation['status'] | 'archived';
				readonly at: string;
				readonly desiredParent: string | null;
				readonly conversation: AgentConversation;
		  };

	const rawByKey = new Map<string, RawNode>();
	for (const r of runs) {
		const { namespace, name } = runNamespace(r.automation);
		const key = runKey(r.id);
		rawByKey.set(key, {
			key,
			kind: 'run',
			id: r.id,
			category: runCategory(namespace),
			namespace,
			rawName: name,
			status: r.status,
			at: runAt(r),
			desiredParent: runParentKey(r),
			run: r
		});
	}
	for (const c of conversations) {
		const key = convKey(c.id);
		rawByKey.set(key, {
			key,
			kind: 'conversation',
			id: c.id,
			category: conversationCategory(c),
			status: c.archived ? 'archived' : c.status,
			at: c.at,
			desiredParent: conversationParentKey(c),
			conversation: c
		});
	}

	// Resolve valid parents (must exist in loaded window and never form a cycle).
	const parentOf = new Map<string, string | null>();
	const childrenMap = new Map<string, string[]>();
	const createsCycle = (nodeKey: string, candidateParent: string): boolean => {
		let cursor: string | null = candidateParent;
		const seen = new Set<string>([nodeKey]);
		while (cursor !== null) {
			if (seen.has(cursor)) return true;
			seen.add(cursor);
			const raw = rawByKey.get(cursor);
			cursor = raw?.desiredParent !== null && raw?.desiredParent !== undefined && rawByKey.has(raw.desiredParent)
				? raw.desiredParent
				: null;
		}
		return false;
	};

	const rootKeys: string[] = [];
	for (const raw of rawByKey.values()) {
		const p =
			raw.desiredParent !== null &&
			rawByKey.has(raw.desiredParent) &&
			!createsCycle(raw.key, raw.desiredParent)
				? raw.desiredParent
				: null;
		parentOf.set(raw.key, p);
		if (p === null) {
			rootKeys.push(raw.key);
		} else {
			const list = childrenMap.get(p) ?? [];
			list.push(raw.key);
			childrenMap.set(p, list);
		}
	}

	const built = new Map<string, QueueNode>();
	const build = (key: string): QueueNode | undefined => {
		const existing = built.get(key);
		if (existing !== undefined) return existing;
		const raw = rawByKey.get(key);
		if (raw === undefined) return undefined;
		const childKeys = childrenMap.get(key) ?? [];
		const children = childKeys
			.flatMap((childKey) => {
				const child = build(childKey);
				return child === undefined ? [] : [child];
			})
			.toSorted((a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key));
		let latestAt = raw.at;
		let descendantCount = 0;
		for (const child of children) {
			if (child.latestAt > latestAt) latestAt = child.latestAt;
			descendantCount += 1 + child.descendantCount;
		}
		const parentKey = parentOf.get(key) ?? null;
		const node: QueueNode =
			raw.kind === 'run'
				? {
						key: raw.key,
						kind: 'run',
						id: raw.id,
						category: raw.category,
						namespace: raw.namespace,
						rawName: raw.rawName,
						status: raw.status,
						at: raw.at,
						latestAt,
						parentKey,
						run: raw.run,
						children,
						descendantCount
					}
				: {
						key: raw.key,
						kind: 'conversation',
						id: raw.id,
						category: raw.category,
						status: raw.status,
						at: raw.at,
						latestAt,
						parentKey,
						conversation: raw.conversation,
						children,
						descendantCount
					};
		built.set(key, node);
		return node;
	};

	const roots = rootKeys
		.flatMap((key) => {
			const node = build(key);
			return node === undefined ? [] : [node];
		})
		.toSorted((a, b) => b.latestAt.localeCompare(a.latestAt) || b.key.localeCompare(a.key));

	return { roots, byKey: built };
}

/** Ancestor chain from root down to the direct parent of `key` (excluding `key` itself). */
export function ancestorsOf(tree: QueueTree, key: string): readonly QueueNode[] {
	const chain: QueueNode[] = [];
	const seen = new Set<string>([key]);
	let current = tree.byKey.get(key)?.parentKey ?? null;
	while (current !== null && !seen.has(current)) {
		seen.add(current);
		const node = tree.byKey.get(current);
		if (node === undefined) break;
		chain.unshift(node);
		current = node.parentKey;
	}
	return chain;
}

/**
 * Flattens visible rows for rendering.
 * When `matches` is provided, a subtree stays visible if the node itself or any descendant matches, and ancestors of
 * matching descendants are auto-expanded so caller context is never lost.
 */
export function flattenQueueTree(
	roots: readonly QueueNode[],
	expanded: ReadonlySet<string>,
	matches?: (node: QueueNode) => boolean
): readonly FlatQueueRow[] {
	const out: FlatQueueRow[] = [];
	if (matches === undefined) {
		const walk = (nodes: readonly QueueNode[], depth: number) => {
			for (const node of nodes) {
				const hasChildren = node.children.length > 0;
				const isExpanded = hasChildren && expanded.has(node.key);
				out.push({ node, depth, expanded: isExpanded, hasChildren });
				if (isExpanded) walk(node.children, depth + 1);
			}
		};
		walk(roots, 0);
		return out;
	}

	const keep = new Map<string, { self: boolean; descendant: boolean }>();
	const evaluate = (node: QueueNode): { self: boolean; descendant: boolean } => {
		const self = matches(node);
		let descendant = false;
		for (const child of node.children) {
			const c = evaluate(child);
			if (c.self || c.descendant) descendant = true;
		}
		const entry = { self, descendant };
		keep.set(node.key, entry);
		return entry;
	};
	for (const root of roots) evaluate(root);

	const walkFiltered = (nodes: readonly QueueNode[], depth: number) => {
		for (const node of nodes) {
			const k = keep.get(node.key);
			if (k === undefined || (!k.self && !k.descendant)) continue;
			const visibleChildren = node.children.filter((c) => {
				const ck = keep.get(c.key);
				return ck !== undefined && (ck.self || ck.descendant);
			});
			const hasChildren = node.children.length > 0;
			const isExpanded = k.descendant || (hasChildren && expanded.has(node.key));
			out.push({ node, depth, expanded: isExpanded, hasChildren });
			if (isExpanded) {
				walkFiltered(k.descendant ? visibleChildren : node.children, depth + 1);
			}
		}
	};
	walkFiltered(roots, 0);
	return out;
}
