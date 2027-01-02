// Pure zero-dependency kernel of a planned close (`parking.ts`, `protocol/host-api.ts`, and their specs
// `parking.verify.tla.ts` and `parking.stages.verify.tla.ts`): a gate that holds new work out and says when none is inside,
// and the order a generation closes its gates in.

/** Where a gate stands: work passes it, it was asked to shut while some are inside, or it is shut and none is. */
export type Gate =
	| { readonly tag: 'open' | 'closing'; readonly inside: ReadonlySet<string> }
	| { readonly tag: 'shut' };

export const OPEN: Gate = { tag: 'open', inside: new Set() };

const closing = (inside: ReadonlySet<string>): Gate =>
	inside.size === 0 ? { tag: 'shut' } : { tag: 'closing', inside };

/** `id` passes an open gate, and is turned away from one asked to shut, however long ago it saw it open. */
export const enter = (gate: Gate, id: string): Gate =>
	gate.tag === 'open' ? { tag: 'open', inside: new Set(gate.inside).add(id) } : gate;

/** `id` is done, or stands at a boundary; a gate asked to shut does with the last of them. */
export const leave = (gate: Gate, id: string): Gate => {
	if (gate.tag === 'shut') return gate;
	const inside = new Set(gate.inside);
	inside.delete(id);
	return gate.tag === 'open' ? { tag: 'open', inside } : closing(inside);
};

/** Asked to shut, at once where none is inside. It never opens again: a parked generation only closes. */
export const park = (gate: Gate): Gate => (gate.tag === 'open' ? closing(gate.inside) : gate);

/** What of a generation parks: its queued runs, the automations pages call, and the agents' turns. */
export type Worker = 'runs' | 'calls' | 'turns';
/** The gates shut together, and how long they may take (`null`: as long as the host waits) before the next stage begins. */
export type Stage = { readonly park: readonly Worker[]; readonly withinMs: number | null };

/**
 * A generation's close, in order: the automations get `automationsMs` to end while turns work on, then every turn holds at
 * its next step. What is still inside after that is cut by the close, and the next generation takes it up.
 */
export const parkStages = (automationsMs: number): readonly Stage[] => [
	{ park: ['runs', 'calls'], withinMs: automationsMs },
	{ park: ['turns'], withinMs: null }
];
