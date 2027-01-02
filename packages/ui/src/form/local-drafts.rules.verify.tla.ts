// Direct-import formal verification of `local-drafts.kernel.ts`: whose draft is found, and what a person sees of it.
// The stores, rows and differences stand here whole, written from the rules for drafts: a draft belongs to one person, one
// model and one record, saving one changes that one alone, and a cell shows a difference only where a person would read one.
import {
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
	upsertLocalDraft,
	type CellDraftDiff,
	type LocalDraft,
	type LocalDraftMeta
} from './local-drafts.kernel.ts';

type Rule =
	| 'none'
	| 'owner'
	| 'storage_key'
	| 'row_id'
	| 'find'
	| 'remove'
	| 'save'
	| 'list'
	| 'row'
	| 'meta'
	| 'partition'
	| 'cell'
	| 'merge';
type Kind = LocalDraft['kind'];
type Values = LocalDraft['values'];
type Value = Values[string];

const OWNERS: readonly (readonly [unknown, string])[] = [
	[{ id: 'u1' }, 'u1'],
	[{ id: ' u1 ' }, 'u1'],
	[{ id: '' }, 'anonymous'],
	[{ id: '  ' }, 'anonymous'],
	[{ id: 7 }, 'anonymous'],
	[{}, 'anonymous'],
	[['u1'], 'anonymous'],
	['u1', 'anonymous'],
	[null, 'anonymous'],
	[undefined, 'anonymous']
];

const PREFIX = 'norbital.draft.v1:';
/** Keys already written in people's browsers: another spelling would lose their drafts. */
const KEYS: readonly (readonly [readonly [string, string, Kind, string], string])[] = [
	[['u1', 'orders', 'create', 'd1'], `${PREFIX}u1:orders:create:d1`],
	[['u1', 'orders', 'update', 'd1'], `${PREFIX}u1:orders:update:d1`],
	// a colon or a slash in a name does not run into the next part
	[['u1:orders', 'lines', 'create', 'd1'], `${PREFIX}u1%3Aorders:lines:create:d1`],
	[['u1', 'orders:lines', 'create', 'd1'], `${PREFIX}u1:orders%3Alines:create:d1`],
	[['u1', 'orders', 'create', 'd1/x:y'], `${PREFIX}u1:orders:create:d1%2Fx%3Ay`]
];

const ROW_PREFIX = '__norbital_draft__:';
const ROW_IDS: readonly (readonly [string, string | null])[] = [
	[`${ROW_PREFIX}d1`, 'd1'],
	[`${ROW_PREFIX}d`, 'd'],
	[`${ROW_PREFIX}${ROW_PREFIX}`, ROW_PREFIX],
	// the prefix alone names no draft, and a stored record's id is not cut
	[ROW_PREFIX, null],
	['', null],
	['00000000-0000-0000-0000-000000000001', null],
	[`x${ROW_PREFIX}d1`, null]
];

const at = (day: number): string => `2026-01-0${day}T00:00:00Z`;
const draft = (
	actor: string,
	model: string,
	kind: Kind,
	id: string,
	day: number,
	record_id?: string
): LocalDraft => ({
	id,
	kind,
	actor,
	model,
	...(record_id === undefined ? {} : { record_id }),
	prefill: {},
	values: { memo: `${actor} ${id} ${day}` },
	children: {},
	saved_at: at(day)
});

const MINE = draft('u1', 'orders', 'create', 'd1', 1);
const MY_SECOND = draft('u1', 'orders', 'create', 'd2', 3);
const SAME_DAY = draft('u1', 'orders', 'create', 'd0', 1);
const THEIRS = draft('u2', 'orders', 'create', 'd1', 2);
const MY_CONTACT = draft('u1', 'contacts', 'create', 'd1', 2);
const EDIT_ONE = draft('u1', 'orders', 'update', 'e1', 1, 'r1');
const EDIT_TWO = draft('u1', 'orders', 'update', 'e2', 2, 'r2');
/** An edit draft whose id is the one of a create draft. */
const EDIT_D1 = draft('u1', 'orders', 'update', 'd1', 3, 'r3');
/** An edit draft saved without naming its record apart. */
const EDIT_BARE = draft('u1', 'orders', 'update', 'r4', 4);
const FROM_RECORD = draft('u1', 'orders', 'create', 'd1', 1, 'r1');
const ALSO_FROM_RECORD = draft('u1', 'orders', 'create', 'd2', 2, 'r1');
const STORE: readonly LocalDraft[] = [
	MINE,
	THEIRS,
	EDIT_ONE,
	MY_CONTACT,
	MY_SECOND,
	EDIT_TWO,
	EDIT_D1,
	EDIT_BARE,
	SAME_DAY
];

