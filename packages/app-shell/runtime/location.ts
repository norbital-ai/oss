import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import type {
	BackgroundGeolocationPlugin,
	Location
} from '@capacitor-community/background-geolocation';
import { Clock, Context, Deferred, Effect, FiberMap, FiberSet, Option, Schema } from 'effect';
import { localized } from './native.ts';
import { NorbitalShell } from './plugin.ts';

class LocationFailure extends Schema.TaggedError<LocationFailure>()(
	'NorbitalShell.LocationFailure',
	{
		denied: Schema.Boolean,
		message: Schema.String
	}
) {}
const NativeFailure = Schema.Struct({
	code: Schema.optionalKey(Schema.String),
	message: Schema.optionalKey(Schema.String)
});
const native = <A>(work: () => Promise<A>) =>
	Effect.tryPromise({
		try: work,
		catch: (cause) => {
			const decoded = Schema.decodeUnknownOption(NativeFailure)(cause);
			return new LocationFailure({
				denied: Option.isSome(decoded) && decoded.value.code === 'NOT_AUTHORIZED',
				message:
					Option.isSome(decoded) &&
					decoded.value.message !== undefined &&
					decoded.value.message !== ''
						? decoded.value.message
						: localized('Location permission was refused.', '位置权限已被拒绝。')
			});
		}
	});
const Status = Schema.Struct({ enabled: Schema.Boolean, always: Schema.Boolean });
export const backgroundLocation = {
	status: native(() => NorbitalShell.locationStatus()).pipe(
		Effect.flatMap(Schema.decodeUnknownEffect(Status))
	),
	openSettings: native(() => NorbitalShell.openSettings()).pipe(Effect.asVoid)
};
export class LocationDriver extends Context.Service<
	LocationDriver,
	{
		readonly tracker: Pick<BackgroundGeolocationPlugin, 'addWatcher' | 'removeWatcher'>;
		readonly navigator: Partial<Pick<Navigator, 'geolocation'>>;
		readonly events: EventTarget;
		readonly android: boolean;
		readonly permission: () => Promise<{ display: string }>;
	}
>()('NorbitalShell.LocationDriver') {}
export const nativeLocation = () => ({
	tracker: registerPlugin<BackgroundGeolocationPlugin>('BackgroundGeolocation'),
	navigator,
	events: window,
	android: Capacitor.getPlatform() === 'android',
	permission: () => LocalNotifications.requestPermissions()
});
function positionOf(point: Location, now: number): GeolocationPosition {
	const coords = {
		latitude: point.latitude,
		longitude: point.longitude,
		accuracy: point.accuracy,
		altitude: point.altitude,
		altitudeAccuracy: point.altitudeAccuracy,
		heading: point.bearing,
		speed: point.speed,
		toJSON() {
			return {
				latitude: this.latitude,
				longitude: this.longitude,
				accuracy: this.accuracy,
				altitude: this.altitude,
				altitudeAccuracy: this.altitudeAccuracy,
				heading: this.heading,
				speed: this.speed
			};
		}
	};
	return {
		coords,
		timestamp: point.time ?? now,
		toJSON() {
			return { coords: coords.toJSON(), timestamp: this.timestamp };
		}
	};
}
/**
 * Replaces `navigator.geolocation` with the native tracker. With `background`, `watchPosition` keeps reporting while
 * the phone is locked (Android shows the tracker's foreground notification); `getCurrentPosition` is always foreground.
 */
