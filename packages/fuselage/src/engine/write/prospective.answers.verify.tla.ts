// Direct-import formal verification of production `prospective.kernel.ts`: every answer it gives, written out. Proves
// what a read of a write's own outcome shows and what it refuses (and that it refuses nothing else), which snapshot a
// read sees, which checkpoint of a record stands, and what undoing a held record does to it and to each of its fields,
// with the one reason that decides where several stand in the way. Each question is asked from the first state alone.
// Bounds: two facts against a record or a field at once; three roots; the values named here.
import {
	checkProspectiveDependencies,
	classifyRollbackRecord,
	decideRollbackFieldRestoration,
	dedupeCheckpoints,
	isRestorableCheckpointRevision,
	partitionCrossRoots,
	resolveProspectiveOverlayRow,
	selectReadVisibilityMode,
	type RollbackRecordAction
} from './prospective.kernel.ts';

/** What became of a held record: its checkpoint and its row now. */
type Situation = 'created' | 'created_and_gone' | 'updated' | 'untouched' | 'deleted';
/** What may be missing to undo it. */
type Lack = 'model' | 'uuid' | 'snapshot' | 'probe' | 'recreation';
/** What may stand against restoring a field, in the order it decides. */
type Against =
	| 'system'
	| 'computed'
	| 'derived'
	| 'dotted'
	| 'absent_then'
	| 'absent_now'
	| 'definition_changed'
	| 'same'
	| 'invalid'
	| 'target_gone';
/** A root of a read request: of the write's own outcome, of what is stored, or none there. */
type Root = 'own' | 'stored' | 'none';
type Op = 'create' | 'update' | 'delete' | 'upsert';
type Asked =
	| { readonly _tag: 'Nothing' }
	| {
			readonly _tag: 'Record';
			readonly situation: Situation;
			readonly rebased: boolean;
			readonly lacks: readonly (Lack | 'none')[];
	  }
	| {
			readonly _tag: 'Field';
			readonly against: readonly (Against | 'none')[];
			readonly relation: boolean;
	  }
	| { readonly _tag: 'Overlay'; readonly op: Op; readonly stored: boolean; readonly patch: boolean }
	| { readonly _tag: 'Roots'; readonly roots: readonly Root[] }
	| {
			readonly _tag: 'Sight';
			readonly as: 'stored' | 'approved' | 'write';
			readonly inCallback: boolean;
			readonly held: boolean;
	  };

let asked: Asked = { _tag: 'Nothing' };

export function undoesARecord(
	situation: Situation,
	rebased: boolean,
	one: Lack | 'none',
	other: Lack | 'none'
) {
	if (asked._tag === 'Nothing') asked = { _tag: 'Record', situation, rebased, lacks: [one, other] };
}
export function restoresAField(one: Against | 'none', other: Against | 'none', relation: boolean) {
	if (asked._tag === 'Nothing') asked = { _tag: 'Field', against: [one, other], relation };
}
export function overlays(op: Op, stored: boolean, patch: boolean) {
	if (asked._tag === 'Nothing') asked = { _tag: 'Overlay', op, stored, patch };
}
export function readsRoots(one: Root, two: Root, three: Root) {
	if (asked._tag === 'Nothing')
		asked = { _tag: 'Roots', roots: [one, two, three].filter((root) => root !== 'none') };
}
export function sees(as: 'stored' | 'approved' | 'write', inCallback: boolean, held: boolean) {
	if (asked._tag === 'Nothing') asked = { _tag: 'Sight', as, inCallback, held };
}