/** Who asks for which draft, and the one it is. */
const LOOKUPS: readonly (readonly [readonly [string, string, Kind, string], LocalDraft | null])[] =
	[
		[['u1', 'orders', 'create', 'd1'], MINE],
		[['u2', 'orders', 'create', 'd1'], THEIRS],
		[['u1', 'contacts', 'create', 'd1'], MY_CONTACT],
		[['u1', 'orders', 'create', 'd2'], MY_SECOND],
		// an edit is asked for by its record or by its own id
		[['u1', 'orders', 'update', 'r1'], EDIT_ONE],
		[['u1', 'orders', 'update', 'r2'], EDIT_TWO],
		[['u1', 'orders', 'update', 'e2'], EDIT_TWO],
		[['u1', 'orders', 'update', 'd1'], EDIT_D1],
		[['u1', 'orders', 'update', 'r4'], EDIT_BARE],
		[['u1', 'orders', 'create', 'r1'], null],
		[['u1', 'orders', 'create', 'd9'], null],
		[['u1', 'orders', 'update', 'r9'], null],
		[['u2', 'orders', 'create', 'd2'], null],
		[['u2', 'orders', 'update', 'r1'], null],
		[['u2', 'contacts', 'create', 'd1'], null],
		[['u1', 'contacts', 'update', 'r1'], null]
	];

/** A draft saved into the store, and the place of the one it takes over (`null`: it is added at the end). */
const SAVES: readonly (readonly [LocalDraft, number | null])[] = [
	[draft('u1', 'orders', 'create', 'd1', 5), 0],
	[draft('u2', 'orders', 'create', 'd1', 5), 1],
	[draft('u1', 'contacts', 'create', 'd1', 5), 3],
	[draft('u1', 'orders', 'create', 'd2', 5), 4],
	[draft('u1', 'orders', 'create', 'd3', 5), null],
	[draft('u2', 'contacts', 'create', 'd1', 5), null],
	// one edit draft a record, whatever id it is saved under
	[draft('u1', 'orders', 'update', 'e9', 5, 'r1'), 2],
	[draft('u1', 'orders', 'update', 'r2', 5, 'r2'), 5],
	[draft('u1', 'orders', 'update', 'e9', 5, 'r9'), null],
	[draft('u2', 'orders', 'update', 'e1', 5, 'r1'), null],
	[draft('u1', 'contacts', 'update', 'e1', 5, 'r1'), null],
	[draft('u1', 'orders', 'update', 'r4', 5), 7]
];

const MAKING: LocalDraft = {
	id: 'd1',
	kind: 'create',
	actor: 'u1',
	model: 'orders',
	prefill: { direction: 'sales', memo: 'from the page', id: 'p' },
	values: { memo: 'typed', qty: 2, $draft: 'v' },
	children: {},
	saved_at: at(1)
};

const META: readonly (readonly [unknown, LocalDraftMeta | null])[] = [
	[
		{ $draft: { kind: 'create', id: 'd1', saved_at: at(1), extra: 1 } },
		{ kind: 'create', id: 'd1', saved_at: at(1) }
	],
	[
		{ $draft: { kind: 'update', id: 'r1', saved_at: at(2) } },
		{ kind: 'update', id: 'r1', saved_at: at(2) }
	],
	[{ $draft: { kind: 'delete', id: 'd1', saved_at: at(1) } }, null],
	[{ $draft: { id: 'd1', saved_at: at(1) } }, null],
	[{ $draft: { kind: 'create', id: '', saved_at: at(1) } }, null],
	[{ $draft: { kind: 'create', id: ' ', saved_at: at(1) } }, null],
	[{ $draft: { kind: 'create', id: 7, saved_at: at(1) } }, null],
	[{ $draft: { kind: 'create', id: 'd1' } }, null],
	[{ $draft: { kind: 'create', id: 'd1', saved_at: 5 } }, null],
	[{ $draft: null }, null],
	[{ $draft: ['create'] }, null],
	[{ id: 'r1' }, null],
	[null, null],
	['row', null]
];

