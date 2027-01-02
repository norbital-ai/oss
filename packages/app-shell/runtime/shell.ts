/**
 * The native Device runtime. The shell injects this bundle at document start into workspace pages (iOS
 * WKUserScript, Android WebViewCompat.addDocumentStartJavaScript) after Capacitor's bridge script, and it installs
 * `window.fuselage_device` + `window.fuselage_device_ready` before the workspace bundle runs. It never polls:
 * the Fuselage shell drives `notifications.show` from its own live lane.
 */
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { LocalNotifications } from '@capacitor/local-notifications';
import { Cause, Effect, Exit, FiberSet, Schema } from 'effect';
import {
	LocationDriver,
	nativeLocation,
	backgroundLocation,
	installLocation,
	installLocationTransport
} from './location.ts';
import { native } from './native.ts';
import { NotificationDriver, notifications } from './notifications.ts';
import { NorbitalShell } from './plugin.ts';

/** Written by `norbital-app generate` around this bundle. */
declare const NORBITAL_SHELL: unknown;
const ShellConfig = Schema.Struct({
	host: Schema.String,
	/** Set when the app is pinned to one workspace. */
	workspace: Schema.optionalKey(Schema.String),
	allow_navigation: Schema.Array(Schema.String),
	location: Schema.optionalKey(Schema.Struct({ background: Schema.Boolean })),
	notifications: Schema.Boolean
});
const Registration = Schema.Struct({
	kind: Schema.Literal('apns'),
	token: Schema.String,
	topic: Schema.String,
	environment: Schema.Literals(['development', 'production']),
	teamId: Schema.String
});
class DeviceFailure extends Schema.TaggedError<DeviceFailure>()('NorbitalShell.DeviceFailure', {
	cause: Schema.Defect()
}) {}
/** A pinned app's workspace origin, or an unpinned app's host and its subdomains (same scheme and port). */
const home = (url: URL, host: URL, workspace: URL | undefined) =>
	workspace === undefined
		? url.protocol === host.protocol &&
			url.port === host.port &&
			(url.hostname === host.hostname || url.hostname.endsWith(`.${host.hostname}`))
		: url.origin === workspace.origin;

/** A home origin, or an allowed HTTPS host on its default port. */
const trusted = (
	value: string,
	host: URL,
	workspace: URL | undefined,
	hosts: ReadonlyArray<string>
) => {
	let url: URL;
	try {
		// Not `URL.parse` / `URL.canParse`: the oldest supported WebViews (iOS 15) lack them.
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.username !== '' || url.password !== '') return false;
	if (home(url, host, workspace)) return true;
	if (url.protocol !== 'https:' || url.port !== '') return false;
	const name = url.hostname.toLowerCase();
	return hosts.some((rule) =>
		rule.startsWith('*.') ? name.endsWith(rule.slice(1)) : name === rule.toLowerCase()
	);
};

