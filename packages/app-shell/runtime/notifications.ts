import { Context, Effect, Option, Schema } from 'effect';
import { native } from './native.ts';

const Tap = Schema.Struct({
	origin: Schema.String,
	path: Schema.String.check(Schema.isPattern(/^\/(?![\/\\])[^\x00-\x1f]*$/))
});
type Notice = { id: string; title: string; body: string | null; path: string };
type Scheduled = { id: number; title: string; body: string; extra: typeof Tap.Type };
type Permission = Promise<{ display: string }>;

export class NotificationDriver extends Context.Service<
	NotificationDriver,
	{
		readonly status: () => Permission;
		readonly request: () => Permission;
		readonly schedule: (notice: Scheduled) => Promise<unknown>;
		readonly subscribe: (tap: (extra: unknown) => void) => Promise<{ remove(): Promise<void> }>;
	}
>()('NorbitalShell.NotificationDriver') {}

const access = ({ display }: { display: string }): 'granted' | 'denied' | 'prompt' =>
	display === 'granted' || display === 'denied' ? display : 'prompt';
// Capacitor requires a stable, signed 31-bit id, including when two tenants use the same notice id.
const numericId = (id: string) =>
	[...id].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) | 0, 7) & 0x7fffffff;

export const notifications = Effect.fn('shell.notifications')(function* (
	currentOrigin: () => string
) {
	const driver = yield* NotificationDriver;
	const origin = currentOrigin();
	const listeners = new Set<(path: string) => void>();
	let waitingForFirst = true;
	let pending: string | undefined;
	const scope = yield* Effect.scope;
	const active = () => scope.state._tag !== 'Closed' && currentOrigin() === origin;
	yield* Effect.acquireRelease(
		native(() =>
			driver.subscribe((extra) => {
				const tap = Schema.decodeUnknownOption(Tap)(extra);
				if (!active() || Option.isNone(tap) || tap.value.origin !== origin) return;
				if (waitingForFirst) pending = tap.value.path;
				else for (const listener of listeners) listener(tap.value.path);
			})
		),
		(subscription) =>
			native(() => subscription.remove()).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
	);
	const status = native(driver.status).pipe(Effect.map(access));
	return {
		status,
		request: native(driver.request).pipe(Effect.map(access)),
		show: (notice: Notice) =>
			Effect.gen(function* () {
				if ((yield* status) !== 'granted' || !active()) return;
				yield* native(() =>
					driver.schedule({
						id: numericId(origin + '/' + notice.id),
						title: notice.title,
						body: notice.body ?? '',
						extra: { origin, path: notice.path }
					})
				);
			}),
		on_open: (listener: (path: string) => void) => {
			waitingForFirst = false;
			listeners.add(listener);
			const path = pending;
			pending = undefined;
			if (path !== undefined && active()) listener(path);
			return () => {
				listeners.delete(listener);
			};
		}
	};
});
