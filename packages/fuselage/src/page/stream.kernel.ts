// Pure zero-dependency kernel of the one live connection a browser's tabs share (`stream.ts` and `stream*.verify.tla.ts`):
// what a tab does with what it hears on the tabs' channel, what taking the connection over changes, and what a stream that
// ended waits for. Who leads is the Web Lock's to say: it passes, in the order they asked, to one tab at a time.

/** A follower attaches views to the leader's (`V`: a view and its read), or detaches them. */
export type Holds<V> =
	| { readonly tab: string; readonly attach: readonly V[] }
	| { readonly tab: string; readonly detach: readonly string[] };
/** What tabs say on their channel: a frame the leader applied, or one of these. */
export type Said<V> =
	| string
	/** A tab that joined asks for the leader's greeting. */
	| { readonly ask: string }
	/** The greeting (`hello`) of the leader's connection: to every tab as it opens, or to the tab that asked. */
	| { readonly hello: string; readonly to?: string | undefined }
	/** A frame to one tab. */
	| { readonly to: string; readonly frame: string }
	| Holds<V>;

/** A tab's part in the connection, and the greeting it knows: as it follows, the last it heard; as it leads, its own. */
export type Part = {
	readonly part: 'follows' | 'leads' | 'closed';
	readonly hello: string | undefined;
};
export const JOINED: Part = { part: 'follows', hello: undefined };
/** The lock passed to this tab, which opened its own stream: what it heard of the connection before is no answer now. */
export const LEADS: Part = { part: 'leads', hello: undefined };
export const CLOSED: Part = { part: 'closed', hello: undefined };

/** What a tab does with what it heard. */
export type Heard<V> =
	| { readonly does: 'nothing' }
	/** A frame for its own views. */
	| { readonly does: 'deliver'; readonly data: string }
	/** A connection it has not heard of: it keeps the greeting, and delivers it, so that its views attach again. */
	| { readonly does: 'greet'; readonly hello: string }
	/** The leader answers a tab that joined. */
	| { readonly does: 'answer'; readonly to: string; readonly hello: string }
	/** The leader takes another tab's views in, or lets them go. */
	| { readonly does: 'hold'; readonly hold: Holds<V> };
const NOTHING = { does: 'nothing' } as const;
export const hears = <V>({ part, hello }: Part, me: string, said: Said<V>): Heard<V> => {
	if (part === 'closed') return NOTHING;
	const leads = part === 'leads';
	if (typeof said === 'string') return leads ? NOTHING : { does: 'deliver', data: said };
	if ('ask' in said)
		return leads && hello !== undefined ? { does: 'answer', to: said.ask, hello } : NOTHING;
	if ('tab' in said) return leads ? { does: 'hold', hold: said } : NOTHING;
	if (leads) return NOTHING;
	if ('hello' in said)
		// every tab attaches again on a new connection's greeting; the answer to its question counts only while it has none
		return said.to === undefined || (said.to === me && hello === undefined)
			? { does: 'greet', hello: said.hello }
			: NOTHING;
	return said.to === me ? { does: 'deliver', data: said.frame } : NOTHING;
};

/** Why a stream ended: the page asked for another, the page is hidden, its address refused it, or its line broke. */
export type Ended = 'asked' | 'hidden' | 'refused' | 'broken';
/** A line that broke before one frame came was refused by the address it opened; a tab that follows opened none. */
export const brokenAs = (
	heard: boolean,
	address: string | undefined
): { readonly ended: 'refused'; readonly by: string } | { readonly ended: 'broken' } =>
	heard || address === undefined ? { ended: 'broken' } : { ended: 'refused', by: address };
/** What the next stream waits for. `told`: as long as the address says, and no less than the backoff. */
export const waitsFor = (ended: Ended): 'nothing' | 'visible' | 'backoff' | 'told' => {
	switch (ended) {
		case 'asked':
			return 'nothing';
		case 'hidden':
			return 'visible';
		case 'refused':
			return 'told';
		case 'broken':
			return 'backoff';
	}
};
/** The seconds an address that refused a stream says to wait (`Retry-After` of a 503); 0 where it says none. */
export const toldSeconds = (status: number, retryAfter: string | null): number => {
	const seconds = status === 503 ? Number(retryAfter) : 0;
	return seconds > 0 ? seconds : 0;
};
