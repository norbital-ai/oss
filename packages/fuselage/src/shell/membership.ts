// A member's page asks again who it is for only when that may have changed: its live link dropped, the network came
// back, or the browser restored the page from its back/forward cache. A page leaving for that cache is hidden first,
// so a restore paints nothing until the workspace answers. The same member shows the page again; a definitive refusal,
// or an answer for someone else, ends it (`deny`: its rows and retained answers go, and the denial shows). Offline, busy
// or a server error decides nothing: it is asked again a few times, then the page stays as an offline page does, until
// the link or the network returns.
import { Effect, Result, Schedule, Stream } from 'effect';
import type { SyncStatus } from '../page/fuselage.ts';
import { ShellError } from './api-types.ts';

/** Offline, busy or a server failure: no membership decision. */
const transient = (error: ShellError) =>
	error.status === 0 || error.status === 429 || error.status >= 500;
/** A page the browser keeps in, or brings back from, its back/forward cache. */
const persisted = (event: Event) => 'persisted' in event && event.persisted === true;

export const confirm_member = Effect.fn('shell.confirm_member')(function* (o: {
	/** The live link's states: a link that was live and drops asks again. */
	readonly states: Stream.Stream<SyncStatus>;
	/** The member the page was booted for. */
	readonly member: string;
	/** The member the workspace answers the page is for now (`null`: no member). */
	readonly authority: Effect.Effect<string | null, ShellError>;
	/** Hides or shows the page at once: the browser freezes it right after `pagehide`, before any later turn. */
	readonly conceal: (hidden: boolean) => void;
	readonly deny: (error: ShellError) => Effect.Effect<void>;
}) {
	// a check that began before the page left for the cache never reveals it: only the restore's own check does
	let left = 0;
	const check = Effect.gen(function* () {
		const since = left;
		const now = yield* o.authority.pipe(
			Effect.retry({ while: transient, times: 4, schedule: Schedule.exponential('500 millis') }),
			Effect.result
		);
		if (Result.isSuccess(now) && now.success !== o.member)
			return yield* o.deny(
				new ShellError({
					code: 'notMember',
					message: 'You are no longer a member of this workspace.',
					status: 401
				})
			);
		if (Result.isFailure(now) && !transient(now.failure)) return yield* o.deny(now.failure);
		if (since === left) o.conceal(false);
	});
	let was: SyncStatus = 'idle';
	const dropped = o.states.pipe(
		Stream.filter((state) => {
			const drop = was === 'live' && state === 'connecting';
			was = state;
			return drop;
		})
	);
	const hide = (event: Event) => {
		if (!persisted(event)) return;
		left++;
		o.conceal(true);
	};
	window.addEventListener('pagehide', hide);
	yield* Stream.merge(
		Stream.merge(
			dropped,
			Stream.fromEventListener<Event>(window, 'pageshow').pipe(Stream.filter(persisted))
		),
		Stream.fromEventListener(window, 'online')
	).pipe(
		Stream.runForEach(() => check),
		Effect.ensuring(Effect.sync(() => window.removeEventListener('pagehide', hide)))
	);
});
