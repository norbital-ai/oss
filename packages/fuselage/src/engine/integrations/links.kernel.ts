// Pure zero-dependency link kernel (`links.ts` and `links.verify.tla.ts`): the life of one opened link, what this host may
// still do with it, and what each event moves it to. What the provider reports of the account is its status, not this.

/** What the account's line has to say to a reconcile, which repairs what a webhook missed. */
type Line =
	/** The host kept it connected (`Link.resumed`) and it has reported nothing since: its first `connected` is no connect. */
	| 'kept'
	/** A message may have moved since the last reconcile, or none has run. */
	| 'moved'
	/** The last reconcile found no recent thread and no message moved since: the next has nothing to ask. */
	| 'quiet';

/**
 * A link's life. `epoch` is the one its credentials were last read or written under: the store takes a write under no
 * other, so whoever opens the account next moves the epoch on and fences this link out.
 */
export type LinkLife =
	/** `retired`: a new import start closes it soon. It still answers and stores credentials, and imports nothing more. */
	| { readonly state: 'open' | 'retired'; readonly epoch: string | null; readonly line: Line }
	/** Another host opened the account. This link stopped for good. */
	| { readonly state: 'replaced' };

export const openedLife = (epoch: string | null): LinkLife => ({
	state: 'open',
	epoch,
	line: 'moved'
});

/** The provider answered that the host kept this line. */
export const resumedLife = (life: LinkLife): LinkLife =>
	life.state === 'replaced' ? life : { ...life, line: 'kept' };

/** The epoch a credential write goes out under, one write of a link at a time; none once the link was replaced. */
export const writeEpoch = (
	life: LinkLife
): { readonly kind: 'write'; readonly epoch: string | null } | { readonly kind: 'fenced' } =>
	life.state === 'replaced' ? { kind: 'fenced' } : { kind: 'write', epoch: life.epoch };

/** The write sent out under `sent` landed and left the store at `epoch`: the link's next write goes out under that. */
export const writtenLife = (life: LinkLife, sent: string | null, epoch: string | null): LinkLife =>
	life.state === 'replaced' || life.epoch !== sent ? life : { ...life, epoch };

/** The store refused a write's epoch: another host has the account. `undefined` once that was already known. */
export const replacedLife = (life: LinkLife): LinkLife | undefined =>
	life.state === 'replaced' ? undefined : { state: 'replaced' };

/** The import start changed: what this link still brings was chosen under the old one. */
export const retiredLife = (life: LinkLife): LinkLife =>
	life.state === 'replaced' ? life : { ...life, state: 'retired' };

/** What becomes of an event the provider emits. */
export const importVerdict = (life: LinkLife): 'import' | 'source_changed' | 'fenced' =>
	life.state === 'open' ? 'import' : life.state === 'retired' ? 'source_changed' : 'fenced';

/** A message came in or goes out, or a reconcile found a recent thread. A kept line stays one until it reports. */
export const movedLife = (life: LinkLife): LinkLife =>
	life.state !== 'replaced' && life.line === 'quiet' ? { ...life, line: 'moved' } : life;

/** The provider reports its status. `connect`: this is a connect, whose missed messages a reconcile repairs. */
export const reportedLife = (
	life: LinkLife,
	connected: { readonly was: boolean; readonly now: boolean }
): { readonly life: LinkLife; readonly connect: boolean } =>
	life.state === 'replaced'
		? { life, connect: false }
		: {
				life: life.line === 'kept' ? { ...life, line: 'moved' } : life,
				connect: connected.now && !connected.was && life.line !== 'kept'
			};

/** Whether a reconcile of this link goes on, from thread to thread. */
export const reconciles = (life: LinkLife, connected: boolean): boolean =>
	life.state === 'open' && connected;
/** A reconcile begins, or has nothing to ask. Quiet from here on: a message that lands while it reads says otherwise. */
export const reconcilingLife = (life: LinkLife, connected: boolean): LinkLife | undefined =>
	life.state === 'open' && connected && life.line !== 'quiet'
		? { ...life, line: 'quiet' }
		: undefined;

/** Whether a pairing goes to the link that stands. A database is always opened anew, to be tested. */
export const pairsInPlace = (
	standing: { readonly life: LinkLife; readonly provider: string },
	chosen: { readonly provider: string; readonly database: boolean }
): boolean =>
	standing.life.state !== 'replaced' && standing.provider === chosen.provider && !chosen.database;

/** Whether a link paired anew begins from the stored credentials: its own provider's, no other host having taken them. */
export const keepsCredentials = (
	standing: LinkLife | undefined,
	stored: unknown,
	provider: string
): boolean => stored === provider && standing?.state !== 'replaced';
