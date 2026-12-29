// Pure zero-dependency LiveHub column-diff, patch-vs-refetch eligibility, readVersion CAS, budget & op-coalescing kernel
// (`fields.ts`, `patch.ts`, `hub.ts`, and `patch.verify.tla.ts`).
import type { Json } from '../../decl/values.ts';
import type { PatchOp } from '../../protocol/wire.ts';

const isJsonObject = (value: Json | undefined): value is { readonly [key: string]: Json } =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const jsonEqual = (a: Json | undefined, b: Json | undefined): boolean => {
	if (a === b) return true;
	if (a === undefined || b === undefined || a === null || b === null) return false;
	if (typeof a !== typeof b) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!jsonEqual(a[i], b[i])) return false;
		}
		return true;
	}
	if (isJsonObject(a) && isJsonObject(b)) {
		const ka = Object.keys(a);
		const kb = Object.keys(b);
		if (ka.length !== kb.length) return false;
		for (const key of ka) {
			if (!Object.hasOwn(b, key) || !jsonEqual(a[key], b[key])) return false;
		}
		return true;
	}
	return false;
};

/** Physical columns where an update capture's old and new images disagree (including missing keys on either side). */
export function diffImageColumns(
	oldImage: Readonly<Record<string, Json>> | null,
	newImage: Readonly<Record<string, Json>> | null
): ReadonlySet<string> {
	const out = new Set<string>();
	if (oldImage === null || newImage === null) return out;
	for (const column of Object.keys(newImage)) {
		if (!jsonEqual(oldImage[column], newImage[column])) out.add(column);
	}
	for (const column of Object.keys(oldImage)) {
		if (!Object.hasOwn(newImage, column)) out.add(column);
	}
	return out;
}

/**
 * Whether a capture may affect a statement reading `columns`:
 * creates/deletes and wildcard/`undefined` column sets always match; updates match if any watched column
 * changed OR is absent from either image (fail-closed against partial images).
 */
export function captureTouchesColumns(
	oldImage: Readonly<Record<string, Json>> | null,
	newImage: Readonly<Record<string, Json>> | null,
	changed: ReadonlySet<string>,
	columns: ReadonlySet<string> | 'all' | undefined
): boolean {
	if (columns === undefined || columns === 'all' || oldImage === null || newImage === null) {
		return true;
	}
	for (const column of columns) {
		if (
			changed.has(column) ||
			!Object.hasOwn(newImage, column) ||
			!Object.hasOwn(oldImage, column)
		) {
			return true;
		}
	}
	return false;
}

export type PageRefetchLoad = Readonly<{
	readonly count: number;
	readonly limit: number;
	readonly hasFetchAll: boolean;
}>;

/**
 * Decides whether a live view flush is a no-op, applies an incremental patch, or falls back to a full re-read:
 * missing baseline, failed resolution, or per-page refetch volume exceeding `hasFetchAll ? limit : max(4, limit / 8)`
 * triggers full refetch invalidation.
 */
export function decidePatchStrategy(input: {
	readonly hasValue: boolean;
	readonly resolveFailed: boolean;
	readonly changeCount: number;
	readonly pageRefetchCounts: readonly PageRefetchLoad[];
}): 'noop' | 'patch' | 'refetch' {
	if (!input.hasValue || input.resolveFailed) return 'refetch';
	if (input.changeCount === 0) return 'noop';
	for (const page of input.pageRefetchCounts) {
		const threshold = page.hasFetchAll ? page.limit : Math.max(4, page.limit / 8);
		if (page.count > threshold) return 'refetch';
	}
	return 'patch';
}

export type ViewPutDecision =
	| { readonly kind: 'stale' }
	| { readonly kind: 'drop_error'; readonly code: 'subscription_too_large' | 'cell_budget' }
	| { readonly kind: 'accept'; readonly nextVersion: number; readonly nextRetainedBytes: number };

/**
 * Enforces monotonic `readVersion` CAS and per-subscription / cell memory budgets when committing a view answer.
 * Stale completions (`!sameView || currentVersion !== expectedVersion`) are silently dropped without mutating memory.
 */
export function decideViewPut(input: {
	readonly sameView: boolean;
	readonly currentVersion: number;
	readonly expectedVersion: number;
	readonly nextBytes: number;
	readonly currentViewBytes: number;
	readonly totalRetainedBytes: number;
	readonly maxSubscriptionBytes: number;
	readonly maxCellBytes: number;
}): ViewPutDecision {
	if (!input.sameView || input.currentVersion !== input.expectedVersion) {
		return { kind: 'stale' };
	}
	if (input.nextBytes > input.maxSubscriptionBytes) {
		return { kind: 'drop_error', code: 'subscription_too_large' };
	}
	const nextRetainedBytes = input.totalRetainedBytes - input.currentViewBytes + input.nextBytes;
	if (nextRetainedBytes > input.maxCellBytes) {
		return { kind: 'drop_error', code: 'cell_budget' };
	}
	return {
		kind: 'accept',
		nextVersion: input.currentVersion + 1,
		nextRetainedBytes
	};
}

