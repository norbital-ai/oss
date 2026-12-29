import type { Authority, EngineActor, MemberActor } from '../contracts.ts';

/**
 * The member an actor acts as: a member, or the member an envoy's direct message binds (`linked`, `Authorities.envoy`).
 * Nobody otherwise: an envoy in a group, a visitor, an API key, the system. `actor.*` and `ctx.starter` both read it.
 */
export const acting_member = (a: EngineActor): MemberActor | null =>
	a.kind === 'member' ? a : a.kind === 'envoy' ? (a.linked ?? null) : null;

/** Native attribution columns name members, anonymous visitors and an envoy's linked member. */
export const actor_id = (a: EngineActor): string | null =>
	a.kind === 'member'
		? a.id
		: a.kind === 'envoy'
			? a.member
			: a.kind === 'visitor' && a.anonymous === true
				? a.visitor
				: null;

/**
 * Whether someone not signed in caused this work: a visitor, an envoy's correspondent no member is, or a run or agent
 * task one of them caused. What it queues is marked (`trigger.visitor`), and waits behind everyone else's (`Runs.claim`).
 */
export const visitorsWork = ({ actor, visitor }: Pick<Authority, 'actor' | 'visitor'>): boolean =>
	visitor === true || actor.kind === 'visitor' || (actor.kind === 'envoy' && actor.member === null);

/** History's actor: `<kind>:<id>`. */
export const actor_ref = (a: EngineActor): string =>
	`${a.kind}:${a.kind === 'member' ? a.id : a.kind === 'system' ? a.run : a.kind === 'api_key' ? a.key : a.kind === 'visitor' ? a.visitor : a.sender}`;