const install = Effect.gen(function* () {
	if (!Capacitor.isNativePlatform() || window.top !== window.self) return;
	const shell = yield* Schema.decodeUnknownEffect(ShellConfig)(NORBITAL_SHELL);
	const host = new URL(shell.host);
	const workspace = shell.workspace === undefined ? undefined : new URL(shell.workspace);
	if (!home(new URL(location.href), host, workspace)) return;
	const platform = Capacitor.getPlatform();
	if (platform !== 'ios' && platform !== 'android') return;
	const run = yield* FiberSet.makeRuntimePromise();
	const fork = yield* FiberSet.makeRuntime();
	const previous = Object.getOwnPropertyDescriptor(window, 'fuselage_device');

	// Mark the document as running inside the native shell and keep native status bars synced with `.dark`.
	let lastDark: boolean | null = null;
	const syncAppearance = () => {
		const root = document.documentElement;
		if (root === null) return;
		root.dataset.nativeShell = 'true';
		const dark = root.classList.contains('dark');
		if (dark === lastDark) return;
		lastDark = dark;
		fork(
			native(() => NorbitalShell.setAppearance({ dark })).pipe(
				Effect.tapCause(Effect.logWarning),
				Effect.ignore
			)
		);
	};
	syncAppearance();
	yield* Effect.acquireRelease(
		Effect.sync(() => {
			const observer = new MutationObserver(syncAppearance);
			const attach = () => {
				if (document.documentElement !== null) {
					observer.observe(document.documentElement, {
						attributes: true,
						attributeFilter: ['class']
					});
				}
				syncAppearance();
			};
			attach();
			document.addEventListener('DOMContentLoaded', attach, { once: true });
			window.addEventListener('fuselage:theme', syncAppearance);
			return () => {
				observer.disconnect();
				document.removeEventListener('DOMContentLoaded', attach);
				window.removeEventListener('fuselage:theme', syncAppearance);
				if (document.documentElement !== null) {
					delete document.documentElement.dataset.nativeShell;
				}
			};
		}),
		(stop) => Effect.sync(stop)
	);

	if (shell.location !== undefined) {
		yield* installLocation(shell.location.background).pipe(
			Effect.provideService(LocationDriver, nativeLocation())
		);
		yield* installLocationTransport;
	}

	const notices = shell.notifications
		? yield* notifications(() => location.origin).pipe(
				Effect.provideService(NotificationDriver, {
					status: () => LocalNotifications.checkPermissions(),
					request: () => LocalNotifications.requestPermissions(),
					schedule: (notice) => LocalNotifications.schedule({ notifications: [notice] }),
					subscribe: (tap) =>
						LocalNotifications.addListener('localNotificationActionPerformed', ({ notification }) =>
							tap(notification.extra)
						)
				})
			)
		: undefined;

	Object.defineProperty(window, 'fuselage_device', {
		value: Object.freeze({
			platform,
			// a pinned app (`norbital.app.ts` `workspace`) offers no other workspace; an unpinned one keeps the switcher
			...(workspace === undefined ? {} : { pinned: true }),
			...(shell.location === undefined
				? {}
				: {
						geolocation: Object.freeze({
							source: 'native',
							api: navigator.geolocation,
							...(shell.location.background
								? {
										background: Object.freeze({
											status: () => run(backgroundLocation.status),
											open_settings: () => run(backgroundLocation.openSettings)
										})
									}
								: {})
						})
					}),
			...(notices !== undefined
				? {
						notifications: Object.freeze({
							status: () => run(notices.status),
							request: () => run(notices.request),
							open_settings: () => run(backgroundLocation.openSettings),
							show: (notice: Parameters<typeof notices.show>[0]) => run(notices.show(notice)),
							on_open: notices.on_open
						}),
						...(platform === 'ios'
							? {
									push: Object.freeze({
										register: () =>
											run(
												native(() => NorbitalShell.pushRegistration()).pipe(
													Effect.flatMap(Schema.decodeUnknownEffect(Registration)),
													Effect.map((registration) => ({
														kind: registration.kind,
														endpoint: registration.token,
														keys: {
															topic: registration.topic,
															environment: registration.environment,
															team_id: registration.teamId
														}
													}))
												)
											)
									})
								}
							: {
									notices: Object.freeze({
										start: (options: { url: string }) =>
											run(
												native(() => NorbitalShell.startNotices({ url: options.url })).pipe(
													Effect.asVoid
												)
											),
										stop: () => run(native(() => NorbitalShell.stopNotices()).pipe(Effect.asVoid))
									})
								})
					}
				: {}),
			navigation: Object.freeze({
				open_external: (url: string) => run(native(() => Browser.open({ url })).pipe(Effect.asVoid))
			})
		}),
		configurable: true
	});

	yield* Effect.acquireRelease(
		native(() =>
			App.addListener('appUrlOpen', ({ url }) => {
				if (trusted(url, host, workspace, shell.allow_navigation)) location.assign(url);
			})
		),
		(listener) =>
			native(() => listener.remove()).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
	);
	if (platform === 'android') {
		yield* Effect.acquireRelease(
			native(() =>
				App.addListener('backButton', ({ canGoBack }) => {
					// Let the top sheet, menu or editor handle Back before moving the page.
					const escape = new KeyboardEvent('keydown', {
						key: 'Escape',
						bubbles: true,
						cancelable: true
					});
					if (!(document.activeElement ?? document).dispatchEvent(escape)) return;
					if (canGoBack) history.back();
					else
						fork(
							native(() => App.exitApp()).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
						);
				})
			),
			(listener) =>
				native(() => listener.remove()).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
		);
	}
	yield* Effect.addFinalizer(() =>
		Effect.sync(() => {
			if (previous === undefined) Reflect.deleteProperty(window, 'fuselage_device');
			else Object.defineProperty(window, 'fuselage_device', previous);
		})
	);
});

// Not `Promise.withResolvers`: the oldest supported WebViews (iOS 15) lack it.
const ready: { resolve: () => void; reject: (cause: DeviceFailure) => void } = {
	resolve: () => undefined,
	reject: () => undefined
};
const readyPromise = new Promise<void>((resolve, reject) => {
	ready.resolve = resolve;
	ready.reject = reject;
});
Object.defineProperty(window, 'fuselage_device_ready', {
	value: readyPromise,
	configurable: true
});
// Keep the published promise rejecting for consumers even when native startup fails before their modules arrive.
void readyPromise.catch(() => undefined);

/** The page owns one scope; interruption closes native listeners and location watchers. */
const dispose = Effect.runCallback(
	Effect.scoped(
		Effect.forkScoped(
			install.pipe(
				Effect.onExit((exit) =>
					Effect.sync(() => {
						if (Exit.isSuccess(exit)) ready.resolve();
						else ready.reject(new DeviceFailure({ cause: Cause.squash(exit.cause) }));
					})
				),
				Effect.tapCause(Effect.logError),
				Effect.ignore
			),
			{ startImmediately: true }
		).pipe(Effect.andThen(Effect.never))
	)
);
let closed = false;
const restored = (event: PageTransitionEvent) => {
	// Restored pages hold device captured from the closed scope; a fresh document must capture the new scope.
	if (event.persisted && closed) {
		window.removeEventListener('pageshow', restored);
		location.reload();
	}
};
window.addEventListener(
	'pagehide',
	(event) => {
		if (closed) return;
		closed = true;
		if (!event.persisted) window.removeEventListener('pageshow', restored);
		dispose();
	},
	{ once: true }
);
window.addEventListener('pageshow', restored);
