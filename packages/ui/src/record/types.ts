import type { UiContext } from '../client/contract.js';
import type { Component } from 'svelte';
import type { Json } from '@norbital-ai/store';
import type { RecordOf, InsertOf } from '../model/types.js';
/** Native advisory capabilities of the current record; saving always rechecks the backend rules. */
export type RecordRestriction =
	| 'no_grant'
	| 'state_locked'
	/** A read-only sync owns the field. */
	| 'sync_owned'
	| 'owned_parent'
	| 'owned_parent_locked'
	/** An open approval request holds the record; only its current approvers or (changes requested) its requester edit. */
	| 'under_approval';
/** The parent record and the child relation a record is edited through. */
export type RecordParentContext = {
	readonly model: string;
	readonly id: string;
	readonly relation: string;
};
/** Read-filtered field and operation permissions, proposal eligibility and restriction reasons for one revision. */
export type RecordCapabilities = {
	model: string;
	id: string;
	revision: number;
	fields: Readonly<
		Record<string, { writable: boolean; proposal: boolean; reasons: readonly RecordRestriction[] }>
	>;
	update: { allowed: boolean; proposal: boolean; reasons: readonly RecordRestriction[] };
	delete: { allowed: boolean; proposal: boolean; reasons: readonly RecordRestriction[] };
	moves: Readonly<Record<string, readonly string[]>>;
	proposal_moves: Readonly<Record<string, readonly string[]>>;
};
/**
 * The permissions of a read's rows, by root and row id: absent while a row is still being judged, `null` for one the
 * caller may not read or that is no child of the scope's parent.
 */
export type RecordPermissions = {
	readonly [root: string]: { readonly [id: string]: RecordCapabilities | null };
};
/** How a read's rows are judged: as records of their own (`true`), or as children edited through their parent. */
export type PermissionScope = true | { readonly parent: RecordParentContext };
/** Why a past value is not written back by a per-record restore. */
export type RestoreSkip =
	| 'deleted_target'
	| 'read_only'
	| 'no_grant'
	| 'state_locked'
	| 'definition_changed'
	| 'incompatible';
/**
 * `history.preview`: what restoring past `revision` would write over the live record (`live`), field by field, and
 * what it leaves alone and why. `approval`: that field's write routes to an approval rather than committing.
 */
export type RestorePreview = {
	model: string;
	record: string;
	revision: number;
	live: number;
	changes: readonly { field: string; current: Json; restored: Json; approval: boolean }[];
	skipped: readonly {
		field: string;
		reason: RestoreSkip;
		current: Json;
		restored: Json;
	}[];
};
/** What a `+representation.svelte` receives, `{ view: RecordView<'<model>'> }`. */
export type RecordView<C extends string = string, R extends object = RecordOf<C>> =
	| {
			readonly model: C;
			readonly mode: 'view' | 'edit';
			readonly record: R;
			readonly capabilities?: RecordCapabilities;
			/** Narrows `view.record` to a tighter policy context (returns the same view object at runtime). */
			readonly for?: (...args: never[]) => unknown;
	  }
	| {
			readonly model: C;
			readonly mode: 'create';
			readonly values: Partial<InsertOf<C>>;
			/** Narrows `view` to a tighter policy context (returns the same view object at runtime). */
			readonly for?: (...args: never[]) => unknown;
	  };
/** A model's `+representation.svelte`, loaded on first use. */
export type RepresentationLoader = () => Promise<{
	default: Component<{ view: RecordView; ctx: UiContext }>;
}>;
