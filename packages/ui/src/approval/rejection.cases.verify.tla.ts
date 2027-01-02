// Direct-import formal verification of `rejection.kernel.ts`: what the reject dialog tells a person, case by case.
// Each request stands beside the whole answer it must get, written from what a rejection puts back: a created record is
// removed, an updated one goes back, a held delete does not happen. Every field of the answer is read.
import {
	canSubmitRejection,
	describeRejectionImpact,
	type OpCounts,
	type RejectionImpact
} from './rejection.kernel.ts';

type Request = Parameters<typeof describeRejectionImpact>[0];
type Case =
	| 'nothing_held_create'
	| 'nothing_held_update'
	| 'nothing_held_delete'
	| 'only_children_held'
	| 'sole_create'
	| 'sole_update'
	| 'sole_delete'
	| 'sole_other_record'
	| 'record_op_beats_action'
	| 'bulk_names_its_record'
	| 'bulk_without_its_record'
	| 'children_counted_apart'
	| 'rebased_root'
	| 'rebased_child';

const NONE: OpCounts = { create: 0, update: 0, delete: 0 };
const change = (field: string) => ({ field, before: 'old', after: 'new' });

const CASES: Readonly<Record<Case, readonly [Request, RejectionImpact]>> = {
	// without a held record the request's own action says what happens, to the one record it names
	nothing_held_create: [
		{ model: 'orders', record: 'o1', action: 'create', records: [] },
		{
			effect: 'remove_created',
			rootCount: 1,
			rootCounts: NONE,
			childCounts: NONE,
			changedRootFields: [],
			hasRebasedBaseline: false
		}
	],
	nothing_held_update: [
		{ model: 'orders', record: 'o1', action: 'update', records: [] },
		{
			effect: 'revert_updated',
			rootCount: 1,
			rootCounts: NONE,
			childCounts: NONE,
			changedRootFields: [],
			hasRebasedBaseline: false
		}
	],
	nothing_held_delete: [
		{ model: 'orders', record: 'o1', action: 'delete', records: [] },
		{
			effect: 'cancel_delete',
			rootCount: 1,
			rootCounts: NONE,
			childCounts: NONE,
			changedRootFields: [],
			hasRebasedBaseline: false
		}
	],
	only_children_held: [
		{
			model: 'orders',
			record: 'o1',
			action: 'update',
			records: [{ model: 'order_lines', id: 'o1', op: 'delete', changes: [change('qty')] }]
		},
		{
			effect: 'revert_updated',
			rootCount: 1,
			rootCounts: NONE,
			childCounts: { create: 0, update: 0, delete: 1 },
			changedRootFields: [],
			hasRebasedBaseline: false
		}
	],
	sole_create: [
		{
			model: 'orders',
			record: 'o1',
			action: 'create',
			records: [{ model: 'orders', id: 'o1', op: 'create' }]
		},
		{
			effect: 'remove_created',
			rootCount: 1,
			rootCounts: { create: 1, update: 0, delete: 0 },
			childCounts: NONE,
			changedRootFields: [],
			hasRebasedBaseline: false
		}
	],
	// the fields are named in the order they were changed, each once
	sole_update: [
		{
			model: 'orders',
			record: 'o1',
			action: 'update',
			records: [
				{
					model: 'orders',
					id: 'o1',
					op: 'update',
					changes: [change('party'), change('memo'), change('party')]
				}
			]
		},
		{
			effect: 'revert_updated',
			rootCount: 1,
			rootCounts: { create: 0, update: 1, delete: 0 },
			childCounts: NONE,
			changedRootFields: ['party', 'memo'],
			hasRebasedBaseline: false
		}
	],
	sole_delete: [
		{
			model: 'orders',
			record: 'o1',
			action: 'delete',
			records: [{ model: 'orders', id: 'o1', op: 'delete' }]
		},
		{
			effect: 'cancel_delete',
			rootCount: 1,
			rootCounts: { create: 0, update: 0, delete: 1 },
			childCounts: NONE,
			changedRootFields: [],
			hasRebasedBaseline: false
		}
	],
	// a sole held record of the model stands for the one the request names
	sole_other_record: [
		{
			model: 'orders',
			record: 'o1',
			action: 'update',
			records: [{ model: 'orders', id: 'o2', op: 'update', changes: [change('memo')] }]
		},
		{
			effect: 'revert_updated',
			rootCount: 1,
			rootCounts: { create: 0, update: 1, delete: 0 },
			childCounts: NONE,
			changedRootFields: ['memo'],
			hasRebasedBaseline: false
		}
	],
	// what the record holds decides, not what the request was called
	record_op_beats_action: [
		{
			model: 'orders',
			record: 'o1',
			action: 'update',
			records: [{ model: 'orders', id: 'o1', op: 'create' }]
		},
		{
			effect: 'remove_created',
			rootCount: 1,
			rootCounts: { create: 1, update: 0, delete: 0 },
			childCounts: NONE,
			changedRootFields: [],
			hasRebasedBaseline: false
		}
	],
	bulk_names_its_record: [
		{
			model: 'orders',
			record: 'o2',
			action: 'import',
			records: [
				{ model: 'orders', id: 'o1', op: 'update', changes: [change('party')] },
				{ model: 'orders', id: 'o2', op: 'update', changes: [change('memo')] }
			]
		},
		{
			effect: 'bulk',
			rootCount: 2,
			rootCounts: { create: 0, update: 2, delete: 0 },
			childCounts: NONE,
			changedRootFields: ['memo'],
			hasRebasedBaseline: false
		}
	],
	// of several others none stands for it, so no fields are named
	bulk_without_its_record: [
		{
			model: 'orders',
			record: 'o9',
			action: 'import',
			records: [
				{ model: 'orders', id: 'o1', op: 'update', changes: [change('party')] },
				{ model: 'orders', id: 'o2', op: 'update', changes: [change('memo')] },
				{ model: 'orders', id: 'o3', op: 'create' }
			]
		},
		{
			effect: 'bulk',
			rootCount: 3,
			rootCounts: { create: 1, update: 2, delete: 0 },
			childCounts: NONE,
			changedRootFields: [],
			hasRebasedBaseline: false
		}
	],
	children_counted_apart: [
		{
			model: 'orders',
			record: 'o1',
			action: 'update',
			records: [
				{ model: 'order_lines', id: 'l1', op: 'create' },
				{ model: 'orders', id: 'o1', op: 'update', changes: [change('memo')] },
				{ model: 'order_lines', id: 'l2', op: 'update', changes: [change('qty')] },
				{ model: 'order_lines', id: 'l3', op: 'update', changes: [change('price')] },
				{ model: 'order_notes', id: 'n1', op: 'delete' },
				{ model: 'order_notes', id: 'n2', op: 'delete' },
				{ model: 'order_notes', id: 'n3', op: 'delete' }
			]
		},
		{
			effect: 'revert_updated',
			rootCount: 1,
			rootCounts: { create: 0, update: 1, delete: 0 },
			childCounts: { create: 1, update: 2, delete: 3 },
			changedRootFields: ['memo'],
			hasRebasedBaseline: false
		}
	],
	rebased_root: [
		{
			model: 'orders',
			record: 'o1',
			action: 'delete',
			records: [{ model: 'orders', id: 'o1', op: 'delete', rebased: true }]
		},
		{
			effect: 'cancel_delete',
			rootCount: 1,
			rootCounts: { create: 0, update: 0, delete: 1 },
			childCounts: NONE,
			changedRootFields: [],
			hasRebasedBaseline: true
		}
	],
	rebased_child: [
		{
			model: 'orders',
			record: 'o1',
			action: 'create',
			records: [
				{ model: 'orders', id: 'o1', op: 'create' },
				{ model: 'order_lines', id: 'l1', op: 'create' },
				{ model: 'order_lines', id: 'l2', op: 'update', rebased: true }
			]
		},
		{
			effect: 'remove_created',
			rootCount: 1,
			rootCounts: { create: 1, update: 0, delete: 0 },
			childCounts: { create: 1, update: 1, delete: 0 },
			changedRootFields: [],
			hasRebasedBaseline: true
		}
	]
};

