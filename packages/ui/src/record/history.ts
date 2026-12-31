import type { Json } from '@norbital-ai/store';
import { equal_json, input_schema, type Kind, type Value } from '@norbital-ai/store/kind';
import { Result, Schema } from 'effect';
import type {
	ApprovalView,
	HistoryEntry,
	HistorySnapshot,
	ViewFuselage
} from '../client/contract.js';
import { humanize, msg } from '../text/messages.js';
/** A related model's records whose history joins the record's: those `where` selects, read through the viewer's scope. */
export type RecordHistorySource = { of: string; where?: Json; fields?: readonly string[] };
/** One record's history plus optional related-record history; no separate event store. */
export type RecordHistoryConfig = {
	fields?: readonly string[];
	sources?: readonly RecordHistorySource[];
};

const BOOKKEEPING = new Set([
	'id',
	'revision',
	'created_at',
	'created_by',
	'updated_at',
	'updated_by'
]);
export const historicalFields = (snapshot: HistorySnapshot) =>
	Object.entries(snapshot.values).filter(([field]) => !BOOKKEEPING.has(field));
/** Decode with the captured definition; unavailable custom renderers or malformed values display the captured JSON. */
export function historicalValue(kind: Kind | undefined, value: Json): { kind: Kind; value: Value } {
	if (kind === undefined || kind.kind === 'custom') return { kind: { kind: 'json' }, value };
	const decoded = Schema.decodeUnknownResult(input_schema(kind))(value);
	return Result.isSuccess(decoded)
		? { kind, value: decoded.success }
		: { kind: { kind: 'json' }, value };
}
/** One field a revision wrote: from the value an earlier revision left, unless none that is still kept tells it. */
export type FieldChange = { readonly field: string; readonly before?: Json; readonly after: Json };
/** One revision on the record header's timeline: when, by whom (`kind:id` split) and what it changed. */
export type Checkpoint = {
	revision: number;
	at: string | null;
	actor: { kind: string; id: string } | null;
	changes: readonly FieldChange[];
	/** The record as this revision left it, of the fields a kept revision tells. */
	values: { readonly [field: string]: Json };
	/** Why the revision was written, when not by a direct write (a cascade, derivation, seed, erasure or restore). */
	cause?: Exclude<HistoryEntry['cause'], 'direct'>;
	/** A per-record restore's source revision; `null` for any other write. */
	restored_from: number | null;
	/** The approval request this revision belongs to and that request's status now. */
	approval: HistoryEntry['approval'];
	/** Whether the revision still projects into today's representation (its schema and values still fit). */
	valid: boolean;
};
/** `fuselage.history`'s answer as checkpoints, oldest first; bookkeeping fields are not changes. Revision 1 is the create. */
export function checkpoints(history: readonly HistoryEntry[]): Checkpoint[] {
	const values = new Map<string, Json>();
	const ordered = [...history].sort((a, b) => a.revision - b.revision);
	// a record whose oldest revisions were cleared away starts from values nobody can tell any more
	const whole = ordered[0]?.revision === 1;
	return ordered.map((entry): Checkpoint => {
		const changes = Object.entries(entry.changed).flatMap(([field, after]): FieldChange[] => {
			if (BOOKKEEPING.has(field)) return [];
			const before = values.get(field) ?? (whole || values.has(field) ? null : undefined);
			values.set(field, after);
			return [{ field, ...(before === undefined ? {} : { before }), after }];
		});
		return {
			revision: entry.revision,
			at: entry.at,
			actor: entry.actor,
			...(entry.cause === 'direct' ? {} : { cause: entry.cause }),
			restored_from: entry.restored_from,
			approval: entry.approval,
			valid: entry.valid,
			changes,
			values: Object.fromEntries(values)
		};
	});
}
/** The historical revision and net field diffs representing a decided approval request. */
export type ResolvedApprovalCheckpoint = {
	readonly revision: number | null;
	readonly op: 'create' | 'update' | 'delete';
	readonly changes: readonly FieldChange[];
};

const DECISIVE_APPROVAL_MOVES = new Set<ApprovalView['log'][number]['move']>([
	'approve',
	'reject',
	'request_changes',
	'supersede',
	'withdraw'
]);

const isContentCheckpoint = (c: Checkpoint): boolean =>
	c.restored_from !== 0 && (c.changes.length > 0 || c.revision === 1);

