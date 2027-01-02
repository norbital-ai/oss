// Direct-import formal verification of production `patch.kernel.ts`: the rules a flush applies one by one, each answer
// written out. Proves when a page is read whole and when a view is patched, left or read again; how a count moves and
// when it cannot be told; what several commits to one record have changed since a flush began; what a commit asks of a
// row; that a view takes an answer that fills its limits exactly; which frame carries it; and that an op reaches the
// page its path names and changes nothing else. Bounds: three commits over two records; the values named here.
import {
	captureTouchesColumns,
	changedSince,
	coalesceOps,
	countAfter,
	countMoved,
	decidePatchStrategy,
	decideViewPut,
	diffImageColumns,
	diffRow,
	jsonEqual,
	nextAfter,
	ownChange,
	patched,
	rereadsWhole,
	selectWireDelivery,
	turnPage,
	turnRecord,
	type Row,
	type RowChange
} from './patch.kernel.ts';
import type { Json } from '../../decl/values.ts';
import type { PatchOp } from '../../protocol/wire.ts';

/** A commit to one record that changed a column of it, or brought it in or took it out (`whole`); or to another record. */
type Commit = 'a' | 'b' | 'whole' | 'other_a' | 'other_whole';
let commits: readonly Commit[] = [];

export function lands(commit: Commit) {
	if (commits.length < 3) commits = [...commits, commit];
}
/** The rules that read no commit are asked once, in the first state. */
const begun = (): boolean => commits.length > 0;
const recordOf = (commit: Commit) => (commit.startsWith('other') ? 'other' : 'own');
const columnsOf = (commit: Commit): ReadonlySet<string> | 'all' =>
	commit.endsWith('whole') ? 'all' : new Set([commit.endsWith('a') ? 'a' : 'b']);

/** Each commit after another to its record names every column changed since the first, or all of it once it came or went. */
export function aLaterCommitNamesAllThatChangedSince() {
	const entries = commits.map((commit, at) => ({ commit, at }));
	const since = changedSince(
		entries,
		({ commit }) => recordOf(commit),
		({ commit }) => columnsOf(commit)
	);
	const text = (columns: ReadonlySet<string> | 'all' | undefined) =>
		columns === undefined || columns === 'all' ? columns : [...columns].toSorted().join();
	return entries.every((entry) => {
		const upTo = entries.filter(
			({ commit, at }) => at <= entry.at && recordOf(commit) === recordOf(entry.commit)
		);
		const all = upTo.map(({ commit }) => columnsOf(commit));
		const expected =
			upTo.length < 2
				? undefined
				: all.includes('all')
					? 'all'
					: ['a', 'b'].filter((name) => all.some((own) => own !== 'all' && own.has(name))).join();
		return text(since.get(entry)) === expected;
	});
}

/** Past the page's size where one statement reads them all; else past an eighth of it, four at least. */
export function aPageIsReadWholePastWhatItIsWorth() {
	if (begun()) return true;
	const most = (limit: number, hasFetchAll: boolean) =>
		Array.from({ length: 200 }, (_, count) => count).findLast(
			(count) => !rereadsWhole({ count, limit, hasFetchAll })
		);
	return (
		most(1, false) === 4 &&
		most(32, false) === 4 &&
		most(40, false) === 5 &&
		most(100, false) === 12 &&
		most(1, true) === 1 &&
		most(40, true) === 40
	);
}

/** A view that holds an answer is left where nothing changed and patched from the first change, unless one page is worth a read. */
export function aViewIsPatchedLeftOrReadAgain() {
	if (begun()) return true;
	const small = { count: 4, limit: 16, hasFetchAll: false },
		large = { count: 5, limit: 16, hasFetchAll: false };
	const decide = (
		changeCount: number,
		pageRefetchCounts: readonly (typeof small)[],
		{ hasValue = true, resolveFailed = false } = {}
	) => decidePatchStrategy({ hasValue, resolveFailed, changeCount, pageRefetchCounts });
	return (
		decide(0, []) === 'noop' &&
		decide(1, []) === 'patch' &&
		decide(1, [small, small]) === 'patch' &&
		decide(5, [small, large]) === 'refetch' &&
		decide(0, [], { hasValue: false }) === 'refetch' &&
		decide(1, [], { hasValue: false }) === 'refetch' &&
		decide(0, [], { resolveFailed: true }) === 'refetch' &&
		decide(1, [], { resolveFailed: true }) === 'refetch'
	);
}

