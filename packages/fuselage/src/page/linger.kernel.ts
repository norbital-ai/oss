// Pure zero-dependency client view linger LRU eviction kernel (`fuselage.ts` and `linger.verify.tla.ts`).

/** How long a dormant view stays live-subscribed across tab hops before dropping into `retained_answers`. */
export const LINGER_DURATION = '5 minutes' as const;
/** Maximum dormant live views kept subscribed in memory per browser client. */
export const LINGER_MAX_VIEWS = 48;
/** Maximum aggregate serialized bytes of dormant live views kept subscribed per browser client (4 MiB). */
export const LINGER_MAX_BYTES = 4 * 1024 * 1024;

export type DormantView = {
	readonly id: string;
	readonly bytes: number;
};

/**
 * Selects oldest-first dormant view IDs to evict so the remaining dormant views stay within both
 * `maxViews` and `maxBytes`. Preserves chronological insertion order (oldest entries at index 0).
 */
export function selectLingerEvictions(
	dormant: readonly DormantView[],
	maxViews: number = LINGER_MAX_VIEWS,
	maxBytes: number = LINGER_MAX_BYTES
): readonly string[] {
	let count = dormant.length;
	let totalBytes = 0;
	for (const entry of dormant) totalBytes += Math.max(0, entry.bytes);
	if (count <= maxViews && totalBytes <= maxBytes) return [];
	const evicted: string[] = [];
	for (const entry of dormant) {
		if (count <= maxViews && totalBytes <= maxBytes) break;
		evicted.push(entry.id);
		count -= 1;
		totalBytes -= Math.max(0, entry.bytes);
	}
	return evicted;
}
