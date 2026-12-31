// Direct-import formal verification of the order in which a view's answer and its commits meet: production
// `flush.kernel.ts` (`planFlush`, `visibleIn`, `takenLate`, `heardAt`, `unheard`) with `patch.kernel.ts` (`ownChange`,
// `turnPage`, the counts, `decideViewPut`, and the page's own applier `patched`). Two commits change one record, one
// after the other: the first creates it, the second edits a field that decides nothing of the read or deletes it;
// another record stands on the page throughout. Each commit is published once it has landed, in either order; a view
// of the page registers at any moment, its read seeing the commits landed by then, and its answer arrives at any later
// one; the lane flushes the published commits one at a time or both together. Proves that once all of it has happened
// the view holds the fresh page and its client shows it; that the client shows what the hub holds after every frame;
// that only a commit published after a later one of its record counts as late; and that a connection hears each
// position of the lane once: on a frame of its own, or by itself when whoever wrote asks. Bounds: the commit that lands
// first holds the earlier transaction id or the later (a snapshot between them then lists the other as in progress).
import {
	heardAt,
	planFlush,
	takenLate,
	unheard,
	visibleIn,
	type Taken,
	type Told
} from './flush.kernel.ts';
import {
	countAfter,
	countMoved,
	decideViewPut,
	jsonEqual,
	ownChange,
	patched,
	turnPage,
	type Row
} from './patch.kernel.ts';
import type { ReadSnapshot } from '../query/snapshot.ts';
import type { Json } from '../../decl/values.ts';
import type { PatchOp } from '../../protocol/wire.ts';

/** The page of a read that holds the record while it exists: its rows and their count. */
type Page = { readonly rows: readonly Row[]; readonly total: number };
/** How many of the two commits have landed. */
type Landed = 0 | 1 | 2;
type Commit = 1 | 2;
const BOUNDS = { room: 2, span: 2 };

/** What the second commit does to the record. */
let second: 'edit' | 'delete' = 'edit';
/** Whether the first commit to land holds the later transaction id. */
let crossed = false;
let landed: Landed = 0;
/** The commits published, in the order the lane took them; those it took late; how many it has flushed: its position. */
let published: readonly Commit[] = [];
let late: readonly Commit[] = [];
let routed = 0;
const taken: Taken = { records: new Map(), dropped: undefined };
let registered = false;
let readVersion = 0;
/** The registration's read while its answer is on its way: its ticket, and the commits it saw. */
let reading: { readonly ticket: number; readonly saw: Landed } | 'none' = 'none';
/** The answer the view holds, and the commits its statements saw. */
let held: { readonly value: Page; readonly saw: Landed } | 'none' = 'none';
/** The image the client holds. */
let shown: Json | 'none' = 'none';
/** The position the connection has heard, as the hub keeps it, and the newest one a frame carried to its client. */
let told = 0;
let carried = 0;
let diverged = false;
let needless = false;
let repeated = false;
let silent = false;
let forgot = false;

/** The record as each commit leaves it: created, then edited or deleted. */
const rowAt = (at: Landed): Row | null =>
	at === 0 ? null : at === 1 ? { id: 'r', n: 1 } : second === 'edit' ? { id: 'r', n: 2 } : null;
/** The row that stands before it on the page throughout: a count that is one too low is still a count. */
const OTHER: Row = { id: 'q', n: 0 };
const pageAt = (at: Landed): Page => {
	const row = rowAt(at);
	return row === null ? { rows: [OTHER], total: 1 } : { rows: [OTHER, row], total: 2 };
};
const xid = (commit: Commit): number => ((commit === 1) === crossed ? 11 : 10);
/** The snapshot of a read that ran when `at` commits had landed, as PostgreSQL tells it. */
const snapshotAt = (at: Landed): ReadSnapshot => {
	const done = ([1, 2] as const).slice(0, at).map(xid);
	const maximum = done.length === 0 ? 10 : Math.max(...done) + 1;
	const running = [10, 11].filter((id) => !done.includes(id));
	return {
		minimum: BigInt(Math.min(maximum, ...running)),
		maximum: BigInt(maximum),
		active: `,${running.filter((id) => id < maximum).join(',')},`,
		bytes: 0
	};
};