/** A count moves by the row that came or went, down to none; an untold side, or a count that is none, is not told. */
export function aCountMovesByTheRowAlone() {
	if (begun()) return true;
	return (
		countMoved(false, true) === 1 &&
		countMoved(true, false) === -1 &&
		countMoved(true, true) === 0 &&
		countMoved(false, false) === 0 &&
		[true, false, undefined].every(
			(side) =>
				countMoved(side, undefined) === undefined && countMoved(undefined, side) === undefined
		) &&
		countAfter(1, -1) === 0 &&
		countAfter(0, 0) === 0 &&
		countAfter(0, 1) === 1 &&
		countAfter(7, -1) === 6 &&
		countAfter(0, -1) === undefined &&
		countAfter('1', 1) === undefined &&
		countAfter(null, 1) === undefined &&
		countAfter(undefined, 1) === undefined
	);
}

/** A first page names rows after its last until it holds every row its read counts. */
export function aPageHoldingEveryRowNamesNoneAfterIt() {
	if (begun()) return true;
	return (
		nextAfter('c', 2, 2) === null &&
		nextAfter('c', 1, 2) === null &&
		nextAfter('c', 3, 2) === 'c' &&
		nextAfter('c', undefined, 2) === 'c' &&
		nextAfter('c', '1', 2) === 'c' &&
		nextAfter(undefined, 3, 2) === undefined
	);
}

const OLD: Row = { id: 'r', n: 1 },
	NEW: Row = { id: 'r', n: 2 };
type Asks = Parameters<typeof ownChange<readonly { readonly by: number }[]>>[0];
/** What an edit of a row the page holds, whose images tell it, asks of the page, but for what `with_` says. */
const change = (
	with_: Partial<Asks>,
	shown: { readonly old?: Row | null | undefined; readonly new?: Row | null | undefined } = {}
): RowChange<readonly { readonly by: number }[]> =>
	ownChange<readonly { readonly by: number }[]>({
		moves: false,
		held: true,
		updated: true,
		fetched: false,
		counts: () => [{ by: 0 }],
		shown: (which) => {
			const images = { old: OLD, new: NEW, ...shown };
			return images[which];
		},
		...with_
	});
const isImage = (
	told: RowChange<readonly { readonly by: number }[]>,
	row: Row | null,
	before: Row | null | undefined,
	by: number | undefined
): boolean =>
	told.kind === 'image' &&
	told.row === row &&
	told.before === before &&
	told.counts?.[0]?.by === by;
const isFetch = (
	told: RowChange<readonly { readonly by: number }[]>,
	by: number | undefined
): boolean => told.kind === 'fetch' && told.counts?.[0]?.by === by;

/** An edit that moves nothing asks only of a page that holds the row; its images tell it, else it is read again. */
export function anEditAsksOnlyOfAPageHoldingTheRow() {
	if (begun()) return true;
	return (
		isImage(change({}), NEW, OLD, undefined) &&
		isImage(change({}, { old: undefined }), NEW, undefined, undefined) &&
		change({ held: false }).kind === 'none' &&
		change({ updated: false }).kind === 'none' &&
		isFetch(change({}, { new: undefined }), undefined) &&
		isFetch(change({ fetched: true }), undefined) &&
		// no count is asked for, so one that cannot be told stands in nothing's way
		isImage(change({ counts: () => undefined }), NEW, OLD, undefined)
	);
}

