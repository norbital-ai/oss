// The shell's release watcher, one per boot (its tenant, environment and authority; its scope ends with them). The
// client graph this document runs is checked against the workspace's selected one on every live attachment, the first
// included, and whenever the route's lazy module fails to load. A different selection is adopted by one document
// reload once no page guard holds the page (a save in flight, an unsent draft); until then it waits, and once the guard
// clears the selection is read again, so a rollback meanwhile leaves the running graph in place. Metadata that cannot
// be read keeps the running graph and is retried a few times; a refusal keeps it too, and the path that refused says
// why. A lazy module of the running release that fails to load reloads that same release once: the attempt outlives
// the reload, and the module's next load clears it.
import { Effect, Option, Result, Schedule, Stream } from 'effect';
import type { SyncStatus } from '../page/fuselage.ts';
import type { ShellError, ShellMeta } from './api-types.ts';

/** The route's lazy module: loaded (or none), failed, or failed again after its one retry. */
export type ModuleState = 'loaded' | 'failed' | 'retried';

/** `adopt` a known selection other than the running graph, `retry` the running release for a failed module. */
export const release_step = (
	running: string | undefined,
	selected: string | undefined,
	lazy: ModuleState
): 'current' | 'adopt' | 'retry' =>
	running !== undefined && selected !== undefined && selected !== running
		? 'adopt'
		: lazy === 'failed'
			? 'retry'
			: 'current';

const RETRIED = 'fuselage.release.retried';
const attempt = (running: string | undefined, key: string) => `${running ?? ''} ${key}`;
const remembered = () => Result.getOrNull(Result.try(() => sessionStorage.getItem(RETRIED)));
const remember = (value: string | null) =>
	Result.try(() =>
		value === null ? sessionStorage.removeItem(RETRIED) : sessionStorage.setItem(RETRIED, value)
	);
/** The module loaded: a later failure of it may retry its release once again. */
export const module_loaded = (running: string | undefined, key: string): void => {
	if (remembered() === attempt(running, key)) remember(null);
};

/** No page guard vetoes leaving: the `beforeunload` a reload would raise, raised without leaving. */
export const unguarded = Effect.sync(() => {
	const leaving = new Event('beforeunload', { cancelable: true });
	window.dispatchEvent(leaving);
	return !leaving.defaultPrevented;
});
/** Offline, busy or a server failure: the selection may answer shortly. */
const transient = (error: ShellError) =>
	error.status === 0 || error.status === 429 || error.status >= 500;

export const adopt_release = Effect.fn('shell.adopt_release')(function* (o: {
	/** The live link's states: each attachment checks. */
	readonly states: Stream.Stream<SyncStatus>;
	/** A check outside an attachment: the route's lazy module failed to load. */
	readonly wake: Stream.Stream<void>;
	/** The workspace's selected client (the shell's metadata). */
	readonly selected: Effect.Effect<Pick<ShellMeta, 'client'>, ShellError>;
	/** The client graph this document runs: its first boot's, which no later boot replaces. */
	readonly running: string | undefined;
	/** The route's lazy module that failed to load, if any. */
	readonly failed: () => string | null;
	readonly reload: Effect.Effect<void>;
}) {
	const check: Effect.Effect<void> = Effect.gen(function* () {
		const meta = yield* o.selected.pipe(
			Effect.retry({ while: transient, times: 4, schedule: Schedule.exponential('500 millis') }),
			Effect.option
		);
		if (Option.isNone(meta)) return;
		const failed = o.failed();
		const lazy =
			failed === null
				? 'loaded'
				: remembered() === attempt(o.running, failed)
					? 'retried'
					: 'failed';
		const step = release_step(o.running, meta.value.client, lazy);
		if (step === 'current') return;
		if (!(yield* unguarded)) {
			// local only: no request while the guard holds, and none once the tab settles
			yield* unguarded.pipe(
				Effect.repeat({ until: (clear) => clear, schedule: Schedule.spaced('1 second') })
			);
			return yield* check;
		}
		if (step === 'retry' && failed !== null) {
			const saved = remember(attempt(o.running, failed));
			if (Result.isFailure(saved)) {
				yield* Effect.logWarning(
					'Skipping release retry reload because sessionStorage could not persist the retry guard',
					saved.failure
				);
				return;
			}
		}
		yield* o.reload;
	});
	yield* Stream.merge(
		o.states.pipe(
			Stream.changes,
			Stream.filter((state) => state === 'live')
		),
		o.wake
	).pipe(Stream.runForEach(() => check));
});
