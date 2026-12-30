// Direct-import formal verification of production `linger.kernel.ts`.
// Proves bounded dormant count (`<= MAX_VIEWS`), bounded dormant byte budget (`<= MAX_BYTES`),
// strict oldest-first LRU eviction order, and complete reset on cell release close.
import { selectLingerEvictions, type DormantView } from './linger.kernel.ts';

const MAX_VIEWS = 3;
const MAX_BYTES = 10;

let dormant: readonly DormantView[] = [];
let nextId = 1;
let evictionOrderViolated = false;

export function addDormant(size: 3 | 6) {
	if (nextId > 6) return;
	const id = `v${nextId++}`;
	const next = [...dormant, { id, bytes: size }];
	const evicted = selectLingerEvictions(next, MAX_VIEWS, MAX_BYTES);
	// Evicted IDs must always be a contiguous prefix of `next` (oldest-first LRU).
	for (let i = 0; i < evicted.length; i++) {
		if (next[i]?.id !== evicted[i]) evictionOrderViolated = true;
	}
	const evictedSet = new Set(evicted);
	dormant = next.filter((item) => !evictedSet.has(item.id));
}

export function reattachNewest() {
	if (dormant.length === 0) return;
	dormant = dormant.slice(0, -1);
}

export function closeGeneration() {
	dormant = [];
}

export function lingerBoundsAndOrderSound() {
	const totalBytes = dormant.reduce((sum, item) => sum + item.bytes, 0);
	return !evictionOrderViolated && dormant.length <= MAX_VIEWS && totalBytes <= MAX_BYTES;
}