/** The record's checkpoint (`null`: it did not exist) and its revision now (`null`: it is gone). */
const REVISIONS: { readonly [S in Situation]: readonly [number | null, number | null] } = {
	created: [null, 1],
	created_and_gone: [null, null],
	updated: [1, 3],
	untouched: [3, 3],
	deleted: [3, null]
};
/** What undoing it does where nothing is missing, and what it says where one of `needs` is. */
const UNDONE: {
	readonly [S in Situation]: {
		readonly does: RollbackRecordAction;
		readonly needs: readonly Lack[];
		readonly without?: RollbackRecordAction;
	};
} = {
	created: { does: 'delete_created', needs: [] },
	created_and_gone: { does: 'noop_already_gone', needs: [] },
	updated: { does: 'restore_updated', needs: ['snapshot', 'probe'], without: 'skip_unreadable' },
	untouched: { does: 'noop_at_checkpoint', needs: [] },
	deleted: { does: 'recreate_deleted', needs: ['uuid', 'recreation'], without: 'skip_no_history' }
};

/** A held record is undone as what became of it asks, and left where its model or what it is rebuilt from is missing. */
export function aRecordIsUndoneAsWhatBecameOfItAsks() {
	if (asked._tag !== 'Record') return true;
	const { situation, rebased, lacks } = asked,
		[before, liveRevision] = REVISIONS[situation];
	// a sync moved its checkpoint: it is restored from there though its revision stands
	const { does, needs, without } =
		UNDONE[situation === 'untouched' && rebased ? 'updated' : situation];
	return (
		classifyRollbackRecord({
			modelExists: !lacks.includes('model'),
			before,
			liveRevision,
			rebased,
			isUuidId: !lacks.includes('uuid'),
			hasHistorySnapshot: !lacks.includes('snapshot'),
			hasProbe: !lacks.includes('probe'),
			hasRecreationHistory: !lacks.includes('recreation')
		}) ===
		(lacks.includes('model')
			? 'skip_model_removed'
			: needs.some((need) => lacks.includes(need))
				? without
				: does)
	);
}

/** What each fact against a field leads to; of two, the first here decides. */
const DECIDES: readonly (readonly [
	Against,
	'ignore' | 'skip_definition_changed' | 'skip_deleted_target'
])[] = [
	['system', 'ignore'],
	['computed', 'ignore'],
	['derived', 'ignore'],
	['dotted', 'ignore'],
	['absent_then', 'ignore'],
	['absent_now', 'ignore'],
	['definition_changed', 'skip_definition_changed'],
	['same', 'ignore'],
	['invalid', 'skip_definition_changed'],
	['target_gone', 'skip_deleted_target']
];

/** A field that changed and can be put back is; the first fact against it says why not. A field that names no record has no target to miss. */
export function aFieldIsRestoredUnlessAFactStandsAgainstIt() {
	if (asked._tag !== 'Field') return true;
	const { against, relation } = asked;
	const reason = DECIDES.find(
		([fact]) => against.includes(fact) && (fact !== 'target_gone' || relation)
	);
	return (
		decideRollbackFieldRestoration({
			isSystem: against.includes('system'),
			isComputed: against.includes('computed'),
			isDerivedNonSeq: against.includes('derived'),
			isDotted: against.includes('dotted'),
			presentInPast: !against.includes('absent_then'),
			presentInLive: !against.includes('absent_now'),
			keptByProbe: !against.includes('definition_changed'),
			differsFromLive: !against.includes('same'),
			valueValid: !against.includes('invalid'),
			isRelation: relation,
			targetExists: !against.includes('target_gone')
		}) === (reason === undefined ? 'restore' : reason[1])
	);
}

/** A create shows what it writes, with its defaults; an update, the stored row with what it changes over it; a delete, nothing. */
export function aWriteShowsTheRowItLeaves() {
	if (asked._tag !== 'Overlay') return true;
	const { op, stored, patch } = asked;
	const shown = resolveProspectiveOverlayRow({
		op,
		storedPreImage: stored ? { status: 'draft', note: 'n' } : undefined,
		patchValues: patch ? { status: 'open', qty: 2 } : undefined
	});
	switch (op) {
		case 'delete':
			return shown.kind === 'omit_deleted';
		case 'upsert':
			return shown.kind === 'error' && shown.code === 'prepared_upsert';
		case 'update':
			if (!stored) return shown.kind === 'error' && shown.code === 'prepared_previous';
			return (
				shown.kind === 'row' &&
				!shown.applyDefaults &&
				Object.keys(shown.merged).toSorted().join() ===
					(patch ? 'note,qty,status' : 'note,status') &&
				shown.merged['status'] === (patch ? 'open' : 'draft') &&
				shown.merged['note'] === 'n' &&
				shown.merged['qty'] === (patch ? 2 : undefined)
			);
		case 'create':
			return (
				shown.kind === 'row' &&
				shown.applyDefaults &&
				Object.keys(shown.merged).toSorted().join() === (patch ? 'qty,status' : '') &&
				shown.merged['status'] === (patch ? 'open' : undefined)
			);
	}
}