export const installLocation = (background: boolean) =>
	Effect.gen(function* () {
		const { navigator, tracker, android, permission: request, events } = yield* LocationDriver;
		const run = yield* FiberSet.makeRuntime();
		const scope = yield* Effect.scope;
		let hidden = false;
		const originalGeo = Object.getOwnPropertyDescriptor(navigator, 'geolocation');
		const createdGeo = navigator.geolocation === undefined;
		const geo: Partial<Geolocation> = navigator.geolocation ?? {};
		const original = {
			watch: Object.getOwnPropertyDescriptor(geo, 'watchPosition'),
			current: Object.getOwnPropertyDescriptor(geo, 'getCurrentPosition'),
			clear: Object.getOwnPropertyDescriptor(geo, 'clearWatch')
		};
		if (navigator.geolocation === undefined)
			Object.defineProperty(navigator, 'geolocation', { value: geo, configurable: true });
		const watches = yield* FiberMap.make<number>();
		const active = (id: number) =>
			!hidden && scope.state._tag !== 'Closed' && FiberMap.hasUnsafe(watches, id);
		const runWatch = yield* FiberMap.runtime(watches)();
		let next = 0;
		const fail = (
			callback: PositionErrorCallback | null | undefined,
			denied: boolean,
			message: string
		) =>
			callback?.({
				code: denied ? 1 : 2,
				message,
				PERMISSION_DENIED: 1,
				POSITION_UNAVAILABLE: 2,
				TIMEOUT: 3
			});
		const clearWatch = (id: number) => {
			run(FiberMap.remove(watches, id));
		};
		const watch = (
			success: PositionCallback,
			error: PositionErrorCallback | null | undefined,
			continuous: boolean
		): number => {
			const id = ++next;
			if (hidden || scope.state._tag === 'Closed') return id;
			const effect = Effect.gen(function* () {
				if (continuous && android) {
					const permission = yield* native(request);
					if (permission.display !== 'granted')
						return yield* new LocationFailure({
							denied: true,
							message: localized(
								'Allow notifications to enable background location sharing.',
								'请允许通知权限以开启后台位置共享。'
							)
						});
				}
				yield* Effect.acquireRelease(
					native(() =>
						tracker.addWatcher(
							{
								...(continuous
									? {
											backgroundTitle: localized('Location sharing', '正在共享位置'),
											backgroundMessage: localized(
												'Your workspace is receiving your location while you are signed in.',
												'登录期间，工作区正在接收您的位置。'
											)
										}
									: {}),
								requestPermissions: true,
								stale: false,
								distanceFilter: 0
							},
							(point, problem) => {
								if (!active(id)) return;
								if (problem !== undefined) {
									const denied = problem.code === 'NOT_AUTHORIZED';
									if (denied) clearWatch(id);
									fail(error, denied, problem.message);
								} else if (point !== undefined)
									run(
										Clock.currentTimeMillis.pipe(
											Effect.tap((now) =>
												Effect.sync(() => {
													if (active(id)) success(positionOf(point, now));
												})
											)
										)
									);
							}
						)
					),
					(nativeId) =>
						native(() => tracker.removeWatcher({ id: nativeId })).pipe(
							Effect.tapCause(Effect.logWarning),
							Effect.ignore
						)
				);
				yield* Effect.never;
			}).pipe(
				Effect.scoped,
				Effect.catch((problem) =>
					Effect.sync(() => {
						if (!active(id)) return;
						fail(error, problem.denied, problem.message);
					})
				)
			);
			runWatch(id, effect);
			return id;
		};
		Object.defineProperty(geo, 'watchPosition', {
			configurable: true,
			value: (success: PositionCallback, error?: PositionErrorCallback | null) =>
				watch(success, error, background)
		});
		Object.defineProperty(geo, 'clearWatch', { configurable: true, value: clearWatch });
		Object.defineProperty(geo, 'getCurrentPosition', {
			configurable: true,
			value: (
				success: PositionCallback,
				error?: PositionErrorCallback | null,
				options?: PositionOptions
			) => {
				const first = Effect.scoped(
					Effect.gen(function* () {
						const answer = yield* Deferred.make<GeolocationPosition, GeolocationPositionError>();
						yield* Effect.acquireRelease(
							Effect.sync(() =>
								watch(
									(position) => run(Deferred.succeed(answer, position)),
									(problem) => run(Deferred.fail(answer, problem)),
									false
								)
							),
							(id) => FiberMap.remove(watches, id)
						);
						return yield* Deferred.await(answer);
					})
				);
				const request =
					options?.timeout === undefined || !Number.isFinite(options.timeout)
						? first
						: first.pipe(
								Effect.timeoutOrElse({
									duration: Math.max(0, options.timeout),
									orElse: () =>
										Effect.fail({
											code: 3,
											message: localized('Location request timed out.', '获取位置超时。'),
											PERMISSION_DENIED: 1,
											POSITION_UNAVAILABLE: 2,
											TIMEOUT: 3
										} satisfies GeolocationPositionError)
								})
							);
				run(
					request.pipe(
						Effect.matchEffect({
							onSuccess: (position) =>
								Effect.sync(() => {
									if (!hidden) success(position);
								}),
							onFailure: (problem) =>
								Effect.sync(() => {
									if (!hidden) error?.(problem);
								})
						})
					)
				);
			}
		});
		const pagehide = () => {
			hidden = true;
			run(FiberMap.clear(watches));
		};
		yield* Effect.acquireRelease(
			Effect.sync(() => events.addEventListener('pagehide', pagehide)),
			() => Effect.sync(() => events.removeEventListener('pagehide', pagehide))
		);
		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				yield* FiberMap.clear(watches);
				for (const [name, descriptor] of [
					['watchPosition', original.watch],
					['getCurrentPosition', original.current],
					['clearWatch', original.clear]
				] as const)
					if (descriptor === undefined) Reflect.deleteProperty(geo, name);
					else Object.defineProperty(geo, name, descriptor);
				if (createdGeo) {
					if (originalGeo === undefined) Reflect.deleteProperty(navigator, 'geolocation');
					else Object.defineProperty(navigator, 'geolocation', originalGeo);
				}
			})
		);
	});
/**
 * Native HTTP is the Android fetch ABI for workspace writes (`/__fuselage/act`): a locked phone suspends the WebView's
 * network stack, so background location writes travel through Capacitor's native client.
 */
export const installLocationTransport = Effect.gen(function* () {
	if (Capacitor.getPlatform() !== 'android') return;
	const browserFetch = window.fetch,
		run = yield* FiberSet.makeRuntimePromise();
	const transport: typeof fetch = (input, init) => {
		if (
			(typeof input !== 'string' && !(input instanceof URL)) ||
			init?.method !== 'POST' ||
			typeof init.body !== 'string'
		)
			return browserFetch.call(window, input, init);
		const url = new URL(String(input), location.href);
		if (url.origin !== location.origin || !url.pathname.endsWith('/__fuselage/act'))
			return browserFetch.call(window, input, init);
		return run(
			Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(init.body).pipe(
				Effect.flatMap((data) =>
					native(() =>
						CapacitorHttp.post({
							url: url.href,
							headers: {
								...Object.fromEntries(new Headers(init.headers)),
								Origin: location.origin
							},
							data,
							responseType: 'json',
							disableRedirects: true
						})
					)
				),
				Effect.map(
					(response) =>
						new Response(JSON.stringify(response.data), {
							status: response.status,
							headers: response.headers
						})
				)
			),
			init.signal == null ? {} : { signal: init.signal }
		);
	};
	window.fetch = transport;
	yield* Effect.addFinalizer(() =>
		Effect.sync(() => {
			if (window.fetch === transport) window.fetch = browserFetch;
		})
	);
});
