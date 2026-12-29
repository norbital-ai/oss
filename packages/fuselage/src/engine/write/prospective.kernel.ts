// Pure zero-dependency provisional write overlay, `as_of: 'approved'|'write'` visibility, and checkpoint rollback kernel
// (`prospective.ts`, `../query/engine.ts`, `../approvals/rollback.ts`, and `prospective.verify.tla.ts`).
import type { Json } from '../../decl/values.ts';

/** Verifies compiler dependency completeness and rejects unmaterialized generated columns on `as_of: 'write'` reads. */
export function checkProspectiveDependencies(input: {
	readonly dependenciesComplete: boolean;
	readonly readFields: readonly string[];
	readonly generatedFields: ReadonlySet<string>;
}): 'ok' | 'incomplete_dependencies' | 'generated_field_unmaterialized' {
	if (!input.dependenciesComplete) return 'incomplete_dependencies';
	for (const field of input.readFields) {
		if (input.generatedFields.has(field)) return 'generated_field_unmaterialized';
	}
	return 'ok';
}

export type ProspectiveOverlayOutcome =
	| { readonly kind: 'omit_deleted' }
	| { readonly kind: 'error'; readonly code: 'prepared_upsert' | 'prepared_previous' }
	| {
			readonly kind: 'row';
			readonly merged: Record<string, Json>;
			readonly applyDefaults: boolean;
	  };

/** Resolves one staged write item into its prospective overlay image (or omits a deleted row / refuses unresolved ops). */
export function resolveProspectiveOverlayRow(input: {
	readonly op: 'create' | 'update' | 'delete' | 'upsert';
	readonly storedPreImage: Readonly<Record<string, Json>> | undefined;
	readonly patchValues: Readonly<Record<string, Json>> | undefined;
}): ProspectiveOverlayOutcome {
	if (input.op === 'delete') return { kind: 'omit_deleted' };
	if (input.op !== 'create' && input.op !== 'update') {
		return { kind: 'error', code: 'prepared_upsert' };
	}
	if (input.op === 'update' && input.storedPreImage === undefined) {
		return { kind: 'error', code: 'prepared_previous' };
	}
	return {
		kind: 'row',
		merged: {
			...(input.op === 'update' ? input.storedPreImage : undefined),
			...input.patchValues
		},
		applyDefaults: input.op === 'create'
	};
}

/** Partitions a read request's roots between stored bridge reads and `as_of: 'write'` prospective overlays. */
export function partitionCrossRoots(roots: readonly { readonly prospective: boolean }[]): {
	readonly storedCount: number;
	readonly prospectiveCount: number;
	readonly allProspective: boolean;
} {
	let prospectiveCount = 0;
	for (const root of roots) {
		if (root.prospective) prospectiveCount += 1;
	}
	const storedCount = roots.length - prospectiveCount;
	return {
		storedCount,
		prospectiveCount,
		allProspective: prospectiveCount > 0 && storedCount === 0
	};
}

/**
 * Selects read snapshot visibility across `'stored'`, `'approved'`, and `'write'`:
 * `as_of: 'write'` outside a write callback is always refused; `as_of: 'approved'` activates
 * the checkpoint-restored source whenever any model currently has open holds.
 */
export function selectReadVisibilityMode(input: {
	readonly prospective: boolean;
	readonly approved: boolean;
	readonly inWriteCallback: boolean;
	readonly hasHeldModels: boolean;
}): 'stored' | 'approved' | 'write' | 'invalid_prospective_outside_callback' {
	if (input.prospective) {
		return input.inWriteCallback ? 'write' : 'invalid_prospective_outside_callback';
	}
	if (input.approved && input.hasHeldModels) {
		return 'approved';
	}
	return 'stored';
}

/** First-wins deduplication of held checkpoints by `(model, id)`, preserving the original pre-request `before` revision. */
export function dedupeCheckpoints<T extends { readonly model: string; readonly id: string }>(
	records: readonly T[]
): readonly T[] {
	const seen = new Set<string>();
	const out: T[] = [];
	for (const record of records) {
		const key = `${record.model}\u0000${record.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(record);
	}
	return out;
}

/** Whether a non-rebased checkpoint revision `before` is a strictly earlier valid historical revision of `liveRevision`. */
export function isRestorableCheckpointRevision(
	before: number | null,
	liveRevision: number
): boolean {
	return before !== null && Number.isSafeInteger(before) && before >= 1 && before < liveRevision;
}

export type RollbackRecordAction =
	| 'skip_model_removed'
	| 'noop_already_gone'
	| 'delete_created'
	| 'noop_at_checkpoint'
	| 'skip_unreadable'
	| 'restore_updated'
	| 'recreate_deleted'
	| 'skip_no_history';

/** Classifies the exact rollback operation for one held checkpoint record against current live storage and history. */
export function classifyRollbackRecord(input: {
	readonly modelExists: boolean;
	readonly before: number | null;
	readonly liveRevision: number | null;
	readonly rebased: boolean;
	readonly isUuidId: boolean;
	readonly hasHistorySnapshot: boolean;
	readonly hasProbe: boolean;
	readonly hasRecreationHistory: boolean;
}): RollbackRecordAction {
	if (!input.modelExists) return 'skip_model_removed';
	if (input.before === null) {
		return input.liveRevision === null ? 'noop_already_gone' : 'delete_created';
	}
	if (input.liveRevision !== null) {
		if (!input.rebased && input.liveRevision === input.before) return 'noop_at_checkpoint';
		if (!input.hasHistorySnapshot || !input.hasProbe) return 'skip_unreadable';
		return 'restore_updated';
	}
	if (!input.isUuidId || !input.hasRecreationHistory) return 'skip_no_history';
	return 'recreate_deleted';
}

/** Decides per-field restoration during rollback: skips system/computed/unmodified fields, incompatible casts, and deleted FK targets. */
export function decideRollbackFieldRestoration(input: {
	readonly isSystem: boolean;
	readonly isComputed: boolean;
	readonly isDerivedNonSeq: boolean;
	readonly isDotted: boolean;
	readonly presentInPast: boolean;
	readonly presentInLive: boolean;
	readonly keptByProbe: boolean;
	readonly differsFromLive: boolean;
	readonly valueValid: boolean;
	readonly isRelation: boolean;
	readonly targetExists: boolean;
}): 'ignore' | 'restore' | 'skip_definition_changed' | 'skip_deleted_target' {
	if (input.isSystem || input.isComputed || input.isDerivedNonSeq || input.isDotted) {
		return 'ignore';
	}
	if (!input.presentInPast || !input.presentInLive) return 'ignore';
	if (!input.keptByProbe) return 'skip_definition_changed';
	if (!input.differsFromLive) return 'ignore';
	if (!input.valueValid) return 'skip_definition_changed';
	if (input.isRelation && !input.targetExists) return 'skip_deleted_target';
	return 'restore';
}
