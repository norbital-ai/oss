import { Predicate, Schema } from 'effect';
import type { Json } from '@norbital-ai/store';
import { KindSchema as FieldSpec } from '@norbital-ai/store/kind';
import type {
	PermissionScope,
	RecordCapabilities,
	RecordParentContext,
	RecordPermissions,
	RestorePreview
} from '@norbital-ai/ui';

export type {
	PermissionScope,
	RecordCapabilities,
	RecordPermissions,
	RecordRestriction,
	RecordParentContext,
	RestorePreview,
	RestoreSkip
} from '@norbital-ai/ui';
const jsonArray = (value: Json | undefined): value is readonly Json[] => Array.isArray(value);
const RowCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
/** A row's resolved label: the engine answers it on every read level, related rows included. */
export const RowLabelField = { $label: Schema.optionalKey(Schema.NullOr(Schema.String)) };
/** Native root-row state shared by query answers and declared row outputs. */
export const RowStateFields = {
	...RowLabelField,
	$sync: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({
		status: Schema.Literals(['pending', 'ok', 'failed']), message: Schema.optionalKey(Schema.String)
	}))),
	$approval: Schema.optionalKey(Schema.Struct({
		request_id: Schema.String,
		state: Schema.Literals(['Pending', 'ChangesRequested']),
		step: RowCount,
		steps: Schema.Array(Schema.Struct({ name: Schema.String, teams: Schema.Array(Schema.String), users: Schema.Array(Schema.String) })),
		requested_by: Schema.String,
		pending_delete: Schema.optionalKey(Schema.Literal(true))
	}))
};
const Reason = Schema.Literals([
	'no_grant',
	'state_locked',
	'sync_owned',
	'owned_parent',
	'owned_parent_locked',
	'under_approval'
]);
const Operation = Schema.Struct({
	allowed: Schema.Boolean,
	proposal: Schema.Boolean,
	reasons: Schema.Array(Reason)
});
/** Current-row advice only; write admission still checks post-images, write callbacks and database constraints. */
export const RecordCapabilitiesSchema: Schema.Codec<RecordCapabilities> = Schema.Struct({
	model: Schema.NonEmptyString,
	id: Schema.NonEmptyString,
	revision: Schema.Int,
	fields: Schema.Record(
		Schema.String,
		Schema.Struct({
			writable: Schema.Boolean,
			proposal: Schema.Boolean,
			reasons: Schema.Array(Reason)
		})
	),
	update: Operation,
	delete: Operation,
	moves: Schema.Record(Schema.String, Schema.Array(Schema.String)),
	proposal_moves: Schema.Record(Schema.String, Schema.Array(Schema.String))
});
export const RecordPermissionsSchema: Schema.Codec<RecordPermissions> = Schema.Record(
	Schema.String,
	Schema.Record(Schema.String, Schema.NullOr(RecordCapabilitiesSchema))
);
const Parent: Schema.Codec<RecordParentContext> = Schema.Struct({
	model: Schema.NonEmptyString,
	id: Schema.NonEmptyString,
	relation: Schema.NonEmptyString
});
export const PermissionScopeSchema: Schema.Codec<PermissionScope> = Schema.Union([
	Schema.Literal(true),
	Schema.Struct({ parent: Parent })
]);
/** The rows judged in one pass: one read and one guest run judge them all. */
export const JUDGED_ROWS = 10;
type AnsweredRow = { readonly key: string; readonly root: string; readonly id: string; readonly row: Json };
/** A query answer's records, root by root (`key` names one across roots); an aggregate root answers none. */
export function answered_rows(answer: Json | undefined): readonly AnsweredRow[] {
	if (!Predicate.isObject(answer)) return [];
	return Object.entries<Json>(answer).flatMap(([root, page]) => {
		const rows = Predicate.isObject(page) && 'rows' in page ? page['rows'] : undefined;
		return !jsonArray(rows)
			? []
			: rows.flatMap((row): AnsweredRow[] => {
					const id = Predicate.isObject(row) && 'id' in row ? row['id'] : undefined;
					return typeof id === 'string' ? [{ key: `${root}\u0000${id}`, root, id, row }] : [];
				});
	});
}
/** Their ids by root. */
export const ids_by_root = (rows: readonly AnsweredRow[]): { readonly [root: string]: readonly string[] } =>
	Object.fromEntries(
		[...Map.groupBy(rows, ({ root }) => root)].map(([root, group]) => [root, group.map(({ id }) => id)])
	);
const Change = { field: Schema.String, current: Schema.Json, restored: Schema.Json };
/** Historical changes retain their own schema version and wire values, including removed names and changed kinds. */
export const HistoryRevisionSchema = Schema.Struct({
	revision: Schema.Int,
	at: Schema.NullOr(Schema.String),
	actor: Schema.NullOr(Schema.Struct({ kind: Schema.String, id: Schema.String })),
	cause: Schema.Literals(['direct', 'cascade', 'derived', 'seed', 'erased', 'restored']),
	restored_from: Schema.NullOr(Schema.Int),
	approval: Schema.NullOr(Schema.Struct({ request: Schema.String, state: Schema.NullOr(Schema.String) })),
	changed: Schema.Record(Schema.String, Schema.Json),
	schema_version: Schema.String,
	incompatible: Schema.Array(Schema.String),
	valid: Schema.Boolean
});
export const HistorySnapshotSchema = Schema.Struct({
	model: Schema.String,
	record: Schema.String,
	revision: Schema.Int,
	at: Schema.NullOr(Schema.String),
	schema_version: Schema.String,
	fields: Schema.Record(Schema.String, FieldSpec),
	values: Schema.Record(Schema.String, Schema.Json),
	compatible: Schema.Record(Schema.String, Schema.Json),
	incompatible: Schema.Array(Schema.String)
});
/** `history.preview`'s answer: advice for one restore; `history.restore` recomputes it before writing. */
export const RestorePreviewSchema: Schema.Codec<RestorePreview> = Schema.Struct({
	model: Schema.String,
	record: Schema.String,
	revision: Schema.Int,
	live: Schema.Int,
	changes: Schema.Array(Schema.Struct({ ...Change, approval: Schema.Boolean })),
	skipped: Schema.Array(
		Schema.Struct({
			...Change,
			reason: Schema.Literals([
				'deleted_target',
				'read_only',
				'no_grant',
				'state_locked',
				'definition_changed',
				'incompatible'
			])
		})
	)
});
