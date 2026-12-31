// Direct-import formal verification of production `admission.kernel.ts`.
// One act of an order (fields `note` and `total`, state `status`), alone or with one of its lines (`orders.lines`,
// field `qty`, state `stage`), under every op, stored or not, by a member or an administrator; each probe tries every
// grant the act may hold or lack. Proves that no change reaches the statement without:
// 1. its verb and fields: one arm of its root's resolved verb names every field and child path the row writes;
// 2. the row it changes: a root's stored row is read and within a granting policy's scope, a child's is held by its
//    parent, and one a link takes in is read by the writer;
// 3. the rows it leaves: every record it links is one the writer reads;
// 4. its state move: a root that updates, asked as an update or as an upsert that found its row, moves only by `moves`;
// and that an act holding all of them is admitted, a refusal names the first that fails, and the arms answered are
// exactly those that name everything.
// Bounds: one root and at most one child; an administrator reads and reaches every row, as `readableBy` and
// `writableBy` answer. A child asks no `moves` grant and no scope of its own: its root's arms and its parent answer for
// it. A policy's `where` and `verdict` judge the rows after admission, by the arms it answers.
import {
	admitAct,
	judgedAs,
	needsOf,
	type Judged,
	type Op,
	type Weighed
} from './admission.kernel.ts';

type Arm = { readonly columns: Readonly<Record<string, readonly string[]>> };
type Held = 'none' | 'narrow' | 'split' | 'apart' | 'root_only' | 'path_only' | 'whole';
type Move = 'none' | 'granted' | 'ungranted';
type Why = 'missing' | 'scope' | 'elsewhere' | 'link' | 'move' | 'verb' | 'outside' | 'split';
type Wanted = readonly [path: string, field: string | undefined];

const LINES = 'orders.lines';
const WHOLE: Arm = { columns: { orders: ['note', 'total'], [LINES]: ['qty'] } };
/** The writer's arms of every verb but the root's resolved one: an act judged by another verb's arms is admitted. */
const OTHER: readonly Arm[] = [{ columns: { orders: ['note', 'total'], [LINES]: ['qty'] } }];
const ARMS: Readonly<Record<Held, readonly Arm[]>> = {
	none: [],
	narrow: [{ columns: { orders: ['note'], [LINES]: ['qty'] } }],
	split: [
		{ columns: { orders: ['note'], [LINES]: ['qty'] } },
		{ columns: { orders: ['total'], [LINES]: ['qty'] } }
	],
	apart: [{ columns: { orders: ['note', 'total'] } }, { columns: { [LINES]: ['qty'] } }],
	root_only: [{ columns: { orders: ['note', 'total'] } }],
	path_only: [{ columns: { orders: ['note', 'total'], [LINES]: [] } }],
	whole: [{ columns: { orders: ['note'] } }, WHOLE]
};
const HELD: readonly Held[] = [
	'none',
	'narrow',
	'split',
	'apart',
	'root_only',
	'path_only',
	'whole'
];
const MOVES: readonly Move[] = ['none', 'granted', 'ungranted'];
const BOTH = [true, false] as const;

/** What an op does to its record, written out: the law's own reading, apart from the kernel's. */
const becomes = (op: Op, stored: boolean): Judged => {
	if (op === 'create') return 'create';
	if (op === 'update') return 'update';
	if (op === 'delete') return 'delete';
	return stored ? 'update' : 'create';
};

/** The kind of act last weighed: a state of its own, whose invariants read what every probe so far found. */
let act: 'none' | 'root' | 'child' = 'none';
let admittedWithoutVerbOrFields = false;
let admittedOutsideReach = false;
let admittedUnreadLink = false;
let admittedUngrantedMove = false;
let refusedThoughGranted = false;
let wrongReason = false;
let wrongArms = false;
let wrongNeeds = false;
let misjudged = false;

type Probe = {
	readonly op: Op;
	readonly stored: boolean;
	readonly admin: boolean;
	readonly readable: boolean;
	readonly reachable: boolean;
	readonly linked: boolean;
	readonly move: Move;
	readonly held: Held;
	readonly child:
		| {
				readonly op: Op;
				readonly stored: boolean;
				readonly held: boolean;
				/** Taken in by a `link`, and whether the writer reads it. */
				readonly taken: boolean;
				readonly readable: boolean;
				readonly linked: boolean;
				readonly moves: boolean;
		  }
		| undefined;
};