/** One that may move the row asks with its counts, of a page that lacks the row too; a row neither shown nor counted asks nothing. */
export function aMoveAsksWithItsCounts() {
	if (begun()) return true;
	const moves = true,
		by = (by: number) => () => [{ by }];
	return (
		isImage(change({ moves }), NEW, OLD, 0) &&
		isImage(
			change({ moves, held: false, updated: false, counts: by(1) }, { old: null }),
			NEW,
			null,
			1
		) &&
		isImage(change({ moves, counts: by(-1) }, { new: null }), null, OLD, -1) &&
		isImage(change({ moves }, { new: null }), null, OLD, 0) &&
		isImage(change({ moves }, { new: null, old: undefined }), null, undefined, 0) &&
		// outside the page's filter on both sides, and a count of it that moved all the same
		isImage(change({ moves, counts: by(1) }, { new: null, old: null }), null, null, 1) &&
		change({ moves }, { new: null, old: null }).kind === 'none' &&
		change({ moves, counts: () => undefined }).kind === 'reread' &&
		change({ moves, counts: () => undefined }, { new: undefined }).kind === 'reread' &&
		isFetch(change({ moves, counts: by(1) }, { new: undefined }), 1) &&
		isFetch(change({ moves, fetched: true, counts: by(1) }), 1) &&
		// a row that left is out of the page, whatever was read again of it
		isImage(change({ moves, fetched: true, counts: by(-1) }, { new: null }), null, OLD, -1)
	);
}

/** An answer that fills a view's limit, or the cell's, to the last byte is taken; one byte more is not, and says which. */
export function anAnswerMayFillItsLimitsExactly() {
	if (begun()) return true;
	const put = (bytes: number, held: number, total: number, version = 7, sameView = true) =>
		decideViewPut({
			sameView,
			currentVersion: 7,
			expectedVersion: version,
			next: { bytes, others: 0 },
			current: held === 0 ? undefined : { bytes: held, others: 0 },
			totalRetainedBytes: total,
			maxSubscriptionBytes: 10,
			maxCellBytes: 20
		});
	const takes = (decision: ReturnType<typeof put>, retained: number) =>
		decision.kind === 'accept' &&
		decision.nextVersion === 8 &&
		decision.nextRetainedBytes === retained;
	const refuses = (decision: ReturnType<typeof put>, code: string) =>
		decision.kind === 'drop_error' && decision.code === code;
	return (
		takes(put(10, 0, 0), 10) &&
		takes(put(10, 0, 10), 20) &&
		takes(put(5, 3, 18), 20) &&
		refuses(put(11, 0, 0), 'subscription_too_large') &&
		refuses(put(10, 0, 11), 'cell_budget') &&
		refuses(put(6, 3, 18), 'cell_budget') &&
		put(1, 0, 0, 6).kind === 'stale' &&
		put(1, 0, 0, 8).kind === 'stale' &&
		put(1, 0, 0, 7, false).kind === 'stale' &&
		put(11, 0, 0, 6).kind === 'stale'
	);
}

/** An unchanged answer goes nowhere, a known one by its name, a patch or an image by its ops where they are no longer than it. */
export function eachAnswerGoesInTheFrameThatFitsIt() {
	if (begun()) return true;
	const send = (with_: Partial<Parameters<typeof selectWireDelivery>[0]>) =>
		selectWireDelivery({
			isDelta: false,
			hasPreviousValue: false,
			unchanged: false,
			reusableKnownHash: false,
			hasArrivals: false,
			answerFrameBytes: 100,
			...with_
		});
	const delta = { isDelta: true, hasPreviousValue: true },
		image = { hasPreviousValue: true };
	return (
		send({}) === 'answer' &&
		send({ unchanged: true, ...delta, deltaFrameBytes: 1 }) === 'skip' &&
		send({ reusableKnownHash: true }) === 'same' &&
		send({ reusableKnownHash: true, hasArrivals: true }) === 'answer' &&
		send({ reusableKnownHash: true, hasPreviousValue: true }) === 'answer' &&
		send({ ...delta, deltaFrameBytes: 100 }) === 'delta' &&
		send({ ...delta, deltaFrameBytes: 101, imageFrameBytes: 1 }) === 'answer' &&
		send({ ...delta, imageFrameBytes: 1 }) === 'answer' &&
		send({ ...image, imageFrameBytes: 100 }) === 'image_delta' &&
		send({ ...image, imageFrameBytes: 101, deltaFrameBytes: 1 }) === 'answer' &&
		send({ ...image, deltaFrameBytes: 1 }) === 'answer' &&
		send({ imageFrameBytes: 1 }) === 'answer'
	);
}

