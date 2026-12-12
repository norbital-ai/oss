import { expect, it } from '@effect/vitest';
import { Deferred, Effect, Exit, Fiber, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import type {
	BackgroundGeolocationPlugin,
	Location
} from '@capacitor-community/background-geolocation';
import { installLocation, LocationDriver } from '../runtime/location.ts';
import { notifications, NotificationDriver } from '../runtime/notifications.ts';

const a = 'https://first.example.test';
const b = 'https://second.example.test';
it.effect('only the latest valid early tap reaches its own workspace and initial subscriber', () =>
	Effect.gen(function* () {
		const scope = yield* Scope.make();
		let origin = a;
		let tap: (data: unknown) => void = () => {};
		let removed = 0;
		let granted = false;
		const shown: unknown[] = [];
		const opened: string[] = [];
		const notices = yield* notifications(() => origin).pipe(
			Effect.provideService(NotificationDriver, {
				status: async () => ({ display: granted ? 'granted' : 'prompt' }),
				request: async () => ({ display: 'denied' }),
				schedule: async ({ extra }) => shown.push(extra),
				subscribe: async (listener) => {
					tap = listener;
					return {
						remove: async () => {
							removed++;
						}
					};
				}
			}),
			Scope.provide(scope)
		);
		const notice = { id: '1', title: 'New', body: null, path: '/today' };
		expect(yield* notices.request).toBe('denied');
		yield* notices.show(notice);
		expect(shown).toHaveLength(0);
		granted = true;
		yield* notices.show(notice);
		expect(shown).toEqual([{ origin: a, path: '/today' }]);
		tap({ origin: a, path: '/old' });
		tap(shown[0]);
		tap({ origin: b, path: '/elsewhere' });
		tap({ origin: a, path: '//elsewhere.example.test' });
		tap({ path: '/unowned' });
		const off = notices.on_open((path) => opened.push(path));
		expect(opened).toEqual(['/today']);
		off();
		tap(shown[0]);
		notices.on_open((path) => opened.push(path));
		origin = b;
		tap(shown[0]);
		yield* notices.show(notice);
		yield* Scope.close(scope, Exit.void);
		origin = a;
		tap(shown[0]);
		expect(removed).toBe(1);
		expect(opened).toEqual(['/today']);
		expect(shown).toHaveLength(1);
	})
);

const point: Location = {
	latitude: 1,
	longitude: 2,
	accuracy: 3,
	altitude: null,
	altitudeAccuracy: null,
	simulated: true,
	bearing: null,
	speed: null,
	time: null
};

it.effect('closes a late watcher once, without delivering after pagehide', () =>
	Effect.gen(function* () {
		const navigator: Partial<Pick<Navigator, 'geolocation'>> = {};
		const events = new EventTarget();
		const registered = yield* Deferred.make<void>();
		const registration = Promise.withResolvers<string>();
		const removed: string[] = [];
		const scope = yield* Scope.make();
		let send: Parameters<BackgroundGeolocationPlugin['addWatcher']>[1] = () => {};
		yield* installLocation(true).pipe(
			Effect.provideService(LocationDriver, {
				navigator,
				events,
				android: true,
				permission: async () => ({ display: 'granted' }),
				tracker: {
					addWatcher: (_options, callback) => {
						send = callback;
						Deferred.doneUnsafe(registered, Effect.void);
						return registration.promise;
					},
					removeWatcher: async ({ id }) => {
						removed.push(id);
					}
				}
			}),
			Scope.provide(scope)
		);
		const received = yield* Deferred.make<number>();
		let calls = 0;
		navigator.geolocation?.watchPosition((position) => {
			calls++;
			Deferred.doneUnsafe(received, Effect.succeed(position.timestamp));
		});
		yield* Deferred.await(registered);
		yield* TestClock.setTime(1234);
		send(point);
		expect(yield* Deferred.await(received)).toBe(1234);
		events.dispatchEvent(new Event('pagehide'));
		const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
		send(point);
		registration.resolve('late');
		yield* Fiber.join(closing);
		send(point);
		expect(calls).toBe(1);
		expect(removed).toEqual(['late']);
		expect(navigator.geolocation).toBeUndefined();
	})
);

it.effect('a refused background permission never starts a watcher', () =>
	Effect.gen(function* () {
		const navigator: Partial<Pick<Navigator, 'geolocation'>> = {};
		const denied = yield* Deferred.make<number>();
		let starts = 0;
		yield* installLocation(true).pipe(
			Effect.provideService(LocationDriver, {
				navigator,
				events: new EventTarget(),
				android: true,
				permission: async () => ({ display: 'denied' }),
				tracker: {
					addWatcher: async () => {
						starts++;
						return 'denied';
					},
					removeWatcher: async () => {}
				}
			})
		);
		navigator.geolocation?.watchPosition(
			() => {},
			(problem) => Deferred.doneUnsafe(denied, Effect.succeed(problem.code))
		);
		expect(yield* Deferred.await(denied)).toBe(1);
		expect(starts).toBe(0);
	})
);
