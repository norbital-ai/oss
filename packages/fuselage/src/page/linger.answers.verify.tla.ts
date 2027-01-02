// Direct-import formal verification of production `linger.kernel.ts`: what stays as well as what goes.
// A browser's left views are built one by one from four sizes, a view that never had its answer (0 bytes) among them.
// Proves:
// 1. The views let go are the oldest, and as few as make the rest fit three views and ten bytes; what fits stays.
// 2. By itself it keeps 48 views and 4 MiB, each to the last, for five minutes.
import {
	LINGER_DURATION,
	LINGER_MAX_BYTES,
	LINGER_MAX_VIEWS,
	selectLingerEvictions,
	type DormantView
} from './linger.kernel.ts';

const MAX_VIEWS = 3;
const MAX_BYTES = 10;
const MIB = 1_048_576;

type Size = 0 | 4 | 5 | 11;
type Case =
	| 'nothing left open'
	| '48 views'
	| '49 views'
	| '50 views'
	| '4 MiB in two'
	| '4 MiB and one byte'
	| 'one view over 4 MiB'
	| 'an empty view before 4 MiB';

const views = (...bytes: readonly number[]): readonly DormantView[] =>
	bytes.map((size, at) => ({ id: `v${at + 1}`, bytes: size }));
const many = (count: number) => views(...Array.from({ length: count }, () => 1));
/** Under the limits every browser has: the views it left, oldest first, and the ones let go. */
const CASES: Readonly<Record<Case, readonly [left: readonly DormantView[], gone: string]>> = {
	'nothing left open': [[], ''],
	'48 views': [many(48), ''],
	'49 views': [many(49), 'v1'],
	'50 views': [many(50), 'v1 v2'],
	'4 MiB in two': [views(1 * MIB, 3 * MIB), ''],
	'4 MiB and one byte': [views(1, 1 * MIB, 3 * MIB), 'v1'],
	'one view over 4 MiB': [views(4 * MIB + 1), 'v1'],
	'an empty view before 4 MiB': [views(0, 4 * MIB), '']
};

let left: readonly Size[] = [];
let asked: Case = 'nothing left open';

export function leave(size: Size) {
	if (left.length === 5) return;
	left = [...left, size];
	asked = 'nothing left open';
}
export function ask(next: Case) {
	asked = next;
	left = [];
}

const fits = (sizes: readonly number[]): boolean =>
	sizes.length <= MAX_VIEWS && sizes.reduce((sum, size) => sum + size, 0) <= MAX_BYTES;

export function theOldestGoAndNoMoreThanMustGo() {
	const gone = selectLingerEvictions(views(...left), MAX_VIEWS, MAX_BYTES);
	const oldest = gone.every((id, at) => id === `v${at + 1}`);
	return (
		oldest &&
		fits(left.slice(gone.length)) &&
		// one fewer would not have been enough
		(gone.length === 0 || !fits(left.slice(gone.length - 1)))
	);
}

export function aBrowserKeeps48ViewsAnd4MiB() {
	const [open, gone] = CASES[asked];
	return (
		selectLingerEvictions(open).join(' ') === gone &&
		LINGER_MAX_VIEWS === 48 &&
		LINGER_MAX_BYTES === 4 * MIB &&
		LINGER_DURATION === '5 minutes'
	);
}
