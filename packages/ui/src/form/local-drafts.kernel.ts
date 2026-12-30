// Pure zero-dep kernel for auto-saved multi-draft local storage, synthetic table/board draft rows, and row accent state resolution.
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
};

/** Metadata attached to a table/board draft row (`$draft`) or passed to `ApprovalAccent` when a local draft applies. */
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

const isValueRecord = (value: Value | undefined): value is Readonly<Record<string, Value>> =>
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

/** Synthetic table/board row id for a local create draft; guaranteed distinct from server UUIDs. */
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

/** Finds a single draft by `(actor, model, kind, id)`. */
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

/** Persisted `'create'` drafts for `(actor, model)`, newest first. */
export function listCreateDrafts(
	store: readonly LocalDraft[],
	actor: string,
	model: string
): readonly LocalDraft[] {
	return store
		.filter((d) => d.actor === actor && d.model === model && d.kind === 'create')
		.sort(compareDraftOrder);
}

/** Persisted `'update'` drafts for `(actor, model)`, newest first. */
export function listEditDrafts(
	store: readonly LocalDraft[],
	actor: string,
	model: string
): readonly LocalDraft[] {
	return store
		.filter((d) => d.actor === actor && d.model === model && d.kind === 'update')
		.sort(compareDraftOrder);
}

/** Projects a local create draft into a table/board row carrying synthetic `id`, optional default fields, and `$draft` metadata. */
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

/**
 * Checks only hard structural `eq` partition predicates in `where` whose fields exist in `draft.prefill`
 * (e.g. `direction = 'sales'` vs `'purchasing'`, or parent FK `order = <id>` on child tabs).
 * User filters, search, date ranges, `or`/`not`/`in`, and operational/computed scopes (`active`, `line_count`,
 * `open_line_count`, `at_risk`, etc.) are intentionally ignored so unfinished drafts always stay visible at the top.
 */
export function matchesDraftPartition(draft: Pick<LocalDraft, 'prefill'>, where: unknown): boolean {
	if (!isRecord(where)) return true;
	for (const [key, cond] of Object.entries(where)) {
		if (cond === undefined) continue;
		if (key === 'and') {
			if (Array.isArray(cond) && !cond.every((sub) => matchesDraftPartition(draft, sub))) {
				return false;
			}
			continue;
		}
		if (key === 'or' || key === 'not') continue;
		if (!isRecord(cond) || !('eq' in cond)) continue;
		if (!Object.hasOwn(draft.prefill, key)) continue;
		if (!sameValue(draft.prefill[key], cond['eq'])) return false;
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
 * Single-cell diff between a live record value and an auto-saved local edit draft.
 * Drives in-place table cell highlighting (green for added/changed, red for removed) without wrapping.
 */
export type CellDraftDiff =
	| { readonly kind: 'unchanged' }
	| { readonly kind: 'added'; readonly next: Value }
	| { readonly kind: 'changed'; readonly prev: Value; readonly next: Value }
	| { readonly kind: 'removed'; readonly prev: Value };

const isEmptyCellValue = (value: unknown): boolean =>
	value === undefined || value === null || value === '';

const normalizedCellScalar = (value: unknown): unknown => {
	if (isEmptyCellValue(value)) return null;
	if (isRecord(value) && typeof value['id'] === 'string' && value['id'].trim() !== '') {
		return value['id'];
	}
	return value;
};

const sameCellValue = (liveValue: unknown, draftValue: unknown): boolean => {
	const a = normalizedCellScalar(liveValue);
	const b = normalizedCellScalar(draftValue);
	if (a === b) return true;
	if (a === null || b === null) return false;
	if (
		(typeof a === 'number' && typeof b === 'string') ||
		(typeof a === 'string' && typeof b === 'number')
	) {
		const numA = Number(a);
		const numB = Number(b);
		if (
			!Number.isNaN(numA) &&
			!Number.isNaN(numB) &&
			String(a).trim() !== '' &&
			String(b).trim() !== ''
		) {
			return numA === numB;
		}
	}
	return sameValue(a, b);
};

/** Computes the in-place diff for one table column given an existing record's active edit draft. */
export function diffEditDraftCell(
	draft: Pick<LocalDraft, 'values'> | null | undefined,
	field: string,
	liveValue: Value | undefined
): CellDraftDiff {
	if (draft === null || draft === undefined || !Object.hasOwn(draft.values, field)) {
		return { kind: 'unchanged' };
	}
	const next = draft.values[field];
	if (sameCellValue(liveValue, next)) {
		return { kind: 'unchanged' };
	}
	const liveEmpty = isEmptyCellValue(liveValue);
	const nextEmpty = isEmptyCellValue(next);
	if (liveEmpty && !nextEmpty && next !== undefined) {
		return { kind: 'added', next };
	}
	if (!liveEmpty && liveValue !== undefined && nextEmpty) {
		return { kind: 'removed', prev: liveValue };
	}
	if (!nextEmpty && liveValue !== undefined && next !== undefined) {
		return { kind: 'changed', prev: liveValue, next };
	}
	return { kind: 'unchanged' };
}

/**
 * Merges an active edit draft onto a live table row while stripping stale `$refs` entries for any
 * field whose value changed in the draft, so `label_wave` and `labelled` resolve fresh target labels
 * for edited relations instead of reusing the original server row's pre-joined `$refs` entry.
 */
export function mergeEditDraftRow(
	row: Readonly<Record<string, Value>>,
	draft: Pick<LocalDraft, 'values'>
): Record<string, Value> {
	const merged: Record<string, Value> = { ...row, ...draft.values };
	const rawRefs = row['$refs'];
	if (!isValueRecord(rawRefs)) return merged;
	let nextRefs: Record<string, Value> | null = null;
	for (const key of Object.keys(rawRefs)) {
		if (!Object.hasOwn(draft.values, key)) continue;
		if (diffEditDraftCell(draft, key, row[key]).kind === 'unchanged') continue;
		if (nextRefs === null) {
			nextRefs = {};
			for (const [k, v] of Object.entries(rawRefs)) {
				if (k !== key) nextRefs[k] = v;
			}
		} else {
			delete nextRefs[key];
		}
	}
	if (nextRefs !== null) merged['$refs'] = nextRefs;
	return merged;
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
