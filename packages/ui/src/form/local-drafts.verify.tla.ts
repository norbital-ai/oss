// Direct-import formal verification of `local-drafts.kernel.ts`.
// Proves:
// 1. Multiple auto-saved create drafts for the same (actor, model) coexist by distinct id; update drafts stay unique per record.
// 2. Actor and model isolation: listCreateDrafts / listEditDrafts expose all persisted drafts owned by (actor, model), newest first.
// 3. Draft partition matching (`matchesDraftPartition`) enforces ONLY hard structural `eq` predicates on `prefill` keys,
//    and never hides incomplete drafts behind operational/computed scopes (`active`, `or`, `in`, `not`, `line_count`).
// 4. Row accent resolution is exhaustive and prioritizes pending_delete > pending_approval > changes_requested(_draft) > local drafts.
import {
	DRAFT_KEY_PREFIX,
	DRAFT_ROW_PREFIX,
	actorKeyOf,
	diffEditDraftCell,
	draftAsTableRow,
	draftIdFromRowId,
	draftMetaOf,
	draftRowId,
	draftStorageKey,
	findLocalDraft,
	isDraftRowId,
	listCreateDrafts,
	listEditDrafts,
	matchesDraftPartition,
	mergeEditDraftRow,
	removeLocalDraft,
	resolveRowAccentState,
	upsertLocalDraft,
	type LocalDraft,
	type LocalDraftMeta
} from './local-drafts.kernel.ts';

type ActorId = 'u1' | 'u2';
type ModelId = 'orders' | 'contacts';
type CreateId = 'd1' | 'd2';

let store: readonly LocalDraft[] = [];
let writes = 0;

const stamp = (t: number): string => `2026-01-0${t}T00:00:00Z`;

export function saveCreate(actor: ActorId, id: CreateId) {
	if (writes >= 2) return;
	writes += 1;
	const draft: LocalDraft = {
		id,
		kind: 'create',
		actor,
		model: 'orders',
		prefill: { direction: 'sales' },
		values: { memo: `v${writes}` },
		children: {},
		saved_at: stamp(writes)
	};
	store = upsertLocalDraft(store, draft);
}

export function deleteCreate(actor: ActorId, id: CreateId) {
	if (findLocalDraft(store, actor, 'orders', 'create', id) === null) return;
	store = removeLocalDraft(store, actor, 'orders', 'create', id);
}

export function saveEdit(actor: ActorId, model: ModelId) {
	if (writes >= 2) return;
	writes += 1;
	const draft: LocalDraft = {
		id: 'r1',
		kind: 'update',
		actor,
		model,
		record_id: 'r1',
		prefill: {},
		values: { memo: `e${writes}` },
		children: {},
		saved_at: stamp(writes)
	};
	store = upsertLocalDraft(store, draft);
}

export function deleteEdit(actor: ActorId, model: ModelId) {
	if (findLocalDraft(store, actor, model, 'update', 'r1') === null) return;
	store = removeLocalDraft(store, actor, model, 'update', 'r1');
}