/** What one arm must name for the act: the root's fields, and a child's path and field. */
const wanted = (p: Probe): readonly Wanted[] => [
	...(p.op === 'delete' ? [] : [['orders', 'note'] as const, ['orders', 'total'] as const]),
	...(p.child === undefined ? [] : [[LINES, undefined] as const]),
	...(p.child === undefined || p.child.op === 'delete' ? [] : [[LINES, 'qty'] as const])
];
const names = (arm: Arm, [path, field]: Wanted) => {
	const columns = arm.columns[path];
	return columns !== undefined && (field === undefined || columns.includes(field));
};
/** The arms that name everything the act writes. */
const naming = (p: Probe): readonly Arm[] =>
	ARMS[p.held].filter((arm) => wanted(p).every((need) => names(arm, need)));

/** What the act lacks: the change that fails (`at`), or the first thing no arm names as admission tells it (`need`). */
type Lack = { readonly why: Why; readonly at?: 0 | 1; readonly need?: Wanted | undefined };
/** The first grant the act lacks, in the order admission weighs them; `undefined`: it lacks none. */
const lacking = (p: Probe): Lack | undefined => {
	const verb = becomes(p.op, p.stored);
	const arms = ARMS[p.held];
	if (verb !== 'create') {
		if (!p.stored || !p.readable) return { why: 'missing', at: 0 };
		if (arms.length > 0 && !p.reachable) return { why: 'scope', at: 0 };
	}
	if (!p.linked) return { why: 'link', at: 0 };
	if (verb === 'update' && p.move === 'ungranted' && !p.admin) return { why: 'move', at: 0 };
	if (p.child !== undefined) {
		if (becomes(p.child.op, p.child.stored) !== 'create') {
			if (!p.child.stored || (p.child.taken && !p.child.readable)) return { why: 'missing', at: 1 };
			if (!p.child.held) return { why: 'elsewhere', at: 1 };
		}
		if (!p.child.linked) return { why: 'link', at: 1 };
	}
	if (p.admin) return undefined;
	const [first] = arms;
	if (first === undefined) return { why: 'verb', need: wanted(p)[0] };
	if (verb === 'delete') return undefined;
	const outside = wanted(p).find((need) => !arms.some((arm) => names(arm, need)));
	if (outside !== undefined) return { why: 'outside', need: outside };
	return naming(p).length > 0
		? undefined
		: { why: 'split', need: wanted(p).find((need) => !names(first, need)) };
};

const weighed = (p: Probe): readonly Weighed[] => [
	{
		op: p.op,
		row: 0,
		nested: false,
		taken: false,
		path: 'orders',
		fields: p.op === 'delete' ? [] : ['note', 'total'],
		...(p.stored ? { stored: { readable: p.readable, reachable: p.reachable, held: true } } : {}),
		...(p.linked ? {} : { unread: { field: 'customer', to: 'parties' } }),
		...(p.move === 'none' || !p.stored
			? {}
			: { move: { field: 'status', from: 'draft', to: 'sent' } })
	},
	...(p.child === undefined
		? []
		: [
				{
					op: p.child.op,
					row: 0,
					nested: true,
					taken: p.child.taken,
					path: LINES,
					fields: p.child.op === 'delete' ? [] : ['qty'],
					// a child's own scopes are never asked: they hold nothing here, but for the read of one taken in
					...(p.child.stored
						? { stored: { readable: p.child.readable, reachable: false, held: p.child.held } }
						: {}),
					...(p.child.linked ? {} : { unread: { field: 'product', to: 'products' } }),
					...(p.child.moves && p.child.stored
						? { move: { field: 'stage', from: 'open', to: 'packed' } }
						: {})
				}
			])
];

