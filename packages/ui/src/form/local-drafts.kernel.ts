// Pure zero-dep kernel for multi-draft local storage, synthetic table draft rows, and row accent state resolution.
import type { Value } from '@norbital-ai/store/kind';
import type { RowApproval } from '../client/contract.js';
import type { ChildOperation } from './child-operations.js';

export const DRAFT_KEY_PREFIX = 'norbital.draft.v1:';
export const DRAFT_ROW_PREFIX = '__norbital_draft__:';

/** A persisted local form draft owned by one actor for one model (either a new creation or an edit to a record). */
export type LocalDraft = {
	readonly id: string;
	readonly kind: 'create' | 'update';
	readonly actor: string;
	readonly model: string;
	readonly record_id?: string;
	readonly prefill: Readonly<Record<string, Value>>;
	readonly values: Readonly<Record<string, Value>>;
	readonly children: Readonly<Record<string, readonly ChildOperation[]>>;
	readonly overrides?: readonly string[];
	readonly saved_at: string;
	/** `true` when explicitly saved via "Save as draft", making it appear in tables and row accents. */
	readonly explicit: boolean;
};

/** Metadata attached to a table row (`$draft`) or passed to `ApprovalAccent` when a local draft applies. */
export type LocalDraftMeta = {
	readonly kind: 'create' | 'update';
	readonly id: string;
	readonly saved_at: string;
};

/**
 * Exhaustive right-hand accent state for a record row or card, ordered by operational urgency:
 * pending deletion > pending approval > changes requested (+ optional edit draft) > local create/edit draft.
 */
export type RowAccentState =
	| 'pending_delete'
	| 'pending_approval'
	| 'changes_requested_draft'
	| 'changes_requested'
	| 'draft_create'
	| 'draft_edit';

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Stable actor scope key for localStorage isolation between accounts in the same browser. */
export function actorKeyOf(actor: unknown): string {
	if (isRecord(actor) && typeof actor['id'] === 'string' && actor['id'].trim() !== '') {
		return actor['id'].trim();
	}
	return 'anonymous';
}

/** Deterministic localStorage key for one draft. */
export function draftStorageKey(
	actor: string,
	model: string,
	kind: 'create' | 'update',
	id: string
): string {
	return `${DRAFT_KEY_PREFIX}${encodeURIComponent(actor)}:${encodeURIComponent(model)}:${kind}:${encodeURIComponent(id)}`;
}

/** Synthetic table row id for a local create draft; guaranteed distinct from server UUIDs. */
export function draftRowId(draftId: string): string {
	return `${DRAFT_ROW_PREFIX}${draftId}`;
}

/** Whether a row id belongs to a local draft row rather than a committed server record. */
export function isDraftRowId(id: unknown): id is string {
	return (
		typeof id === 'string' && id.startsWith(DRAFT_ROW_PREFIX) && id.length > DRAFT_ROW_PREFIX.length
	);
}

/** Extracts the underlying draft id from a synthetic draft row id, or `null`. */
export function draftIdFromRowId(id: string): string | null {
	return isDraftRowId(id) ? id.slice(DRAFT_ROW_PREFIX.length) : null;
}

const sameDraftSlot = (a: LocalDraft, b: LocalDraft): boolean => {
	if (a.actor !== b.actor || a.model !== b.model || a.kind !== b.kind) return false;
	if (a.kind === 'update' && a.record_id !== undefined && b.record_id !== undefined) {
		return a.record_id === b.record_id || a.id === b.id;
	}
	return a.id === b.id;
};

/**
 * Inserts or updates a local draft in `store`.
 * Multiple `'create'` drafts for the same `(actor, model)` coexist by distinct `id`;
 * `'update'` drafts remain unique per `(actor, model, record_id)`.
 */
export function upsertLocalDraft(
	store: readonly LocalDraft[],
	draft: LocalDraft
): readonly LocalDraft[] {
	let replaced = false;
	const next: LocalDraft[] = [];
	for (const entry of store) {
		if (sameDraftSlot(entry, draft)) {
			if (!replaced) {
				next.push(draft);
				replaced = true;
			}
			continue;
		}
		next.push(entry);
	}
	if (!replaced) next.push(draft);
	return next;
}

/** Removes the matching draft from `store`, leaving all other drafts untouched. */
export function removeLocalDraft(
	store: readonly LocalDraft[],
	actor: string,
	model: string,
	kind: 'create' | 'update',
	id: string
): readonly LocalDraft[] {
	return store.filter(
		(entry) =>
			!(
				entry.actor === actor &&
				entry.model === model &&
				entry.kind === kind &&
				(entry.id === id || (kind === 'update' && entry.record_id === id))
			)
	);
}

/** Finds a single draft by `(actor, model, kind, id)`, whether explicit or implicit. */
export function findLocalDraft(
	store: readonly LocalDraft[],
	actor: string,
	model: string,
	kind: 'create' | 'update',
	id: string
): LocalDraft | null {
	for (const entry of store) {
		if (
			entry.actor === actor &&
			entry.model === model &&
			entry.kind === kind &&
			(entry.id === id || (kind === 'update' && entry.record_id === id))
		) {
			return entry;
		}
	}
	return null;
}

