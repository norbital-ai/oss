// Which browser a print of the standalone host gets (`render.ts`): there is one, the first print that needs it starts
// it, and those that ask meanwhile wait for that start. A dead one (it crashed, was killed, or its endpoint dropped it)
// never prints again, so the next print starts another in its place.

/** The host's one browser `B`; `W` is what a print waits on while another starts it. */
export type Slot<B, W> =
	| { readonly kind: 'empty' }
	| { readonly kind: 'starting'; readonly until: W }
	| { readonly kind: 'ready'; readonly browser: B };

/** What a print that asked does: print, wait and ask again, or start the browser and say how that `ended`. */
export type Asked<B, W> =
	| { readonly do: 'print'; readonly browser: B }
	| { readonly do: 'wait'; readonly until: W }
	| { readonly do: 'start' };

/** A print asks for the browser; `until` is what others wait on should it be the one to start it. */
export const ask = <B, W>(
	slot: Slot<B, W>,
	connected: (browser: B) => boolean,
	until: W
): { readonly slot: Slot<B, W>; readonly asked: Asked<B, W> } => {
	if (slot.kind === 'starting') return { slot, asked: { do: 'wait', until: slot.until } };
	if (slot.kind === 'ready' && connected(slot.browser))
		return { slot, asked: { do: 'print', browser: slot.browser } };
	return { slot: { kind: 'starting', until }, asked: { do: 'start' } };
};

/** The slot once a start ended, with its browser or (`null`) without one: then the next print that asks starts it. */
export const ended = <B>(browser: B | null): Slot<B, never> =>
	browser === null ? { kind: 'empty' } : { kind: 'ready', browser };