type Typed = 'nothing' | 'a_space' | 'blank_lines' | 'a_letter' | 'a_letter_in_spaces' | 'words';
/** What is typed for a reason, and whether that gives one. */
const REASONS: Readonly<Record<Typed, readonly [text: string, given: boolean]>> = {
	nothing: ['', false],
	a_space: [' ', false],
	blank_lines: [' \t\n ', false],
	a_letter: ['x', true],
	a_letter_in_spaces: [' x ', true],
	words: ['Below floor', true]
};

let shown: Case = 'sole_update';
let typed: Typed = 'nothing';

const sameCounts = (a: OpCounts, b: OpCounts): boolean =>
	a.create === b.create && a.update === b.update && a.delete === b.delete;

export const openRejectDialog = (next: Case) => {
	shown = next;
};

export const typeAReason = (next: Typed) => {
	typed = next;
};

/** The dialog's sentence, its counts, its fields and its warning are exactly those of the case. */
export const thePersonIsToldWhatARejectionPutsBack = () => {
	const [request, expected] = CASES[shown];
	const told = describeRejectionImpact(request);
	return (
		told.effect === expected.effect &&
		told.rootCount === expected.rootCount &&
		sameCounts(told.rootCounts, expected.rootCounts) &&
		sameCounts(told.childCounts, expected.childCounts) &&
		told.changedRootFields.length === expected.changedRootFields.length &&
		told.changedRootFields.every((field, at) => field === expected.changedRootFields[at]) &&
		told.hasRebasedBaseline === expected.hasRebasedBaseline
	);
};

/** A required reason needs one visible character; an optional one may be left blank. */
export const aReasonIsAskedForOnlyWhenRequired = () => {
	const [text, given] = REASONS[typed];
	return canSubmitRejection('required', text) === given && canSubmitRejection('optional', text);
};