/** Selects wire frame encoding for an accepted live view update (`skip`, `same`, `delta`, `image_delta`, or `answer`). */
export function selectWireDelivery(input: {
	readonly isDelta: boolean;
	readonly hasPreviousValue: boolean;
	readonly unchanged: boolean;
	readonly reusableKnownHash: boolean;
	readonly hasArrivals: boolean;
	readonly deltaFrameBytes?: number | undefined;
	readonly answerBoundBytes?: number | undefined;
	readonly imageOpsCarried?: boolean | undefined;
	readonly imageOpsBytes?: number | undefined;
	readonly fullTextBytes?: number | undefined;
}): 'skip' | 'same' | 'delta' | 'image_delta' | 'answer' {
	if (input.unchanged) return 'skip';
	if (!input.isDelta && !input.hasPreviousValue && !input.hasArrivals && input.reusableKnownHash) {
		return 'same';
	}
	if (
		input.isDelta &&
		input.deltaFrameBytes !== undefined &&
		input.answerBoundBytes !== undefined &&
		input.deltaFrameBytes <= input.answerBoundBytes
	) {
		return 'delta';
	}
	if (
		!input.isDelta &&
		input.hasPreviousValue &&
		input.imageOpsCarried === true &&
		input.imageOpsBytes !== undefined &&
		input.fullTextBytes !== undefined &&
		input.imageOpsBytes <= input.fullTextBytes
	) {
		return 'image_delta';
	}
	return 'answer';
}

/**
 * Coalesces a flush batch of `PatchOp`s so repeated field patches, metadata updates, or patch-then-remove
 * on the same `(path, id/key)` collapse cleanly while preserving index-sensitive order.
 */
export function coalesceOps(ops: readonly PatchOp[]): readonly PatchOp[] {
	if (ops.length === 0) return ops;
	const out: PatchOp[] = [];
	const pathKey = (p: readonly string[]) => p.join('\u0000');
	const rowIdOf = (op: PatchOp): string | undefined => {
		if (op.op === 'patch' || op.op === 'remove') return op.id;
		if (op.op === 'upsert' && isJsonObject(op.row) && typeof op.row['id'] === 'string') {
			return op.row['id'];
		}
		return undefined;
	};
	for (const op of ops) {
		const pk = pathKey(op.path);
		if (op.op === 'patch') {
			if (Object.keys(op.set).length === 0 && (op.unset?.length ?? 0) === 0) continue;
			let merged = false;
			for (let j = out.length - 1; j >= 0; j--) {
				const prev = out[j];
				if (prev === undefined || pathKey(prev.path) !== pk) continue;
				if (prev.op === 'patch' && prev.id === op.id) {
					const set: Record<string, Json> = { ...prev.set };
					const unsetSet = new Set(prev.unset ?? []);
					for (const [k, v] of Object.entries(op.set)) {
						set[k] = v;
						unsetSet.delete(k);
					}
					for (const k of op.unset ?? []) {
						delete set[k];
						unsetSet.add(k);
					}
					const unset = [...unsetSet];
					if (Object.keys(set).length === 0 && unset.length === 0) {
						out.splice(j, 1);
					} else {
						out[j] = {
							op: 'patch',
							path: prev.path,
							id: prev.id,
							set,
							...(unset.length > 0 ? { unset } : {})
						};
					}
					merged = true;
					break;
				}
				if (prev.op === 'upsert' && isJsonObject(prev.row) && prev.row['id'] === op.id) {
					const nextRow: Record<string, Json> = { ...prev.row, ...op.set };
					for (const k of op.unset ?? []) delete nextRow[k];
					out[j] = { ...prev, row: nextRow };
					merged = true;
					break;
				}
				if (prev.op === 'remove' && prev.id === op.id) break;
			}
			if (!merged) out.push(op);
			continue;
		}
		if (op.op === 'upsert') {
			const id = rowIdOf(op);
			if (id !== undefined) {
				for (let j = out.length - 1; j >= 0; j--) {
					const prev = out[j];
					if (
						prev !== undefined &&
						pathKey(prev.path) === pk &&
						(prev.op === 'patch' || prev.op === 'upsert' || prev.op === 'remove') &&
						rowIdOf(prev) === id
					) {
						out.splice(j, 1);
					}
				}
			}
			out.push(op);
			continue;
		}
		if (op.op === 'remove') {
			for (let j = out.length - 1; j >= 0; j--) {
				const prev = out[j];
				if (
					prev !== undefined &&
					pathKey(prev.path) === pk &&
					(prev.op === 'patch' || prev.op === 'upsert' || prev.op === 'remove') &&
					rowIdOf(prev) === op.id
				) {
					out.splice(j, 1);
				}
			}
			out.push(op);
			continue;
		}
		if (op.op === 'meta' || op.op === 'unset') {
			for (let j = out.length - 1; j >= 0; j--) {
				const prev = out[j];
				if (
					prev !== undefined &&
					pathKey(prev.path) === pk &&
					(prev.op === 'meta' || prev.op === 'unset') &&
					prev.key === op.key
				) {
					out.splice(j, 1);
				}
			}
			out.push(op);
			continue;
		}
		out.push(op);
	}
	return out;
}