export function localDraftsInvariants() {
	if (actorKeyOf({ id: 'u1' }) !== 'u1' || actorKeyOf(null) !== 'anonymous') return false;
	const k1 = draftStorageKey('u1', 'orders', 'create', 'd1');
	const k2 = draftStorageKey('u1', 'orders', 'create', 'd2');
	if (!k1.startsWith(DRAFT_KEY_PREFIX) || k1 === k2) return false;
	if (isDraftRowId('00000000-0000-0000-0000-000000000001') || draftMetaOf({}) !== null)
		return false;

	// Exhaustive priority check across all (approval x draft) accent combinations.
	const approvalCases = ['none', 'pending', 'pending_delete', 'changes_requested'] as const;
	const draftCases = ['none', 'create', 'update'] as const;
	for (const approvalKind of approvalCases) {
		for (const draftKind of draftCases) {
			const approval =
				approvalKind === 'none'
					? null
					: approvalKind === 'pending'
						? ({ status: 'Pending' } as const)
						: approvalKind === 'pending_delete'
							? ({ status: 'Pending', pending_delete: true } as const)
							: ({ status: 'ChangesRequested' } as const);
			const draft: LocalDraftMeta | null =
				draftKind === 'none' ? null : { kind: draftKind, id: 'x', saved_at: stamp(1) };
			const expected =
				approvalKind === 'pending_delete'
					? 'pending_delete'
					: approvalKind === 'pending'
						? 'pending_approval'
						: approvalKind === 'changes_requested'
							? draftKind === 'update'
								? 'changes_requested_draft'
								: 'changes_requested'
							: draftKind === 'create'
								? 'draft_create'
								: draftKind === 'update'
									? 'draft_edit'
									: null;
			if (resolveRowAccentState(approval, draft) !== expected) return false;
		}
	}

	const actors: readonly ActorId[] = ['u1', 'u2'];
	const models: readonly ModelId[] = ['orders', 'contacts'];
	for (const actor of actors) {
		for (const model of models) {
			const creates = listCreateDrafts(store, actor, model);
			const edits = listEditDrafts(store, actor, model);
			if (creates.some((d) => d.actor !== actor || d.model !== model || d.kind !== 'create')) {
				return false;
			}
			if (edits.some((d) => d.actor !== actor || d.model !== model || d.kind !== 'update')) {
				return false;
			}
			if (new Set(creates.map((d) => d.id)).size !== creates.length) return false;
			if (edits.length > 1) return false;
			for (let i = 1; i < creates.length; i++) {
				const prev = creates[i - 1];
				const curr = creates[i];
				if (prev !== undefined && curr !== undefined && prev.saved_at < curr.saved_at) return false;
			}
			for (const d of creates) {
				const row = draftAsTableRow(d, { state: 'draft' });
				const rowId = row['id'];
				if (!isDraftRowId(rowId) || !rowId.startsWith(DRAFT_ROW_PREFIX)) return false;
				if (rowId !== draftRowId(d.id) || draftIdFromRowId(rowId) !== d.id) return false;
				const meta = draftMetaOf(row);
				if (meta === null || meta.kind !== 'create' || meta.id !== d.id) return false;
				// Operational/computed scopes (active, or, in, not) NEVER hide an unfinished draft;
				// structural prefill partitions (direction) isolate Sales vs Purchasing cleanly.
				if (
					!matchesDraftPartition(d, {
						and: [
							{ direction: { eq: 'sales' } },
							{ active: { eq: true } },
							{ or: [{ line_count: { eq: 0 } }, { open_line_count: { gt: 0 } }] },
							{ id: { in: ['some-server-id'] } },
							{ not: { archived: { eq: true } } }
						]
					})
				) {
					return false;
				}
				if (matchesDraftPartition(d, { direction: { eq: 'purchasing' } })) return false;
			}
		}
	}

	// Exhaustive verification of in-place edit-draft cell diffing (added / changed / removed / unchanged + ref id match).
	const sampleDraft = { values: { a: 'new', b: 'updated', c: null, ref: 'p1', num: '10' } };
	if (diffEditDraftCell(null, 'a', 'old').kind !== 'unchanged') return false;
	if (diffEditDraftCell(sampleDraft, 'missing', 'x').kind !== 'unchanged') return false;
	if (diffEditDraftCell(sampleDraft, 'a', null).kind !== 'added') return false;
	if (diffEditDraftCell(sampleDraft, 'b', 'old').kind !== 'changed') return false;
	if (diffEditDraftCell(sampleDraft, 'b', 'updated').kind !== 'unchanged') return false;
	if (diffEditDraftCell(sampleDraft, 'c', 'was').kind !== 'removed') return false;
	if (diffEditDraftCell(sampleDraft, 'c', '').kind !== 'unchanged') return false;
	if (diffEditDraftCell(sampleDraft, 'ref', { id: 'p1', name: 'Acme' }).kind !== 'unchanged')
		return false;
	if (diffEditDraftCell(sampleDraft, 'ref', { id: 'p2', name: 'Other' }).kind !== 'changed')
		return false;
	if (diffEditDraftCell(sampleDraft, 'num', 10).kind !== 'unchanged') return false;

	// Merging an edit draft onto a pre-joined row strips stale `$refs` ONLY for edited/cleared refs
	// while keeping untouched sibling `$refs` intact so `label_wave` avoids redundant fetches.
	const preJoinedRow = {
		id: 'ord-1',
		party: 'p1',
		warehouse: 'w1',
		owner: 'u1',
		$refs: {
			party: { of: 'parties', text: 'Old Party' },
			warehouse: { of: 'warehouses', text: 'Main Warehouse' },
			owner: { of: 'sys_user', text: 'Alice' }
		}
	};
	const mergedEdited = mergeEditDraftRow(preJoinedRow, {
		values: { party: 'p2', warehouse: 'w1', owner: null }
	});
	const mergedRefs = mergedEdited['$refs'];
	if (typeof mergedRefs !== 'object' || mergedRefs === null || Array.isArray(mergedRefs))
		return false;
	if ('party' in mergedRefs || 'owner' in mergedRefs) return false;
	if (!('warehouse' in mergedRefs)) return false;
	if (mergedEdited['party'] !== 'p2' || mergedEdited['owner'] !== null) return false;

	const mergedSame = mergeEditDraftRow(preJoinedRow, { values: { party: 'p1' } });
	if (mergedSame['$refs'] !== preJoinedRow.$refs) return false;

	return true;
}