/** Two values are equal by what they hold: order counts in a list and never among keys, and no kind stands for another. */
export function valuesAreEqualByWhatTheyHold() {
	if (begun()) return true;
	const same: readonly (readonly [Json | undefined, Json | undefined])[] = [
		[undefined, undefined],
		[null, null],
		[0, 0],
		[[], []],
		[{}, {}],
		[
			{ a: 1, b: [1, { c: null }] },
			{ b: [1, { c: null }], a: 1 }
		]
	];
	const differ: readonly (readonly [Json | undefined, Json | undefined])[] = [
		[undefined, null],
		[null, {}],
		[null, 0],
		[1, '1'],
		[1, 2],
		['a', 'b'],
		[true, false],
		[[], {}],
		[[1], { 0: 1 }],
		[[1], [2]],
		[[1], [1, 2]],
		[
			[1, 2],
			[2, 1]
		],
		[{ a: 1 }, { a: 2 }],
		[{ a: 1 }, { b: 1 }],
		[{ a: 1 }, { a: 1, b: 1 }],
		[{ a: null }, { b: null }],
		[{ a: { b: 1 } }, { a: { b: 2 } }]
	];
	return (
		same.every(([a, b]) => jsonEqual(a, b) && jsonEqual(b, a)) &&
		differ.every(([a, b]) => !jsonEqual(a, b) && !jsonEqual(b, a))
	);
}

/** A commit's columns are those its images disagree on, one of them lacking it included; a read of others is not touched. */
export function aCommitTouchesTheColumnsItsImagesDisagreeOn() {
	if (begun()) return true;
	const old = { id: 'r', kept: { x: 1 }, edited: 1, left: 1 },
		next = { id: 'r', kept: { x: 1 }, edited: 2, came: null };
	const changed = diffImageColumns(old, next);
	const touches = (...columns: readonly string[]) =>
		captureTouchesColumns(old, next, changed, new Set(columns));
	return (
		[...changed].toSorted().join() === 'came,edited,left' &&
		diffImageColumns(null, next).size === 0 &&
		diffImageColumns(old, null).size === 0 &&
		!touches() &&
		!touches('id', 'kept') &&
		touches('id', 'edited') &&
		touches('left') &&
		touches('came') &&
		touches('unheard') &&
		// a column one image lacks is touched whether or not the commit names it
		captureTouchesColumns(old, next, new Set(), new Set(['left'])) &&
		captureTouchesColumns(old, next, new Set(), new Set(['came'])) &&
		!captureTouchesColumns(old, next, new Set(), new Set(['edited'])) &&
		captureTouchesColumns(old, next, new Set(), 'all') &&
		captureTouchesColumns(old, next, new Set(), undefined) &&
		captureTouchesColumns(null, next, new Set(), new Set(['id'])) &&
		captureTouchesColumns(old, null, new Set(), new Set(['id']))
	);
}

/** A row's patch names each field that changed or came, and each that left, and nothing else; an empty one is not sent. */
export function aPatchNamesExactlyWhatChanged() {
	if (begun()) return true;
	const was: Row = { id: 'r', same: [1], edited: 1, left: 1 },
		is: Row = { id: 'r', same: [1], edited: 2, came: null };
	const { set, unset } = diffRow(was, is);
	const page = { rows: [was], next: null, limit: 2, bounded: false };
	const turn = (row: Row, kept: boolean) =>
		turnPage(
			page,
			{ id: 'r', row, before: was, related: false, kept: () => kept, sorts: () => true },
			['orders']
		);
	const patch = { op: 'patch', path: ['orders'], id: 'r', set: { edited: 2, came: null } } as const;
	const sent = (ops: readonly Json[] | undefined, expected: readonly Json[]) =>
		ops !== undefined && jsonEqual([...ops], [...expected]);
	const opsOf = (row: Row, kept: boolean): readonly Json[] | undefined =>
		turn(row, kept)?.ops.map((op) => ({ ...op }));
	return (
		jsonEqual(set, { edited: 2, came: null }) &&
		unset.join() === 'left' &&
		sent(opsOf(is, true), [{ ...patch, unset: ['left'] }]) &&
		sent(opsOf({ ...was, edited: 2 }, true), [{ ...patch, set: { edited: 2 } }]) &&
		// kept where it stands and shown as it was: nothing is sent, and the page is the one it was
		sent(opsOf({ ...was }, true), []) &&
		turn({ ...was }, true)?.rows === page.rows &&
		sent(
			turnRecord(was, { id: 'r', row: is, before: was }, ['orders'])?.map((op) => ({ ...op })),
			[{ ...patch, unset: ['left'] }]
		) &&
		sent(
			turnRecord(was, { id: 'r', row: { ...was, edited: 2 }, before: undefined }, ['orders'])?.map(
				(op) => ({ ...op })
			),
			[{ ...patch, set: { edited: 2 } }]
		)
	);
}