const SALES: Pick<LocalDraft, 'prefill'> = {
	prefill: { direction: 'sales', order: 'o1', parent: null, tags: ['a', 'b'], size: { w: 1 } }
};
/** A page's scope, and whether the draft made on the sales page stays on it. */
const SCOPES: readonly (readonly [unknown, boolean])[] = [
	[undefined, true],
	[null, true],
	[['direction'], true],
	[{}, true],
	[{ direction: { eq: 'sales' } }, true],
	[{ direction: { eq: 'purchasing' } }, false],
	[{ direction: { eq: 'sales' }, order: { eq: 'o2' } }, false],
	[{ direction: undefined, order: { eq: 'o1' } }, true],
	[{ direction: undefined, order: { eq: 'o2' } }, false],
	// each part of an `and` counts, at any depth
	[{ and: [{ direction: { eq: 'sales' } }, { order: { eq: 'o1' } }] }, true],
	[{ and: [{ direction: { eq: 'sales' } }, { order: { eq: 'o2' } }] }, false],
	[{ and: [{ and: [{ order: { eq: 'o2' } }] }] }, false],
	[{ and: [{ order: { eq: 'o1' } }], direction: { eq: 'purchasing' } }, false],
	[{ and: 'order', direction: { eq: 'purchasing' } }, false],
	// what a person filters by does not hide an unfinished draft
	[{ or: [{ direction: { eq: 'purchasing' } }] }, true],
	[{ not: { direction: { eq: 'sales' } } }, true],
	[{ direction: { in: ['purchasing'] } }, true],
	[{ direction: { ne: 'sales' } }, true],
	[{ direction: 'purchasing' }, true],
	[{ active: { eq: true } }, true],
	// and it does not end the search for a scope that does
	[{ or: [], direction: { eq: 'purchasing' } }, false],
	[{ active: { eq: true }, direction: { eq: 'purchasing' } }, false],
	[{ order: { in: ['o1'] }, direction: { eq: 'purchasing' } }, false],
	// nothing equals nothing only
	[{ parent: { eq: null } }, true],
	[{ parent: { eq: undefined } }, true],
	[{ parent: { eq: 'x' } }, false],
	[{ order: { eq: null } }, false],
	[{ order: { eq: 1 } }, false],
	// lists and objects are equal by what they hold
	[{ tags: { eq: ['a', 'b'] } }, true],
	[{ tags: { eq: ['a'] } }, false],
	[{ size: { eq: { w: 1 } } }, true],
	[{ size: { eq: { w: 2 } } }, false]
];

const SAME: CellDraftDiff = { kind: 'unchanged' };
const added = (next: Value): CellDraftDiff => ({ kind: 'added', next });
const removed = (prev: Value): CellDraftDiff => ({ kind: 'removed', prev });
const changed = (prev: Value, next: Value): CellDraftDiff => ({ kind: 'changed', prev, next });
/** The live value, the draft's, and the difference a person is shown. */
const CELLS: readonly (readonly [Value | undefined, Value, CellDraftDiff])[] = [
	['old', 'new', changed('old', 'new')],
	['old', 'old', SAME],
	[undefined, 'new', added('new')],
	[null, 'new', added('new')],
	['', 'new', added('new')],
	['old', null, removed('old')],
	['old', '', removed('old')],
	// no value is no value, however it is written
	[undefined, null, SAME],
	[undefined, '', SAME],
	[null, '', SAME],
	['', null, SAME],
	// zero and no are values
	[null, 0, added(0)],
	[0, null, removed(0)],
	[false, '', removed(false)],
	[null, false, added(false)],
	[true, false, changed(true, false)],
	[0, false, changed(0, false)],
	// a number typed is the number stored, and a blank or a word is not
	[10, '10', SAME],
	['10', 10, SAME],
	[10, '10.00', SAME],
	[10, '11', changed(10, '11')],
	[0, ' ', changed(0, ' ')],
	[' ', 0, changed(' ', 0)],
	[10, 'ten', changed(10, 'ten')],
	['ten', 10, changed('ten', 10)],
	['10', '10.00', changed('10', '10.00')],
	// a joined record is the one its id names
	[{ id: 'p1', name: 'Acme' }, 'p1', SAME],
	['p1', { id: 'p1', name: 'Acme' }, SAME],
	[{ id: 'p1', name: 'Acme' }, { id: 'p1' }, SAME],
	[{ id: 'p2', name: 'Other' }, 'p1', changed({ id: 'p2', name: 'Other' }, 'p1')],
	[{ id: 'p2' }, null, removed({ id: 'p2' })],
	[{ id: '' }, '', removed({ id: '' })],
	// lists and objects are equal by what they hold
	[['a', 'b'], ['a', 'b'], SAME],
	[['a', 'b'], ['b', 'a'], changed(['a', 'b'], ['b', 'a'])],
	[{ amount: 1 }, { amount: 1 }, SAME],
	[{ amount: 1 }, { amount: 2 }, changed({ amount: 1 }, { amount: 2 })]
];