/** A frame carrying the lane's position goes to the connection. */
const frame = () => {
	told = heardAt(told, routed);
	carried = Math.max(carried, routed);
};
/** The view takes an answer where the ticket it was made under still stands; `false`: it has moved on since. */
const put = (ticket: number, value: Page, saw: Landed): boolean => {
	const decision = decideViewPut({
		sameView: registered,
		currentVersion: readVersion,
		expectedVersion: ticket,
		next: { bytes: 1, others: 0 },
		current: held === 'none' ? undefined : { bytes: 1, others: 0 },
		totalRetainedBytes: held === 'none' ? 0 : 1,
		maxSubscriptionBytes: 1,
		maxCellBytes: 1
	});
	if (decision.kind !== 'accept') return false;
	readVersion = decision.nextVersion;
	held = { value, saw };
	return true;
};
/** A read's answer reaches the view, and goes to its client whole. */
const answered = (ticket: number, saw: Landed) => {
	if (!put(ticket, pageAt(saw), saw)) return;
	shown = { ...pageAt(saw) };
	frame();
};

/** Before anything happens: what the second commit does, and which commit holds the later transaction id. */
export function begins(what: 'edit' | 'delete', cross: boolean) {
	if (landed !== 0 || registered || published.length > 0) return;
	second = what;
	crossed = cross;
}
export function lands() {
	if (landed < 2) landed = landed === 0 ? 1 : 2;
}
/** A commit that has landed is published, whether or not the other was: the lane takes it, late or in its order. */
export function publishes(commit: Commit) {
	if (landed < commit || published.includes(commit)) return;
	const inOrder = commit === 1 ? !published.includes(2) : published.includes(1);
	// the create leaves revision 1; the edit leaves 2, and the delete carries the 1 it removes
	const at = published.length + 1;
	const isLate =
		commit === 1
			? takenLate(taken, 'r', 'create', 1, at, BOUNDS)
			: second === 'edit'
				? takenLate(taken, 'r', 'update', 2, at, BOUNDS)
				: takenLate(taken, 'r', 'delete', 1, at, BOUNDS);
	if (isLate && inOrder) needless = true;
	if (isLate) late = [...late, commit];
	published = [...published, commit];
}
export function registers() {
	if (registered) return;
	registered = true;
	readVersion += 1;
	reading = { ticket: readVersion, saw: landed };
}
export function arrives() {
	if (reading === 'none') return;
	const { ticket, saw } = reading;
	reading = 'none';
	answered(ticket, saw);
}
/** The lane flushes the next published commit, or the next two together. */
export function flushes(together: boolean) {
	const batch = published.slice(routed, routed + (together ? 2 : 1));
	if (batch.length === 0) return;
	routed += batch.length;
	if (!registered) return;
	const holding = held;
	let patch: { readonly value: Page; readonly ops: readonly PatchOp[] } | undefined;
	const plan = planFlush<'page', Landed, 'view', string, Told<string>>(['page'], {
		answers: () => (holding === 'none' ? [] : [[holding.saw, new Set(['view'] as const)]]),
		unanswered: () => (holding === 'none' ? ['view'] : []),
		// what the batch asks of the answer, as the hub resolves it: each commit its statements did not see, by its images
		tell: () => {
			if (holding === 'none' || batch.some((commit) => late.includes(commit)))
				return { _tag: 'Reread' };
			let { rows, total } = holding.value;
			const ops: PatchOp[] = [];
			for (const [i, commit] of batch.entries()) {
				if (visibleIn(String(xid(commit)), snapshotAt(holding.saw))) continue;
				const old = rowAt(commit === 1 ? 0 : 1),
					next = rowAt(commit);
				const own = ownChange<readonly { readonly by: number }[]>({
					// a create or a delete decides whether the read holds the row; so does any commit after another of its
					// record in the batch
					moves: old === null || next === null || i > 0,
					held: holding.value.rows.some((row) => row['id'] === 'r'),
					updated: old !== null && next !== null,
					fetched: false,
					counts: () => {
						const by = countMoved(old !== null, next !== null);
						return by === undefined ? undefined : [{ by }];
					},
					shown: (which) => (which === 'old' ? old : next)
				});
				if (own.kind === 'none') continue;
				if (own.kind !== 'image') return { _tag: 'Reread' };
				const count = countAfter(total, own.counts?.[0]?.by ?? 0);
				const turn = turnPage(
					{ rows, next: null, limit: 9, bounded: false },
					{
						id: 'r',
						row: own.row,
						before: own.before,
						related: false,
						kept: () => true,
						sorts: (other) => 'r' < String(other['id'])
					},
					[]
				);
				if (count === undefined || turn === undefined) return { _tag: 'Reread' };
				if (count !== total) ops.push({ op: 'meta', path: [], key: 'total', value: count });
				ops.push(...turn.ops);
				rows = turn.rows;
				total = count;
			}
			if (ops.length === 0) return { _tag: 'Nothing' };
			patch = { value: { rows, total }, ops };
			return { _tag: 'Patch', fetch: [] };
		},
		key: (row) => row
	});
	for (const { answer } of plan.patches) {
		if (patch === undefined || !put(readVersion, patch.value, answer)) continue;
		const next = shown === 'none' ? undefined : patched(shown, patch.ops, 'page');
		if (next === undefined) diverged = true;
		else shown = next;
		frame();
	}
	// a read of the whole runs inside the flush, and sees what has landed
	for (const _ of plan.rereads) {
		readVersion += 1;
		answered(readVersion, landed);
	}
}
/** Whoever wrote asks for the lane's position. */
export function reaches() {
	if (unheard(told, routed)) {
		if (carried >= routed) repeated = true;
		frame();
	}
	if (told !== routed) silent = true;
}
/**
 * The lane keeps the latest commit of as many records as it has room for: a record taken again stays, the one taken
 * longest ago goes. One dropped while an earlier commit of it could still come makes the lane take what it does not
 * hold as late, for as long as that could be; one dropped long after is forgotten. It reads no state: the first state
 * asks.
 */
