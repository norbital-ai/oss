// Pure zero-dependency outbound delivery kernel (`outbound.ts` and `outbound*.verify.tla.ts`): whether a claimed message is
// handed to its provider, where an attempt that brought no receipt leaves it, and when delivery next has work. Who holds a
// message is the claim's to say (`queue.ts`).
import { computeRetryDelay } from '../sync/outbox.kernel.ts';

/** The attempts one message gets. One that found its link down is given back. */
export const MAX_ATTEMPTS = 8;
/** How long a message waits for a link that is down before it asks again; the link's connect (`resume`) comes first. */
export const PARKED_MS = 86_400_000;

/**
 * What a provider may hold of a message it gave no receipt for: nothing, or what it was handed. Handed again it reaches
 * the customer twice (`once`), unless the provider drops a repeat of the message's id (`repeatable`: `idempotent_sends`).
 */
export type Handoff = 'none' | 'once' | 'repeatable';
export const handoff = (idempotent: boolean): Handoff => (idempotent ? 'repeatable' : 'once');
/** As an attempt begins: a message claimed while `sending` lost the attempt before, whose send may have gone. */
export const claimedHandoff = (was: string, idempotent: boolean): Handoff =>
	was === 'sending' ? handoff(idempotent) : 'none';
/** Whether the attempt hands it over. One that may not asks nobody, and ends `unclear`. */
export const hands = (holds: Handoff): boolean => holds !== 'once';

/** How an attempt ended without a receipt. */
export type SendEnd =
	/** The account's link is down: the provider was not asked. */
	| 'link_down'
	/** The provider said no, for good or for now: it does not have the message. */
	| 'refused'
	| 'refused_for_now'
	/** The message cannot be sent as it is. */
	| 'invalid'
	/** Nothing here sends for this account. */
	| 'unavailable'
	/** Another host took the account over. */
	| 'fenced'
	/** A timeout, a dropped line, an answer that is no receipt: nobody knows. */
	| 'unclear';

/** Where an attempt without a receipt leaves its message. */
export type Unsent =
	/** It waits for its link, and the attempt is given back. */
	| { readonly to: 'parked' }
	/** It is tried again. `told`: its syncs hear of the first delay alone. */
	| { readonly to: 'queued'; readonly told: boolean }
	/** The customer may have it, so it is neither tried again nor recorded as failed. */
	| { readonly to: 'uncertain' }
	| { readonly to: 'failed' };
export const unsent = (end: SendEnd, holds: Handoff, attempt: number): Unsent => {
	if (end === 'link_down') return { to: 'parked' };
	const again = end === 'refused_for_now' || (end === 'unclear' && hands(holds));
	if (again && attempt < MAX_ATTEMPTS) return { to: 'queued', told: attempt === 1 };
	// after a handoff only an explicit refusal proves that the provider does not have it
	const unsure = holds !== 'none' && (end === 'unclear' || end === 'fenced');
	return { to: unsure ? 'uncertain' : 'failed' };
};

/** How long after its `attempt` began a message is tried again. */
export const retryWaitMs = (attempt: number): number => computeRetryDelay(attempt, 1_000, 300_000);

/**
 * When delivery runs again after a pass: at once (`now`) where it left work it could have done, else when what it read as
 * waiting after `now` is due (`nextSql`), even if that has come by since; none: nothing waits.
 */
export const nextDelivery = (
	pass: 'exhausted' | 'drained',
	now: number,
	due: number | undefined
): number | undefined => (pass === 'exhausted' ? now : due);
