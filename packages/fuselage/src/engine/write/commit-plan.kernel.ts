// Pure zero-dependency write-stage ordering, split-batch eligibility, revision guard,
// affected-table closure, and post-commit cascade/hook planning kernel
// (`./commit.ts` and `commit-plan.verify.tla.ts`).

export type WriteOpKind = 'create' | 'update' | 'delete';

export type CommitModeKind =
	'ordinary' | 'sync' | 'approval' | 'resubmit' | 'approvalDecision' | 'rollback';

export type TableDependencyEdge = Readonly<{
	readonly from: string;
	readonly to: string;
}>;

export type CascadeAction = 'cascade' | 'set_null';

export type CascadeEdge = Readonly<{
	readonly child: string;
	readonly parent: string;
	readonly action: CascadeAction;
}>;

/** Partitions `items` in order into chunks respecting `maxRows` and `maxBytes` (at least one chunk). */
export function chunkItemsByBounds<T>(
	items: readonly T[],
	sizeOf: (item: T) => number,
	maxRows: number,
	maxBytes: number
): T[][] {
	const chunks: T[][] = [[]];
	let rows = 0;
	let bytes = 0;
	for (const item of items) {
		const size = sizeOf(item);
		if (rows >= maxRows || (rows > 0 && bytes + size > maxBytes)) {
			chunks.push([]);
			rows = 0;
			bytes = 0;
		}
		chunks[chunks.length - 1]?.push(item);
		rows += 1;
		bytes += size;
	}
	return chunks;
}

/**
 * Determines whether a commit batch may split across bounded statements and, if so, returns the
 * topologically ordered writes: parents before children for creates/updates, deletes last with
 * children before parents. Refuses splits on non-ordinary/sync modes, notices, cross-table delete
 * conflicts, self-references, or dependency cycles.
 */
export function planSplitWriteOrder<
	W extends Readonly<{ readonly model: string; readonly op: WriteOpKind }>
>(input: {
	readonly writes: readonly W[];
	readonly modeKind: CommitModeKind;
	readonly hasNotices: boolean;
	readonly totalBytes: number;
	readonly maxRows: number;
	readonly maxBytes: number;
	readonly edges: readonly TableDependencyEdge[];
	readonly deleteCrossConflict: boolean;
}): readonly W[] | undefined {
	if (input.writes.length <= input.maxRows && input.totalBytes <= input.maxBytes) return undefined;
	if (
		(input.modeKind !== 'ordinary' && input.modeKind !== 'sync') ||
		input.hasNotices ||
		input.deleteCrossConflict
	) {
		return undefined;
	}
	const written = new Set(input.writes.map((w) => w.model));
	const activeEdges = input.edges.filter((edge) => written.has(edge.from) && written.has(edge.to));
	if (activeEdges.some((edge) => edge.from === edge.to)) return undefined;
	const depth = new Map<string, number>();
	for (let moved = true, rounds = 0; moved; rounds += 1) {
		if (rounds > written.size) return undefined;
		moved = false;
		for (const { from, to } of activeEdges) {
			const candidate = (depth.get(to) ?? 0) + 1;
			if (candidate > (depth.get(from) ?? 0)) {
				depth.set(from, candidate);
				moved = true;
			}
		}
	}
	const rank = (w: W): number =>
		w.op === 'delete'
			? 2 * written.size + 1 - (depth.get(w.model) ?? 0)
			: (depth.get(w.model) ?? 0);
	return input.writes.toSorted((a, b) => rank(a) - rank(b));
}

/** Orders directly deleted tables child-before-parent along referencing edges. */
export function orderDeleteTables(
	deleteTables: ReadonlySet<string>,
	edges: readonly TableDependencyEdge[]
): readonly string[] {
	const order: string[] = [];
	const visit = (table: string, seen: Set<string>): void => {
		if (order.includes(table) || seen.has(table)) return;
		seen.add(table);
		for (const edge of edges) {
			if (edge.to === table && deleteTables.has(edge.from)) {
				visit(edge.from, seen);
			}
		}
		order.push(table);
	};
	for (const table of deleteTables) visit(table, new Set());
	return order;
}

/** Orders tables so every roll-up child table runs before the parent whose roll-up it feeds. */
export function orderRollupTables(
	tables: readonly string[],
	rollupChildrenOf: (table: string) => readonly string[]
): readonly string[] {
	const order: string[] = [];
	const visit = (table: string, seen: Set<string>): void => {
		if (order.includes(table) || seen.has(table)) return;
		seen.add(table);
		for (const child of rollupChildrenOf(table)) visit(child, seen);
		order.push(table);
	};
	for (const table of tables) visit(table, new Set());
	return order;
}