/**
 * Resolves the exact historical checkpoint revision and net field diffs for a decided approval request.
 * Matches non-rollback revisions tagged with `request.id` (ignoring later unrelated edits and rollbacks),
 * falls back to the pre-delete revision for approved deletes, and falls back to the decisive timestamp cut
 * for requests that wrote no root revision (e.g. rejected held deletes or child-only updates).
 */
export function resolveApprovalCheckpoint(
	request: ApprovalView,
	history: readonly Checkpoint[],
	model: string = request.model,
	recordId: string = request.record
): ResolvedApprovalCheckpoint {
	const ordered = [...history].sort((a, b) => a.revision - b.revision);
	const recordEntry = request.records.find((r) => r.model === model && r.id === recordId);
	const op: 'create' | 'update' | 'delete' =
		recordEntry?.op ??
		(request.action === 'create'
			? 'create'
			: request.action === 'delete'
				? 'delete'
				: 'update');

	const requestRevs = ordered.filter(
		(c) => c.approval?.request === request.id && c.restored_from === null
	);
	const contentRevs = requestRevs.filter((c) => c.changes.length > 0 || c.revision === 1);

	const first = contentRevs[0];
	const target = contentRevs[contentRevs.length - 1];
	if (first !== undefined && target !== undefined) {
		if (op === 'create' || first.revision === 1) {
			return { revision: target.revision, op: 'create', changes: [] };
		}
		const prior = [...ordered].reverse().find((c) => c.revision < first.revision) ?? null;
		const touched = new Map<string, { before: Json | undefined; after: Json }>();
		for (const rev of contentRevs) {
			for (const change of rev.changes) {
				const existing = touched.get(change.field);
				const before =
					existing !== undefined
						? existing.before
						: prior !== null && Object.hasOwn(prior.values, change.field)
							? prior.values[change.field]
							: change.before;
				touched.set(change.field, { before, after: change.after });
			}
		}
		const changes: FieldChange[] = [];
		for (const [field, { before, after }] of touched) {
			if (before !== undefined && equal_json(before, after)) continue;
			changes.push(before === undefined ? { field, after } : { field, before, after });
		}
		return { revision: target.revision, op: 'update', changes };
	}

	const deleteRev = requestRevs.find((c) => c.changes.length === 0 && c.revision > 1);
	if (deleteRev !== undefined) {
		const beforeDelete =
			[...ordered]
				.reverse()
				.find((c) => c.revision < deleteRev.revision && isContentCheckpoint(c)) ?? null;
		return { revision: beforeDelete?.revision ?? null, op: 'delete', changes: [] };
	}

	const decisive = [...request.log].reverse().find((e) => DECISIVE_APPROVAL_MOVES.has(e.move));
	const cutAt = decisive?.at ?? request.at;
	const atCut =
		[...ordered]
			.reverse()
			.find((c) => isContentCheckpoint(c) && (c.at === null || c.at <= cutAt)) ??
		[...ordered].reverse().find(isContentCheckpoint) ??
		null;
	const fallbackChanges: readonly FieldChange[] =
		op === 'update' && recordEntry?.changes !== undefined
			? recordEntry.changes.filter((c) => !equal_json(c.before, c.after))
			: [];
	return { revision: atCut?.revision ?? null, op, changes: fallbackChanges };
}

/** Net field diffs introduced by a single history revision checkpoint (empty for creation revision 1). */
export function resolveCheckpointDiff(
	revision: number,
	changes: readonly FieldChange[]
): readonly FieldChange[] {
	if (revision <= 1) return [];
	return changes.filter((c) => c.before !== undefined && !equal_json(c.before, c.after));
}

/** Why a restore (a record's, or a rejected approval's rollback) left a field as it is, in words. */
export function skipText(fuselage: Pick<ViewFuselage, 't'>, reason: string): string {
	switch (reason) {
		case 'deleted_target':
			return msg(fuselage, 'record.restoreSkip.deleted_target');
		case 'read_only':
			return msg(fuselage, 'record.restoreSkip.readOnly');
		case 'no_grant':
			return msg(fuselage, 'record.restoreSkip.no_grant');
		case 'state_locked':
			return msg(fuselage, 'record.restoreSkip.state_locked');
		case 'definition_changed':
		case 'incompatible':
			return msg(fuselage, 'record.restoreSkip.incompatible');
		default:
			return humanize(reason);
	}
}