const REFS = { party: { text: 'Old' }, owner: { text: 'Alice' }, warehouse: { text: 'Main' } };
const ROW: Values = { id: 'o1', party: 'p1', owner: 'u1', warehouse: 'w1', $refs: REFS };
/** What an edit draft changes of `ROW`, and the row then shown: a label goes only with the record it named. */
const MERGES: readonly (readonly [Values, Values, Values])[] = [
	[ROW, {}, ROW],
	[ROW, { memo: 'new' }, { ...ROW, memo: 'new' }],
	[ROW, { party: 'p1' }, ROW],
	[
		ROW,
		{ party: 'p2' },
		{ ...ROW, party: 'p2', $refs: { owner: REFS.owner, warehouse: REFS.warehouse } }
	],
	[
		ROW,
		{ owner: null, warehouse: 'w1' },
		{ ...ROW, owner: null, $refs: { party: REFS.party, warehouse: REFS.warehouse } }
	],
	[
		ROW,
		{ party: 'p2', owner: 'u2', warehouse: 'w2' },
		{ id: 'o1', party: 'p2', owner: 'u2', warehouse: 'w2', $refs: {} }
	],
	// a row read without its labels
	[{ id: 'o1', party: 'p1' }, { party: 'p2' }, { id: 'o1', party: 'p2' }],
	[{ id: 'o1', party: 'p1', $refs: null }, { party: 'p2' }, { id: 'o1', party: 'p2', $refs: null }],
	[{ id: 'o1', party: 'p1', $refs: [1] }, { party: 'p2' }, { id: 'o1', party: 'p2', $refs: [1] }]
];

let rule: Rule = 'none';

export const readRule = (next: Exclude<Rule, 'none'>) => {
	rule = next;
};

/** A value's text, with the keys of every object in order. */
const textOf = (value: unknown): string =>
	JSON.stringify(value, (_key, held: unknown) =>
		typeof held === 'object' && held !== null && !Array.isArray(held)
			? Object.fromEntries(Object.entries(held).sort(([a], [b]) => (a < b ? -1 : 1)))
			: held
	) ?? 'undefined';
const same = (a: unknown, b: unknown): boolean => textOf(a) === textOf(b);
/** The same drafts, each the very one, in the same order. */
const sameDrafts = (a: readonly LocalDraft[], b: readonly LocalDraft[]): boolean =>
	a.length === b.length && a.every((entry, i) => entry === b[i]);

/** A draft is kept under the person signed in, and under nobody's name when there is none. */
export const aDraftIsKeptUnderItsPerson = () =>
	rule !== 'owner' || OWNERS.every(([actor, key]) => actorKeyOf(actor) === key);

/** A draft stays under the key it was written to, and no two drafts share one. */
export const aDraftStaysUnderItsKey = () =>
	rule !== 'storage_key' ||
	(KEYS.every(([parts, key]) => draftStorageKey(...parts) === key) &&
		new Set(KEYS.map(([parts]) => draftStorageKey(...parts))).size === KEYS.length);

/** A row is told for a draft's by its id, and that id leads back to the draft. */
export const aDraftRowLeadsBackToItsDraft = () =>
	rule !== 'row_id' ||
	(draftRowId('d1') === `${ROW_PREFIX}d1` &&
		ROW_IDS.every(
			([id, held]) => isDraftRowId(id) === (held !== null) && draftIdFromRowId(id) === held
		) &&
		!isDraftRowId(7) &&
		!isDraftRowId(null));

/** The draft found is the person's own, of that model and record, or none. */
export const theDraftFoundIsTheOneAskedFor = () =>
	rule !== 'find' || LOOKUPS.every(([asked, held]) => findLocalDraft(STORE, ...asked) === held);

/** A removal takes the draft asked for and leaves every other, in its place. */
export const aRemovalTakesThatDraftAlone = () =>
	rule !== 'remove' ||
	LOOKUPS.every(([asked, held]) =>
		sameDrafts(
			removeLocalDraft(STORE, ...asked),
			STORE.filter((entry) => entry !== held)
		)
	);