const probe = (p: Probe) => {
	const verb = becomes(p.op, p.stored);
	const arms = ARMS[p.held];
	const changes = weighed(p);
	const result = admitAct({
		admin: p.admin,
		moves: { status: p.move === 'granted' ? ['draft->sent'] : ['sent->paid'] },
		arms: {
			create: verb === 'create' ? arms : OTHER,
			update: verb === 'update' ? arms : OTHER,
			delete: verb === 'delete' ? arms : OTHER
		},
		changes
	});
	const lacks = lacking(p);
	// the needs are the root's fields and the child's path and field, all asked of the root's verb
	const needs = needsOf(changes);
	if (
		needs.size !== 1 ||
		needs.get(verb)?.length !== wanted(p).length ||
		needs.get(verb)?.some((need, at) => {
			const [path, field] = wanted(p)[at] ?? [];
			return need.path !== path || need.field !== field || need.row !== 0;
		})
	)
		wrongNeeds = true;
	if ('refused' in result) {
		const no = result.refused;
		if (lacks === undefined) refusedThoughGranted = true;
		else if (no.why !== lacks.why) wrongReason = true;
		// it names the change that fails, or the verb and what none of its arms names
		else if ('change' in no) {
			if (
				no.change !== changes[lacks.at ?? 0] ||
				(no.why === 'link' && no.unread !== no.change.unread) ||
				(no.why === 'move' && no.move !== no.change.move)
			)
				wrongReason = true;
		} else {
			const [path, field] = lacks.need ?? [];
			if (
				no.verb !== verb ||
				no.need?.path !== path ||
				no.need?.field !== field ||
				no.need?.row !== (lacks.need === undefined ? undefined : 0)
			)
				wrongReason = true;
		}
		return;
	}
	if (lacks?.why === 'missing' || lacks?.why === 'scope' || lacks?.why === 'elsewhere')
		admittedOutsideReach = true;
	if (lacks?.why === 'link') admittedUnreadLink = true;
	if (lacks?.why === 'move') admittedUngrantedMove = true;
	if (lacks?.why === 'verb' || lacks?.why === 'outside' || lacks?.why === 'split')
		admittedWithoutVerbOrFields = true;
	if (lacks !== undefined) return;
	// an administrator answers no arms; a member the arms of the root's verb that name everything (a delete: all it
	// holds), and of no other verb
	if (p.admin) {
		if (result.admitted !== undefined) wrongArms = true;
		return;
	}
	const answered = result.admitted?.[verb],
		expected = verb === 'delete' ? arms : naming(p);
	if (
		answered === undefined ||
		answered.length !== expected.length ||
		answered.some((arm, at) => arm !== expected[at]) ||
		Object.keys(result.admitted ?? {}).length !== 1
	)
		wrongArms = true;
};

/** One root change alone, under every grant it may hold or lack. */
export function weighRoot(op: Op, stored: boolean, admin: boolean) {
	act = 'root';
	if (judgedAs(op, stored) !== becomes(op, stored)) misjudged = true;
	for (const readable of admin ? [true] : BOTH)
		for (const reachable of admin ? [true] : BOTH)
			for (const linked of op === 'delete' ? [true] : BOTH)
				for (const move of MOVES)
					for (const held of admin ? (['none'] as const) : HELD)
						probe({ op, stored, admin, readable, reachable, linked, move, held, child: undefined });
}

/** A root created or updated with one of its lines: the line's own row, and the arms that must name its path. */
export function weighChild(op: 'create' | 'update' | 'upsert', child: Op, admin: boolean) {
	act = 'child';
	for (const linked of BOTH)
		for (const held of admin ? (['none'] as const) : HELD)
			for (const stored of BOTH)
				for (const parent of BOTH)
					for (const line of child === 'delete' ? [true] : BOTH)
						for (const moves of BOTH)
							// a link is an update of a stored child: taken in, and read by the writer or not
							for (const taken of child === 'update' && stored ? BOTH : [false])
								for (const readable of taken && !admin ? BOTH : [taken])
									probe({
										op,
										stored: true,
										admin,
										readable: true,
										reachable: true,
										linked,
										move: 'granted',
										held,
										child: { op: child, stored, held: parent, taken, readable, linked: line, moves }
									});
}

export function anUpsertIsJudgedAsWhatItBecomes() {
	return !misjudged;
}

export function noChangeWithoutItsVerbAndFields() {
	return !admittedWithoutVerbOrFields && !wrongArms && !wrongNeeds;
}

export function noChangeOfARowOutsideTheWritersReach() {
	return !admittedOutsideReach;
}

export function noLinkToARecordTheWriterCannotRead() {
	return !admittedUnreadLink;
}

export function noStateMoveWithoutItsGrant() {
	return !admittedUngrantedMove;
}

export function whatIsGrantedIsAdmittedAndARefusalNamesWhatLacks() {
	return !refusedThoughGranted && !wrongReason;
}
