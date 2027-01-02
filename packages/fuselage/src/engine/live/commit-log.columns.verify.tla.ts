// Direct-import formal verification of production `commit-log.kernel.ts` `logCommit` and `changeTouchesColumns`: what the
// log keeps of a commit. Proves that a logged commit touches of each model exactly the columns its captures changed or
// did not carry, whatever was logged before it; that it names no model it did not write; and that it shares the columns
// its images carry with the last commit of that model where they are the same. Bounds: a commit of one or two captures
// after one of one capture and one of another model.
import {
	changeTouchesColumns,
	logCommit,
	type CommitLogCapture,
	type CommitLogEntry
} from './commit-log.kernel.ts';

type Kind =
	| 'note_edited'
	| 'status_edited'
	| 'status_gone_from_new'
	| 'status_gone_from_old'
	| 'note_gone_from_new'
	| 'created'
	| 'deleted'
	| 'line_edited';
type Columns = 'id' | 'status' | 'note';
const COLUMNS: readonly Columns[] = ['id', 'status', 'note'];

const WHOLE = { id: 'r', status: 's', note: 'n' } as const;
/** Each capture, the columns it may have changed, and the columns both its images carry (`all`: the row came or went). */
const CAPTURES: {
	readonly [K in Kind]: {
		readonly capture: CommitLogCapture;
		readonly touches: readonly Columns[];
		readonly carries: readonly Columns[] | 'all';
	};
} = {
	note_edited: {
		capture: {
			model: 'orders',
			old: WHOLE,
			new: { ...WHOLE, note: 'm' },
			changed: new Set(['note'])
		},
		touches: ['note'],
		carries: COLUMNS
	},
	status_edited: {
		capture: {
			model: 'orders',
			old: WHOLE,
			new: { ...WHOLE, status: 't' },
			changed: new Set(['status'])
		},
		touches: ['status'],
		carries: COLUMNS
	},
	// images not read whole: the column one of them lacks may have changed unseen
	status_gone_from_new: {
		capture: { model: 'orders', old: WHOLE, new: { id: 'r', note: 'n' }, changed: new Set() },
		touches: ['status'],
		carries: ['id', 'note']
	},
	status_gone_from_old: {
		capture: { model: 'orders', old: { id: 'r', note: 'n' }, new: WHOLE, changed: new Set() },
		touches: ['status'],
		carries: ['id', 'note']
	},
	note_gone_from_new: {
		capture: { model: 'orders', old: WHOLE, new: { id: 'r', status: 's' }, changed: new Set() },
		touches: ['note'],
		carries: ['id', 'status']
	},
	created: {
		capture: { model: 'orders', old: null, new: WHOLE, changed: new Set() },
		touches: COLUMNS,
		carries: 'all'
	},
	deleted: {
		capture: { model: 'orders', old: WHOLE, new: null, changed: new Set() },
		touches: COLUMNS,
		carries: 'all'
	},
	line_edited: {
		capture: {
			model: 'lines',
			old: WHOLE,
			new: { ...WHOLE, status: 't' },
			changed: new Set(['status'])
		},
		touches: ['status'],
		carries: COLUMNS
	}
};

let before: Kind = 'note_edited';
let first: Kind = 'note_edited';
let second: Kind | 'none' = 'none';

export function logs(what: Kind) {
	before = what;
}
export function writes(what: Kind) {
	first = what;
}
export function writesToo(what: Kind | 'none') {
	second = what;
}

/** The commits logged before: one that may be of the model, then one of another alone. */
const logged = (): readonly CommitLogEntry[] => [
	{ v: 1, models: logCommit([CAPTURES[before].capture], []) },
	{ v: 2, models: logCommit([{ ...CAPTURES.note_edited.capture, model: 'products' }], []) }
];
const kinds = (): readonly Kind[] => (second === 'none' ? [first] : [first, second]);

export function aLoggedCommitTouchesWhatItsCapturesDo() {
	const own = kinds().map((kind) => CAPTURES[kind]);
	const models = logCommit(
		own.map(({ capture }) => capture),
		logged()
	);
	return (
		models.size === new Set(own.map(({ capture }) => capture.model)).size &&
		[...models].every(([model, change]) => {
			const of = own.filter(({ capture }) => capture.model === model);
			return (
				of.length > 0 &&
				changeTouchesColumns(change, 'all') &&
				changeTouchesColumns(change, undefined) &&
				COLUMNS.every(
					(column) =>
						changeTouchesColumns(change, new Set([column])) ===
						of.some(({ touches }) => touches.includes(column))
				) &&
				// several columns are touched where one is, whichever of them comes first
				changeTouchesColumns(change, new Set(['id', 'note'])) ===
					of.some(({ touches }) => touches.includes('id') || touches.includes('note'))
			);
		})
	);
}

/** The log would else hold the same names once for each of its commits. */
export function theColumnsCarriedAreSharedWithTheLastCommitOfTheModel() {
	const past = logged();
	const { model } = CAPTURES[first].capture;
	if (CAPTURES[before].capture.model !== model || second !== 'none') return true;
	const earlier = past[0]?.models.get(model),
		change = logCommit([CAPTURES[first].capture], past).get(model);
	const carried = CAPTURES[first].carries;
	if (change === undefined || earlier === undefined) return false;
	if (carried === 'all' || change === 'all') return change === carried;
	return (
		[...change.carried].toSorted().join() === carried.toSorted().join() &&
		(earlier !== 'all' && earlier.carried === change.carried) ===
			(CAPTURES[before].carries !== 'all' &&
				CAPTURES[before].carries.toString() === carried.toString())
	);
}