/** An op changes the page its path names, however deep, and leaves everything beside it as it was. */
export function anOpReachesThePageItsPathNames() {
	if (begun()) return true;
	const lines = (n: number): Json => ({ rows: [{ id: 'l', n }], next: null });
	const view = (n: number): Json => ({
		orders: { lines: lines(n), rows: [{ id: 'l', n: 0 }], next: null },
		lines: lines(0)
	});
	const edit = (...path: readonly string[]) =>
		patched(view(0), [{ op: 'patch', path, id: 'l', set: { n: 1 } }], 'page');
	return (
		jsonEqual(edit('orders', 'lines'), view(1)) &&
		jsonEqual(edit('lines'), {
			orders: { lines: lines(0), rows: [{ id: 'l', n: 0 }], next: null },
			lines: lines(1)
		}) &&
		edit('orders', 'notes') === undefined &&
		edit('orders', 'lines', 'rows') === undefined &&
		edit() === undefined &&
		// the keys beside the rows are set and taken away; the rows themselves never are
		jsonEqual(
			patched(
				lines(0),
				[
					{ op: 'meta', path: [], key: 'total', value: 1 },
					{ op: 'unset', path: [], key: 'next' }
				],
				'page'
			),
			{ rows: [{ id: 'l', n: 0 }], total: 1 }
		) &&
		patched(lines(0), [{ op: 'unset', path: [], key: 'rows' }], 'page') === undefined &&
		patched(lines(0), [{ op: 'meta', path: [], key: 'rows', value: [] }], 'page') === undefined &&
		patched(undefined, [], 'page') === undefined &&
		jsonEqual(patched(view(0), [], 'page'), view(0))
	);
}

/** A page with rows beyond it still takes a row that moves up it; one of the newest rows names none beyond while it has room. */
export function aFullPageTakesAMoveAndAPageWithRoomNamesNoneBeyond() {
	if (begun()) return true;
	const row = (id: string, key: number): Row => ({ id, key });
	const turn = (
		rows: readonly Row[],
		next: string | null,
		bounded: boolean,
		moved: Row,
		before: Row | null
	) =>
		turnPage(
			{ rows, next, limit: 3, bounded, cursor: bounded ? (last) => String(last['id']) : undefined },
			{
				id: String(moved['id']),
				row: moved,
				before,
				related: false,
				kept: () => false,
				sorts: (other) => Number(moved['key']) < Number(other['key'])
			},
			[]
		);
	const up = turn([row('a', 2), row('b', 3), row('c', 4)], 'c', false, row('b', 1), row('b', 3)),
		came = turn([row('a', 2), row('b', 3)], null, true, row('c', 1), null);
	const ids = (turned: typeof up) => turned?.rows.map((one) => String(one['id'])).join();
	return (
		ids(up) === 'b,a,c' &&
		up?.next === 'c' &&
		up.ops.map(({ op }) => op).join() === 'upsert' &&
		ids(came) === 'c,a,b' &&
		came?.next === null &&
		came.ops.map(({ op }) => op).join() === 'upsert'
	);
}

/**
 * A full page of the newest rows may have rows beyond it unsaid: one that leaves it is read for, and one that comes in
 * drops its last and names what follows from the new last. With room, a row that leaves is taken out.
 */