/** A save takes the place of the draft it continues, or is added; every other draft stays as it is. */
export const aSaveChangesThatDraftAlone = () =>
	rule !== 'save' ||
	(SAVES.every(([saved, place]) =>
		sameDrafts(
			upsertLocalDraft(STORE, saved),
			place === null ? [...STORE, saved] : STORE.map((entry, i) => (i === place ? saved : entry))
		)
	) &&
		// only edits are one a record: two new drafts begun from one record both stay
		sameDrafts(upsertLocalDraft([FROM_RECORD], ALSO_FROM_RECORD), [
			FROM_RECORD,
			ALSO_FROM_RECORD
		]) &&
		// two drafts of one record become one
		sameDrafts(
			upsertLocalDraft([EDIT_ONE, MINE, draft('u1', 'orders', 'update', 'e8', 2, 'r1')], EDIT_ONE),
			[EDIT_ONE, MINE]
		));

/** A person's drafts of a model are listed whole, the newest first, and by id when saved together. */
export const draftsAreListedNewestFirst = () =>
	rule !== 'list' ||
	(sameDrafts(listCreateDrafts(STORE, 'u1', 'orders'), [MY_SECOND, SAME_DAY, MINE]) &&
		sameDrafts(listCreateDrafts([SAME_DAY, MINE], 'u1', 'orders'), [SAME_DAY, MINE]) &&
		sameDrafts(listCreateDrafts([MINE, SAME_DAY], 'u1', 'orders'), [SAME_DAY, MINE]) &&
		sameDrafts(listCreateDrafts(STORE, 'u2', 'orders'), [THEIRS]) &&
		sameDrafts(listCreateDrafts(STORE, 'u1', 'contacts'), [MY_CONTACT]) &&
		sameDrafts(listCreateDrafts(STORE, 'u2', 'contacts'), []) &&
		sameDrafts(listEditDrafts(STORE, 'u1', 'orders'), [EDIT_BARE, EDIT_D1, EDIT_TWO, EDIT_ONE]) &&
		sameDrafts(listEditDrafts(STORE, 'u2', 'orders'), []) &&
		sameDrafts(listEditDrafts(STORE, 'u1', 'contacts'), []));

/** A draft's row shows what was typed over what the page gave over the defaults, under the draft's own id. */
export const aDraftRowShowsWhatWasTyped = () =>
	rule !== 'row' ||
	(same(draftAsTableRow(MAKING, { state: 'draft', direction: 'none', qty: 0 }), {
		state: 'draft',
		direction: 'sales',
		memo: 'typed',
		qty: 2,
		id: `${ROW_PREFIX}d1`,
		$draft: { kind: 'create', id: 'd1', saved_at: at(1) }
	}) &&
		same(draftAsTableRow(EDIT_ONE), {
			memo: 'u1 e1 1',
			id: `${ROW_PREFIX}e1`,
			$draft: { kind: 'update', id: 'e1', saved_at: at(1) }
		}));

/** A row is marked as a draft's only by a whole mark. */
export const onlyAWholeMarkIsADraft = () =>
	rule !== 'meta' || META.every(([row, meta]) => same(draftMetaOf(row), meta));

/** A draft leaves a page only when the page's fixed scope says another value than the draft was made with. */
export const aDraftStaysOnThePageItWasMadeOn = () =>
	rule !== 'partition' ||
	(SCOPES.every(([where, stays]) => matchesDraftPartition(SALES, where) === stays) &&
		matchesDraftPartition({ prefill: {} }, { direction: { eq: 'purchasing' } }));

/** A cell shows what was added, changed or removed, with both values, and nothing where a person would read none. */
export const aCellShowsTheDifferenceAPersonWouldRead = () =>
	rule !== 'cell' ||
	(CELLS.every(([live, typed, diff]) =>
		same(diffEditDraftCell({ values: { f: typed } }, 'f', live), diff)
	) &&
		same(diffEditDraftCell({ values: { g: 'new' } }, 'f', 'old'), SAME) &&
		same(diffEditDraftCell({ values: {} }, 'toString', 'old'), SAME) &&
		same(diffEditDraftCell(null, 'f', 'old'), SAME) &&
		same(diffEditDraftCell(undefined, 'f', 'old'), SAME));

/** An edited row shows the draft's values, and keeps a joined label only while it names the same record. */
export const anEditedRowKeepsOnlyTrueLabels = () =>
	rule !== 'merge' ||
	(MERGES.every(([row, values, shown]) => same(mergeEditDraftRow(row, { values }), shown)) &&
		// the row read from the host is not written to
		same(ROW['$refs'], REFS));