const compareDraftOrder = (a: LocalDraft, b: LocalDraft): number => {
	if (a.saved_at !== b.saved_at) return a.saved_at > b.saved_at ? -1 : 1;
	if (a.id !== b.id) return a.id < b.id ? -1 : 1;
	return 0;
};

/** Explicitly saved `'create'` drafts for `(actor, model)`, newest first. */
export function listCreateDrafts(
	store: readonly LocalDraft[],
	actor: string,
	model: string
): readonly LocalDraft[] {
	return store
		.filter((d) => d.actor === actor && d.model === model && d.kind === 'create' && d.explicit)
		.sort(compareDraftOrder);
}

/** Explicitly saved `'update'` drafts for `(actor, model)`, newest first. */
export function listEditDrafts(
	store: readonly LocalDraft[],
	actor: string,
	model: string
): readonly LocalDraft[] {
	return store
		.filter((d) => d.actor === actor && d.model === model && d.kind === 'update' && d.explicit)
		.sort(compareDraftOrder);
}

/** Projects a local create draft into a table row carrying synthetic `id`, optional default fields, and `$draft` metadata. */
export function draftAsTableRow(
	draft: LocalDraft,
	defaults?: Readonly<Record<string, Value>>
): Record<string, Value> {
	const meta: LocalDraftMeta = {
		kind: draft.kind,
		id: draft.id,
		saved_at: draft.saved_at
	};
	return {
		...(defaults ?? {}),
		...draft.prefill,
		...draft.values,
		id: draftRowId(draft.id),
		$draft: meta
	};
}

const sameValue = (a: unknown, b: unknown): boolean => {
	if (a === b) return true;
	if (a == null || b == null) return a == null && b == null;
	if (typeof a !== typeof b) return false;
	if (typeof a === 'object') return JSON.stringify(a) === JSON.stringify(b);
	return false;
};

const pathValue = (row: Readonly<Record<string, unknown>>, path: string): unknown => {
	if (path in row) return row[path];
	let cur: unknown = row;
	for (const part of path.split('.')) {
		if (!isRecord(cur)) return undefined;
		cur = cur[part];
	}
	return cur;
};

/**
 * Evaluates a table scope `Where` clause against a synthetic draft row so a Sales Order draft
 * appears only in the Sales Orders table (`direction = 'sales'`) and never leaks into Purchase Orders.
 */
export function matchesDraftWhere(row: Readonly<Record<string, unknown>>, where: unknown): boolean {
	if (!isRecord(where)) return true;
	for (const [key, cond] of Object.entries(where)) {
		if (cond === undefined) continue;
		if (key === 'and') {
			if (Array.isArray(cond) && !cond.every((sub) => matchesDraftWhere(row, sub))) return false;
			continue;
		}
		if (key === 'or') {
			if (Array.isArray(cond) && !cond.some((sub) => matchesDraftWhere(row, sub))) return false;
			continue;
		}
		if (key === 'not') {
			if (isRecord(cond) && matchesDraftWhere(row, cond)) return false;
			continue;
		}
		if (!isRecord(cond)) continue;
		const actual = pathValue(row, key);
		if ('eq' in cond && !sameValue(actual, cond['eq'])) return false;
		if ('ne' in cond && sameValue(actual, cond['ne'])) return false;
		if ('in' in cond && Array.isArray(cond['in'])) {
			if (!cond['in'].some((candidate) => sameValue(actual, candidate))) return false;
		}
		if ('not_in' in cond && Array.isArray(cond['not_in'])) {
			if (cond['not_in'].some((candidate) => sameValue(actual, candidate))) return false;
		}
		if ('is_null' in cond && typeof cond['is_null'] === 'boolean') {
			const isNull = actual === null || actual === undefined;
			if (cond['is_null'] !== isNull) return false;
		}
	}
	return true;
}

/** Extracts validated `$draft` metadata from a row, or `null` when absent. */
export function draftMetaOf(row: unknown): LocalDraftMeta | null {
	if (!isRecord(row) || !isRecord(row['$draft'])) return null;
	const raw = row['$draft'];
	const kind = raw['kind'];
	const id = raw['id'];
	const saved_at = raw['saved_at'];
	if (
		(kind !== 'create' && kind !== 'update') ||
		typeof id !== 'string' ||
		id.trim() === '' ||
		typeof saved_at !== 'string'
	) {
		return null;
	}
	return { kind, id, saved_at };
}

/**
 * Resolves the single authoritative RHS accent state for a record row/card.
 * Pending approval (especially pending deletion) always supersedes local edit drafts;
 * ChangesRequested combined with a local edit draft produces `'changes_requested_draft'`.
 */
export function resolveRowAccentState(
	approval: Pick<RowApproval, 'status' | 'pending_delete'> | null,
	draft: LocalDraftMeta | null
): RowAccentState | null {
	if (approval !== null) {
		if (approval.status === 'Pending') {
			return approval.pending_delete === true ? 'pending_delete' : 'pending_approval';
		}
		return draft?.kind === 'update' ? 'changes_requested_draft' : 'changes_requested';
	}
	if (draft !== null) {
		return draft.kind === 'create' ? 'draft_create' : 'draft_edit';
	}
	return null;
}