export function aFullPageOfTheNewestMayHideRowsBeyondIt() {
	if (begun()) return true;
	const a: Row = { id: 'a' },
		b: Row = { id: 'b' },
		c: Row = { id: 'c' };
	const turn = (limit: number, id: string, row: Row | null, before: Row | null) =>
		turnPage(
			{ rows: [a, b], next: null, limit, bounded: true, cursor: (last) => String(last['id']) },
			{ id, row, before, related: false, kept: () => false, sorts: () => true },
			[]
		);
	const left = turn(3, 'a', null, a),
		came = turn(2, 'c', c, null);
	return (
		turn(2, 'a', null, a) === undefined &&
		left?.rows.map(({ id }) => id).join() === 'b' &&
		left.next === null &&
		came?.rows.map(({ id }) => id).join() === 'c,a' &&
		came.next === 'a' &&
		came.went.length === 1 &&
		came.went[0] === b
	);
}

/** A batch goes as the fewest ops: one for each row and key it leaves changed, none for a row that came and went, and no page's for another's. */
export function aBatchGoesAsTheFewestOps() {
	if (begun()) return true;
	const edit = (path: string, set: { readonly [key: string]: Json }, unset?: readonly string[]) =>
		({ op: 'patch', path: [path], id: 'r', set, ...(unset ? { unset } : {}) }) as const;
	const place = (row: Row, index = 0) => ({ op: 'upsert', path: ['a'], index, row }) as const,
		gone = { op: 'remove', path: ['a'], id: 'r' } as const,
		count = (value: number) => ({ op: 'meta', path: ['a'], key: 'total', value }) as const;
	const goes = (ops: readonly PatchOp[], expected: readonly PatchOp[], held = true) =>
		jsonEqual(
			coalesceOps(ops, () => held).map((op) => ({ ...op })),
			expected.map((op) => ({ ...op }))
		);
	const whole: Row = { id: 'r', n: 1, m: 1 };
	return (
		goes([], []) &&
		goes([edit('a', {})], []) &&
		goes([edit('a', { n: 1 }), edit('a', { m: 1 })], [edit('a', { n: 1, m: 1 })]) &&
		goes([edit('a', { n: 1 }), edit('a', {}, ['n'])], [edit('a', {}, ['n'])]) &&
		goes([edit('a', {}, ['n']), edit('a', { n: 2 })], [edit('a', { n: 2 })]) &&
		goes([edit('a', { n: 1 }), edit('b', { n: 2 })], [edit('a', { n: 1 }), edit('b', { n: 2 })]) &&
		goes([place(whole), edit('a', { n: 2 }, ['m'])], [place({ id: 'r', n: 2 })]) &&
		goes([edit('a', { n: 2 }), place(whole)], [place(whole)]) &&
		goes([place(whole), place(whole, 1)], [place(whole, 1)]) &&
		goes([place(whole), gone], [], false) &&
		goes([place(whole), gone], [gone]) &&
		goes([edit('a', { n: 2 }), gone], [gone]) &&
		goes([count(1), edit('a', { n: 1 }), count(2)], [edit('a', { n: 1 }), count(2)]) &&
		// another row's leaving moves no place a row's earlier op counts on
		goes([gone, { ...gone, id: 'q' }, place(whole)], [{ ...gone, id: 'q' }, place(whole)])
	);
}

/** A record's view takes its own record alone, or one where it held none; it refuses another's, and what is no record. */
export function aRecordsViewTakesItsOwnRecordAlone() {
	if (begun()) return true;
	const place = (row: Json) => [{ op: 'upsert', path: [], index: 0, row }] as const;
	return (
		jsonEqual(patched(null, place(NEW), 'get'), NEW) &&
		jsonEqual(patched(OLD, place(NEW), 'get'), NEW) &&
		patched({ id: 'other' }, place(NEW), 'get') === undefined &&
		patched(1, place(NEW), 'get') === undefined &&
		patched(null, place(1), 'get') === undefined &&
		patched(null, place(null), 'get') === undefined &&
		patched(OLD, [{ op: 'remove', path: [], id: 'r' }], 'get') === null &&
		jsonEqual(
			patched(OLD, [{ op: 'patch', path: [], id: 'r', set: { m: 1 }, unset: ['n'] }], 'get'),
			{
				id: 'r',
				m: 1
			}
		) &&
		patched(OLD, [{ op: 'patch', path: [], id: 'other', set: { n: 2 } }], 'get') === undefined
	);
}