export function checkWindow() {
	if (landed !== 0 || registered || published.length > 0) return;
	const kept: Taken = { records: new Map(), dropped: undefined };
	for (const [at, record] of ['a', 'b', 'a', 'c'].entries())
		takenLate(kept, record, 'update', 3, at + 1, BOUNDS);
	// `a` was taken again after `b`: its edit is remembered, and stays the latest though an earlier commit came after it.
	// `b` was dropped two positions after it was taken: an earlier commit of it, or of any record not held, is late
	if (
		kept.records.size !== 2 ||
		!takenLate(kept, 'a', 'create', 1, 5, BOUNDS) ||
		!takenLate(kept, 'a', 'update', 2, 5, BOUNDS) ||
		!takenLate(kept, 'b', 'create', 1, 6, BOUNDS)
	)
		forgot = true;
	// long after, a record the lane does not hold is taken in its order, and dropping an old one changes nothing
	const old: Taken = { records: new Map(), dropped: undefined };
	takenLate(old, 'x', 'update', 3, 1, BOUNDS);
	takenLate(old, 'y', 'update', 3, 2, BOUNDS);
	if (
		takenLate(old, 'w', 'update', 3, 100, BOUNDS) ||
		old.dropped !== undefined ||
		takenLate(old, 'x', 'create', 1, 101, BOUNDS)
	)
		forgot = true;
}

/** Once both commits are published and flushed and no read is on its way, the view holds the fresh page. */
export function theViewConvergesOnTheFreshPage() {
	const settled =
		registered && landed === 2 && published.length === 2 && routed === 2 && reading === 'none';
	return (
		!settled ||
		(held !== 'none' &&
			held.value.total === pageAt(2).total &&
			jsonEqual([...held.value.rows], [...pageAt(2).rows]))
	);
}

/** After every frame the client shows what the hub holds. */
export function theClientShowsWhatTheHubHolds() {
	return (
		!diverged &&
		(held === 'none' ||
			(shown !== 'none' &&
				jsonEqual(shown, { rows: [...held.value.rows], total: held.value.total })))
	);
}

/** Only a commit published after a later one of its record is late; the lane keeps no more records than its window. */
export function aCommitInItsOrderIsNeverLate() {
	return !needless && !forgot && taken.records.size <= BOUNDS.room && late.length <= 1;
}

/** A connection hears each position once: no frame only repeats one, and whoever asks is told. */
export function aPositionIsHeardOnce() {
	return !repeated && !silent && told <= routed;
}
