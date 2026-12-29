// Direct-import formal verification of `overflow.kernel.ts`.
// Proves:
// 1. Exact fit conservation: all items show iff total width + gaps <= room; otherwise the returned
//    prefix + overflow trigger fits within room (whenever triggerWidth <= room) and is strictly maximal.
// 2. Monotonicity: increasing available room never decreases the number of inline visible items.
// 3. Bounds & active-count accounting: `0 <= visible <= n`, `hidden === n - visible`, and
//    `activeHidden <= hidden` with exact agreement against the hidden slice.
// 4. Hysteresis fixed-point stability for opaque trailing collapse: once settled at a static room,
//    re-evaluating `computeTrailingCollapse` never oscillates.
import {
	computeTrailingCollapse,
	computeVisibleCount,
	countHiddenActive
} from './overflow.kernel.ts';

type RoomSize = 0 | 40 | 120 | 220 | 320;
type WidthPreset = 'empty' | 'one' | 'three';
type ActiveMask = 0 | 5 | 7;
type NeededSize = 0 | 100 | 220;

const GAP = 8;
const TRIGGER = 36;
const HYSTERESIS = 8;

const widthsOf = (preset: WidthPreset): readonly number[] =>
	preset === 'empty' ? [] : preset === 'one' ? [110] : [80, 100, 70];

let room: RoomSize = 220;
let preset: WidthPreset = 'three';
let activeMask: ActiveMask = 0;
let trailingCollapsed = false;
let trailingNeeded: NeededSize = 100;
let violation = false;

export function resizeStrip(nextRoom: RoomSize, nextPreset: WidthPreset, nextMask: ActiveMask) {
	room = nextRoom;
	preset = nextPreset;
	activeMask = nextMask;

	const widths = widthsOf(preset);
	const k = computeVisibleCount(room, widths, TRIGGER, GAP);
	const n = widths.length;

	// Bounds check
	if (k < 0 || k > n) {
		violation = true;
		return;
	}

	const total = widths.reduce((acc, w) => acc + w, 0) + (n > 1 ? GAP * (n - 1) : 0);

	if (n === 0) {
		if (k !== 0) violation = true;
		return;
	}

	// All fit iff total <= room
	if (total <= room) {
		if (k !== n) violation = true;
	} else {
		// Overflowing: strictly fewer than n items shown
		if (k >= n) violation = true;
		// Used width with trigger fits within room whenever trigger itself fits
		let used = TRIGGER;
		for (let i = 0; i < k; i++) used += GAP + (widths[i] ?? 0);
		if (TRIGGER <= room && used > room) violation = true;
		// Maximality: adding the next item (if below n - 1) would exceed room
		if (k < n - 1) {
			const withNext = used + GAP + (widths[k] ?? 0);
			if (withNext <= room) violation = true;
		}
	}

	// Monotonicity: slightly larger room never yields fewer visible items
	const wider = computeVisibleCount(room + 20, widths, TRIGGER, GAP);
	if (wider < k) violation = true;

	// Active hidden count invariant
	const flags = widths.map((_, idx) => ((activeMask >> idx) & 1) === 1);
	const hiddenActive = countHiddenActive(flags, k, (flag) => flag);
	let expectedActive = 0;
	for (let i = k; i < n; i++) {
		if (flags[i]) expectedActive++;
	}
	if (hiddenActive !== expectedActive || hiddenActive > n - k) {
		violation = true;
	}
}

export function stepTrailingCollapse(nextRoom: RoomSize, nextNeeded: NeededSize) {
	room = nextRoom;
	trailingNeeded = nextNeeded;
	const first = computeTrailingCollapse({
		room,
		neededWidth: trailingNeeded,
		currentlyCollapsed: trailingCollapsed,
		hysteresis: HYSTERESIS
	});
	// Fixed-point stability: re-evaluating at the exact same room & neededWidth must never flip again
	const second = computeTrailingCollapse({
		room,
		neededWidth: trailingNeeded,
		currentlyCollapsed: first,
		hysteresis: HYSTERESIS
	});
	if (first !== second) violation = true;
	trailingCollapsed = first;
}

export function overflowInvariants() {
	return !violation;
}
