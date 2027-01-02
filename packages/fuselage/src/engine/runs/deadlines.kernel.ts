// Pure zero-dependency kernel of what the host hears once queued work was removed (`deadlines.ts`,
// `deadlines.verify.tla.ts`). The host holds one instant for a workspace: `at` brings it forward, `settle` replaces it
// with what the statement that removed the work read. Work queued after that read told the host first, so what the host
// held of it is replaced with the rest.

/**
 * `told`: what the host was told is all that is due (`null`: nothing). `next`: what is due as the queue was read after
 * that. Answers what the host has yet to hear of, `null` for nothing.
 */
export const afterSettled = (told: string | null, next: string | null): string | null =>
	next === told ? null : next;
