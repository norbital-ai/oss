import { expect, it } from '@effect/vitest';
import { Deferred, Effect, Exit, Fiber, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import type {
	BackgroundGeolocationPlugin,
	Location
} from '@capacitor-community/background-geolocation';
import { installLocation, LocationDriver } from '../runtime/location.ts';
import { isChinese, native } from '../runtime/native.ts';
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

const withGlobals = (overrides: Readonly<Record<string, PropertyDescriptor | undefined>>) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const previous = new Map<string, PropertyDescriptor | undefined>();
			for (const [key, descriptor] of Object.entries(overrides)) {
				previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
				if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
				else Object.defineProperty(globalThis, key, descriptor);
			}
			return previous;
		}),
		(previous) =>
			Effect.sync(() => {
				for (const [key, descriptor] of previous) {
					if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
					else Object.defineProperty(globalThis, key, descriptor);
				}
			})
	);

const valueProp = (value: unknown): PropertyDescriptor => ({
	value,
	configurable: true,
	writable: true
});

it.effect('detects Chinese locale with storage > document > navigator precedence', () =>
	Effect.scoped(
		Effect.gen(function* () {
			let stored: string | null = null;
			let throwStorage = false;
			const storage = {
				getItem: () => {
					if (throwStorage) throw new Error('SecurityError');
					return stored;
				}
			};
			const doc = { documentElement: { lang: '' } };
			const nav = { language: 'en-US' };
			yield* withGlobals({
				localStorage: valueProp(storage),
				document: valueProp(doc),
				navigator: valueProp(nav)
			});

			expect(isChinese()).toBe(false);
			const enFailure = yield* Effect.flip(native(() => Promise.reject({})));
			expect(enFailure.message).toBe('The native app could not complete this operation.');

			nav.language = 'zh-CN';
			expect(isChinese()).toBe(true);
			const zhFailure = yield* Effect.flip(native(() => Promise.reject({})));
			expect(zhFailure.message).toBe('原生应用无法完成此操作。');

			doc.documentElement.lang = 'en';
			expect(isChinese()).toBe(false);

			stored = 'zh-Hans';
			expect(isChinese()).toBe(true);

			stored = 'en';
			doc.documentElement.lang = 'zh';
			expect(isChinese()).toBe(false);

			throwStorage = true;
			expect(isChinese()).toBe(true);
		})
	)
);

it.effect('localizes location prompts and failure messages for Chinese and English', () =>
	Effect.scoped(
		Effect.gen(function* () {
			let locale = 'zh';
			yield* withGlobals({
				localStorage: valueProp({ getItem: () => locale }),
				document: undefined,
				navigator: valueProp({ language: 'en-US' })
			});

			const runCase = (expected: {
				readonly title: string;
				readonly message: string;
				readonly notifications: string;
				readonly refused: string;
				readonly timedOut: string;
			}) =>
				Effect.scoped(
					Effect.gen(function* () {
						const navigator: Partial<Pick<Navigator, 'geolocation'>> = {};
						const observedOptions = yield* Deferred.make<{
							readonly backgroundTitle?: string;
							readonly backgroundMessage?: string;
						}>();
						let allowNotifications = true;
						let failAddWatcher = false;
						yield* installLocation(true).pipe(
							Effect.provideService(LocationDriver, {
								navigator,
								events: new EventTarget(),
								android: true,
								permission: async () => ({ display: allowNotifications ? 'granted' : 'denied' }),
								tracker: {
									addWatcher: async (options) => {
										if (failAddWatcher) throw { code: 'NOT_AUTHORIZED' };
										if (options.backgroundTitle !== undefined)
											Deferred.doneUnsafe(observedOptions, Effect.succeed(options));
										return 'watch-1';
									},
									removeWatcher: async () => {}
								}
							})
						);

						navigator.geolocation?.watchPosition(() => {});
						const options = yield* Deferred.await(observedOptions);
						expect(options.backgroundTitle).toBe(expected.title);
						expect(options.backgroundMessage).toBe(expected.message);

						allowNotifications = false;
						const notifDenied = yield* Deferred.make<GeolocationPositionError>();
						navigator.geolocation?.watchPosition(
							() => {},
							(problem) => Deferred.doneUnsafe(notifDenied, Effect.succeed(problem))
						);
						expect((yield* Deferred.await(notifDenied)).message).toBe(expected.notifications);

						allowNotifications = true;
						failAddWatcher = true;
						const refused = yield* Deferred.make<GeolocationPositionError>();
						navigator.geolocation?.watchPosition(
							() => {},
							(problem) => Deferred.doneUnsafe(refused, Effect.succeed(problem))
						);
						expect((yield* Deferred.await(refused)).message).toBe(expected.refused);

						failAddWatcher = false;
						const timedOut = yield* Deferred.make<GeolocationPositionError>();
						const timedOptions: PositionOptions = { ['timeout']: 100 };
						navigator.geolocation?.getCurrentPosition(
							() => {},
							(problem) => Deferred.doneUnsafe(timedOut, Effect.succeed(problem)),
							timedOptions
						);
						yield* TestClock.adjust(100);
						expect((yield* Deferred.await(timedOut)).message).toBe(expected.timedOut);
					})
				);

			yield* runCase({
				title: '正在共享位置',
				message: '登录期间，工作区正在接收您的位置。',
				notifications: '请允许通知权限以开启后台位置共享。',
				refused: '位置权限已被拒绝。',
				timedOut: '获取位置超时。'
			});

			locale = 'en';
			yield* runCase({
				title: 'Location sharing',
				message: 'Your workspace is receiving your location while you are signed in.',
				notifications: 'Allow notifications to enable background location sharing.',
				refused: 'Location permission was refused.',
				timedOut: 'Location request timed out.'
			});
		})
	)
);