/**
 * Computes transitive `cascade` delete reachability and parent-before-child cascade stage ordering,
 * rejecting multi-table owned cascade cycles, and collects `set_null` target tables.
 */
export function planCascadeStages(
	deletedTables: ReadonlySet<string>,
	edges: readonly CascadeEdge[]
):
	| {
			readonly ok: true;
			readonly deleteOrder: readonly string[];
			readonly setNullTables: readonly string[];
	  }
	| { readonly ok: false; readonly cycleAt: string } {
	const owned = edges.filter((edge) => edge.action === 'cascade');
	const reach = new Set<string>(deletedTables);
	for (const table of reach) {
		for (const edge of owned) {
			if (edge.parent === table) reach.add(edge.child);
		}
	}
	const deleteOrder: string[] = [];
	let cycleAt: string | undefined;
	const visit = (table: string, path: ReadonlySet<string>): void => {
		if (cycleAt !== undefined || deleteOrder.includes(table)) return;
		if (path.has(table)) {
			cycleAt = table;
			return;
		}
		const nextPath = new Set(path);
		nextPath.add(table);
		for (const edge of owned) {
			if (edge.child === table && edge.parent !== table && reach.has(edge.parent)) {
				visit(edge.parent, nextPath);
				if (cycleAt !== undefined) return;
			}
		}
		deleteOrder.push(table);
	};
	for (const table of reach) {
		visit(table, new Set());
		if (cycleAt !== undefined) return { ok: false, cycleAt };
	}
	const setNullTables = [
		...new Set(edges.filter((edge) => edge.action === 'set_null').map((edge) => edge.child))
	];
	return { ok: true, deleteOrder, setNullTables };
}

/** Computes the sorted fixed-point closure of tables touched by direct writes, referential cascades/unlinks, and roll-ups. */
export function computeAffectedTables(
	writes: readonly Readonly<{ readonly model: string; readonly op: WriteOpKind }>[],
	allModels: readonly string[],
	cascadeEdges: readonly CascadeEdge[],
	rollupChildrenOf: (model: string) => readonly string[]
): string[] {
	const affected = new Set(writes.map((w) => w.model));
	const deleted = new Set(writes.filter((w) => w.op === 'delete').map((w) => w.model));
	for (let changed = true; changed;) {
		changed = false;
		for (const edge of cascadeEdges) {
			if (!deleted.has(edge.parent)) continue;
			if (!affected.has(edge.child)) {
				affected.add(edge.child);
				changed = true;
			}
			if (edge.action === 'cascade' && !deleted.has(edge.child)) {
				deleted.add(edge.child);
				changed = true;
			}
		}
		for (const model of allModels) {
			if (!affected.has(model) && rollupChildrenOf(model).some((child) => affected.has(child))) {
				affected.add(model);
				changed = true;
			}
		}
	}
	return [...affected].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Whether a row-piece write operation requires an exact affected-row revision CAS count guard (`update` and `delete`). */
export function requiresRevisionCountGuard(op: WriteOpKind): boolean {
	return op === 'update' || op === 'delete';
}

/** Whether native row triggers require an explicit `'restore'` mode allowlist for this commit. */
export function needsRestoreTriggerContext(input: {
	readonly hasRestored: boolean;
	readonly hasCreateWrite: boolean;
	readonly restoredModels: readonly string[];
	readonly isModelLockedOrStateful: (model: string) => boolean;
}): boolean {
	if (!input.hasRestored) return false;
	return input.hasCreateWrite || input.restoredModels.some(input.isModelLockedOrStateful);
}

/** Decides post-commit approval-lock, effect-queue, and sync-outbox activation from commit mode and approval hit status. */
export function planPostCommitHooks(
	mode: Readonly<{ readonly kind: CommitModeKind; readonly stands?: boolean | undefined }>,
	hasHit: boolean
): Readonly<{
	readonly runApprovalLock: boolean;
	readonly queueEffects: boolean;
	readonly queueSyncOutbox: boolean;
}> {
	const runApprovalLock = mode.kind !== 'rollback' && mode.kind !== 'sync';
	const queueEffects =
		mode.kind !== 'rollback' && (mode.kind !== 'approvalDecision' || mode.stands === true);
	const queueSyncOutbox =
		mode.kind !== 'approvalDecision' &&
		mode.kind !== 'rollback' &&
		(mode.kind !== 'approval' || hasHit);
	return { runApprovalLock, queueEffects, queueSyncOutbox };
}