/** Each root is counted once, and a request is answered here alone only where every root of it is the write's own. */
export function eachRootIsCountedOnItsSide() {
	if (asked._tag !== 'Roots') return true;
	const { roots } = asked,
		own = roots.filter((root) => root === 'own').length;
	const { storedCount, prospectiveCount, allProspective } = partitionCrossRoots(
		roots.map((root) => ({ prospective: root === 'own' }))
	);
	return (
		prospectiveCount === own &&
		storedCount === roots.length - own &&
		allProspective === (own > 0 && own === roots.length)
	);
}

/** A read of the write's outcome stands in a write callback alone; one of the approved rows leaves out what is held, where anything is. */
export function aReadSeesTheSnapshotItAsksFor() {
	if (asked._tag !== 'Sight') return true;
	const { as, inCallback, held } = asked;
	const expected = {
		stored: 'stored',
		approved: held ? 'approved' : 'stored',
		write: inCallback ? 'write' : 'invalid_prospective_outside_callback'
	} as const;
	return (
		selectReadVisibilityMode({
			prospective: as === 'write',
			approved: as === 'approved',
			inWriteCallback: inCallback,
			hasHeldModels: held
		}) === expected[as]
	);
}

/** Asked once, before anything else: a read of fields the write holds is allowed, whatever else its model computes. */
export function aReadIsRefusedOnlyForWhatIsNotWritten() {
	if (asked._tag !== 'Nothing') return true;
	const check = (dependenciesComplete: boolean, ...readFields: readonly string[]) =>
		checkProspectiveDependencies({
			dependenciesComplete,
			readFields,
			generatedFields: new Set(['total', 'number'])
		});
	return (
		check(true) === 'ok' &&
		check(true, 'status', 'note') === 'ok' &&
		check(true, 'status', 'total') === 'generated_field_unmaterialized' &&
		check(true, 'number', 'status') === 'generated_field_unmaterialized' &&
		check(false) === 'incomplete_dependencies' &&
		check(false, 'status') === 'incomplete_dependencies' &&
		check(false, 'total') === 'incomplete_dependencies'
	);
}

/** Of a record's checkpoints the first stands, in its place; another record's, of another model or id, is its own. */
export function theFirstCheckpointOfARecordStands() {
	if (asked._tag !== 'Nothing') return true;
	const records = [
		{ model: 'orders', id: '1', before: 4 },
		{ model: 'lines', id: '1', before: null },
		{ model: 'orders', id: '1', before: 5 },
		{ model: 'orders', id: '2', before: 6 },
		{ model: 'lines', id: '1', before: 7 },
		{ model: 'order', id: 's1', before: 8 }
	];
	return (
		dedupeCheckpoints(records)
			.map(({ before }) => String(before))
			.join() === '4,null,6,8' && dedupeCheckpoints([]).length === 0
	);
}

/** A checkpoint is rebuilt from history only where it is a whole revision the record has left. */
export function onlyARevisionTheRecordHasLeftIsRestorable() {
	if (asked._tag !== 'Nothing') return true;
	return (
		[1, 2].every((before) => isRestorableCheckpointRevision(before, 3)) &&
		[null, -1, 0, 1.5, NaN, 3, 4].every((before) => !isRestorableCheckpointRevision(before, 3))
	);
}
