// Reactive browser localStorage store for local form drafts (multiple create drafts + per-record edit drafts).
import { Option, Schema } from 'effect';
import { ChildOperationSchema } from './child-operations.js';
import {
	DRAFT_KEY_PREFIX,
	actorKeyOf,
	draftStorageKey,
	findLocalDraft,
	listCreateDrafts,
	listEditDrafts,
	type LocalDraft,
	type LocalDraftMeta
} from './local-drafts.kernel.js';

const LocalDraftSchema = Schema.Struct({
	id: Schema.String,
	kind: Schema.Literals(['create', 'update']),
	actor: Schema.String,
	model: Schema.String,
	record_id: Schema.optionalKey(Schema.String),
	prefill: Schema.Record(Schema.String, Schema.Json),
	values: Schema.Record(Schema.String, Schema.Json),
	children: Schema.Record(Schema.String, Schema.Array(ChildOperationSchema)),
	overrides: Schema.optionalKey(Schema.Array(Schema.String)),
	saved_at: Schema.String
});

const decodeLocalDraft = Schema.decodeUnknownOption(LocalDraftSchema);

let version = $state(0);
let listening = false;

function storage(): Storage | null {
	try {
		return typeof localStorage === 'undefined' ? null : localStorage;
	} catch {
		return null;
	}
}

function ensureListener(): void {
	if (listening || typeof window === 'undefined') return;
	listening = true;
	window.addEventListener('storage', (event) => {
		if (event.key === null || event.key.startsWith(DRAFT_KEY_PREFIX)) {
			version++;
		}
	});
}

function readAllDrafts(): readonly LocalDraft[] {
	ensureListener();
	void version;
	const store = storage();
	if (store === null) return [];
	const drafts: LocalDraft[] = [];
	const corruptKeys: string[] = [];
	try {
		for (let i = 0; i < store.length; i++) {
			const key = store.key(i);
			if (key === null || !key.startsWith(DRAFT_KEY_PREFIX)) continue;
			const raw = store.getItem(key);
			if (raw === null) continue;
			try {
				const parsed: unknown = JSON.parse(raw);
				const decoded = Option.getOrNull(decodeLocalDraft(parsed));
				if (decoded === null) {
					corruptKeys.push(key);
				} else {
					drafts.push(decoded);
				}
			} catch (cause) {
				console.warn('Discarding corrupt local draft', key, cause);
				corruptKeys.push(key);
			}
		}
		for (const key of corruptKeys) {
			try {
				store.removeItem(key);
			} catch {
				// fuselage-check:allow empty-catch -- localStorage security denial leaves nothing to remove
			}
		}
	} catch {
		// fuselage-check:allow empty-catch -- localStorage security denial degrades cleanly to no local drafts
	}
	return drafts;
}

/** Saves (creates or updates) a local draft in browser storage and notifies reactive readers. */
export function saveLocalDraft(draft: LocalDraft): boolean {
	const store = storage();
	if (store === null) return false;
	const key = draftStorageKey(draft.actor, draft.model, draft.kind, draft.id);
	try {
		store.setItem(key, JSON.stringify(draft));
		version++;
		return true;
	} catch {
		return false;
	}
}

/** Removes a local draft (and any legacy nested child keys sharing its prefix) from browser storage. */
export function deleteLocalDraft(
	actor: unknown,
	model: string,
	kind: 'create' | 'update',
	id: string
): void {
	const store = storage();
	if (store === null) return;
	const actorKey = typeof actor === 'string' ? actor : actorKeyOf(actor);
	const key = draftStorageKey(actorKey, model, kind, id);
	try {
		store.removeItem(key);
		for (let i = store.length - 1; i >= 0; i--) {
			const k = store.key(i);
			if (k?.startsWith(`${key}/`)) store.removeItem(k);
		}
		version++;
	} catch {
		// fuselage-check:allow empty-catch -- localStorage security denial leaves nothing to clear
	}
}

/** Reads a specific draft for restoring a form. */
export function readLocalDraft(
	actor: unknown,
	model: string,
	kind: 'create' | 'update',
	id: string
): LocalDraft | null {
	const actorKey = typeof actor === 'string' ? actor : actorKeyOf(actor);
	return findLocalDraft(readAllDrafts(), actorKey, model, kind, id);
}

/** Reactive list of persisted create drafts for `(actor, model)`, newest first. */
export function localCreateDrafts(actor: unknown, model: string): readonly LocalDraft[] {
	if (model === '') return [];
	return listCreateDrafts(readAllDrafts(), actorKeyOf(actor), model);
}

/** Reactive map of full persisted edit drafts keyed by `record_id` for `(actor, model)`. */
export function localEditDraftsFullMap(
	actor: unknown,
	model: string
): ReadonlyMap<string, LocalDraft> {
	if (model === '') return new Map();
	const edits = listEditDrafts(readAllDrafts(), actorKeyOf(actor), model);
	const map = new Map<string, LocalDraft>();
	for (const d of edits) {
		const recId = d.record_id ?? d.id;
		map.set(recId, d);
	}
	return map;
}

/** Reactive map of persisted edit draft metadata keyed by `record_id` for `(actor, model)`. */
export function localEditDraftsMap(
	actor: unknown,
	model: string
): ReadonlyMap<string, LocalDraftMeta> {
	const map = new Map<string, LocalDraftMeta>();
	for (const [recId, d] of localEditDraftsFullMap(actor, model)) {
		map.set(recId, { kind: 'update', id: d.id, saved_at: d.saved_at });
	}
	return map;
}

/** Reactive lookup of a persisted edit draft for one record. */
export function localEditDraftOf(
	actor: unknown,
	model: string,
	recordId: string
): LocalDraftMeta | null {
	if (model === '' || recordId === '') return null;
	return localEditDraftsMap(actor, model).get(recordId) ?? null;
}
