// the device's platform-free half (shell/device-session.ts): which inbox notices are raised, taps navigating,
// the push endpoint stored and forgotten, the shell's notice service, and links out of the workspace.
import { afterEach, describe, expect, it, vi } from '@effect/vitest';
import { Effect, Exit, Fiber, Queue, Scope, Stream } from 'effect';
import type { DeviceApi, DeviceNotice } from '../src/page/device.ts';
import type { PushBody } from '../src/protocol/schema.ts';
import {
	freshNotices,
	inboxNotices,
	deviceSession,
	open_external
} from '../src/shell/device-session.ts';
import { webPush } from '../src/shell/web-device.ts';

const row = (id: string, read = false, link: { model: string; id: string } | null = null) => ({
	id,
	title: `T ${id}`,
	body: null,
	link,
	at: '2026-10-17T00:00:00.000Z',
	read,
	source: 'app' as const
});

// files share a worker: a stubbed `document` left behind makes the next file's DOM libraries believe they run in a browser
afterEach(() => vi.unstubAllGlobals());

describe('the device environment', () => {
	it('raises only unread notices the previous answer did not hold, oldest first', () => {
		expect(freshNotices(null, inboxNotices({ rows: [row('a')] }))).toEqual([]);
		expect(
			freshNotices(
				new Set(['a']),
				inboxNotices({
					rows: [row('d'), row('c', false, { model: 'jobs', id: '1' }), row('b', true), row('a')]
				})
			)
		).toEqual([
			{ id: 'c', title: 'T c', body: null, path: '/personal/approvals?record=jobs/1' },
			{ id: 'd', title: 'T d', body: null, path: '/personal/approvals' }
		]);
		expect(inboxNotices({ rows: [{ id: 1 }, row('a')] })).toEqual([row('a')]);
		expect(inboxNotices('not an answer')).toEqual([]);
	});

	it.live('drives a shell environment for a signed-in member within its scope', () =>
		Effect.gen(function* () {
			vi.stubGlobal('document', { visibilityState: 'hidden', querySelector: () => null });
			vi.stubGlobal('location', { href: 'https://acme.example/personal/approvals' });
			const shown: DeviceNotice[] = [],
				stored: PushBody[] = [];
			let open: ((path: string) => void) | undefined;
			const off = vi.fn(),
				start = vi.fn(async () => undefined),
				stop = vi.fn(async () => undefined),
				navigate = vi.fn();
			const keys = {
				topic: 'ai.norbital.app',
				environment: 'production' as const,
				team_id: 'TEAM123456'
			};
			const endpoint = 'ab'.repeat(32);
			const device: DeviceApi = {
				platform: 'ios',
				notifications: {
					status: async () => 'granted',
					request: async () => 'granted',
					open_settings: async () => undefined,
					show: async (notice) => {
						shown.push(notice);
					},
					on_open: (listener) => {
						open = listener;
						return off;
					}
				},
				push: { register: async () => ({ kind: 'apns', endpoint, keys }) },
				notices: { start, stop }
			};
			const answers = yield* Queue.unbounded<unknown>();
			const scope = yield* Scope.make();
			const environment = yield* deviceSession(device, {
				inbox: Stream.fromQueue(answers),
				vapid: null,
				navigate,
				store: (body) =>
					Effect.sync(() => {
						stored.push(body);
					})
			}).pipe(Scope.provide(scope));
			yield* Queue.offer(answers, { rows: [row('a')] });
			yield* Queue.offer(answers, {
				rows: [row('b', false, { model: 'jobs', id: '1' }), row('a')]
			});
			yield* Effect.promise(() => vi.waitFor(() => expect(shown).toHaveLength(1)));
			expect(shown).toEqual([
				{ id: 'b', title: 'T b', body: null, path: '/personal/approvals?record=jobs/1' }
			]);
			expect(stored).toEqual([{ kind: 'apns', endpoint, keys }]);
			expect(start).toHaveBeenCalledWith({ url: 'https://acme.example/__fuselage/notices' });
			// a visible page shows its own toast instead
			vi.stubGlobal('document', { visibilityState: 'visible' });
			yield* Queue.offer(answers, { rows: [row('c'), row('b'), row('a')] });
			open?.('/personal/approvals?record=jobs/1');
			expect(navigate).toHaveBeenCalledWith('/personal/approvals?record=jobs/1');
			const late = open;
			yield* environment.sign_out;
			yield* environment.sign_out;
			expect(off).toHaveBeenCalledOnce();
			const second = vi.fn();
			const next = yield* deviceSession(device, {
				inbox: Stream.empty,
				vapid: null,
				navigate: second,
				store: () => Effect.void
			});
			late?.('/previous');
			open?.('/new');
			expect(navigate).toHaveBeenCalledOnce();
			expect(second.mock.calls).toEqual([['/new']]);
			expect(stop).toHaveBeenCalledOnce();
			expect(stored[1]).toEqual({ endpoint, remove: true });
			yield* Scope.close(scope, Exit.void);
			expect(off).toHaveBeenCalledOnce();
			yield* next.sign_out;
			expect(off).toHaveBeenCalledTimes(2);
		})
	);

	it.live('subscribes a browser unasked: permission on the first click, none when blocked', () =>
		Effect.gen(function* () {
			let click: (() => void) | undefined;
			const notice = { permission: 'default', requestPermission: vi.fn(async () => 'granted') };
			const raised = vi.fn();
			vi.stubGlobal(
				'Notification',
				class {
					static get permission() {
						return notice.permission;
					}
					static requestPermission = notice.requestPermission;
					constructor() {
						raised();
					}
				}
			);
			vi.stubGlobal('PushManager', class {});
			vi.stubGlobal('atob', (value: string) => Buffer.from(value, 'base64').toString('latin1'));
			vi.stubGlobal('location', { href: 'https://acme.example/personal/approvals' });
			vi.stubGlobal('document', {
				visibilityState: 'hidden',
				querySelector: () => null,
				addEventListener: (_: string, listener: () => void) => {
					click = listener;
				},
				removeEventListener: () => undefined
			});
			const endpoint = 'https://push.example/1',
				keys = { p256dh: 'p', auth: 'a' };
			const subscribe = vi.fn(async () => ({ toJSON: () => ({ endpoint, keys }) }));
			vi.stubGlobal('navigator', {
				serviceWorker: {
					register: async () => ({
						active: Object.assign(new EventTarget(), { state: 'activated' }),
						pushManager: { subscribe }
					})
				}
			});
			const stored: PushBody[] = [];
			const answers = yield* Queue.unbounded<unknown>();
			const session = (scope: Scope.Closeable) =>
				deviceSession(
					{},
					{
						inbox: Stream.fromQueue(answers),
						vapid: 'AQAB',
						navigate: () => undefined,
						store: (body) => Effect.sync(() => void stored.push(body))
					}
				).pipe(Effect.provideService(Scope.Scope, scope));

			const scope = yield* Scope.make();
			const environment = yield* session(scope);
			yield* Effect.yieldNow;
			expect(notice.requestPermission).not.toHaveBeenCalled();
			expect(subscribe).not.toHaveBeenCalled();
			notice.permission = 'granted';
			click?.();
			expect(notice.requestPermission).toHaveBeenCalledOnce();
			yield* Effect.promise(() => vi.waitFor(() => expect(stored).toHaveLength(1)));
			expect(stored).toEqual([{ endpoint, keys }]);
			// the service worker raises it; the page would raise a second
			yield* Queue.offer(answers, { rows: [row('a')] });
			yield* Queue.offer(answers, { rows: [row('b'), row('a')] });
			yield* Effect.sleep(10);
			expect(raised).not.toHaveBeenCalled();
			yield* environment.sign_out;
			expect(stored[1]).toEqual({ endpoint, remove: true });
			yield* Scope.close(scope, Exit.void);

			notice.permission = 'denied';
			click = undefined;
			const blocked = yield* Scope.make();
			yield* session(blocked);
			yield* Effect.yieldNow;
			expect(click).toBeUndefined();
			expect(subscribe).toHaveBeenCalledOnce();
			yield* Scope.close(blocked, Exit.void);
		})
	);

	it.live(
		'waits for this workspace worker activation before subscribing and releases its listener',
		() =>
			Effect.gen(function* () {
				vi.stubGlobal('Notification', { permission: 'granted' });
				vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => '/workspace' }) });
				vi.stubGlobal('atob', (value: string) => Buffer.from(value, 'base64').toString('latin1'));
				const worker = Object.assign(new EventTarget(), { state: 'installing' });
				const added = vi.spyOn(worker, 'addEventListener'),
					removed = vi.spyOn(worker, 'removeEventListener');
				const endpoint = 'https://push.example/durable',
					keys = { p256dh: 'public', auth: 'auth' };
				const subscribe = vi.fn(async () => ({ toJSON: () => ({ endpoint, keys }) }));
				const register = vi.fn(async () => ({
					active: null,
					waiting: null,
					installing: worker,
					pushManager: { subscribe }
				}));
				vi.stubGlobal('navigator', { serviceWorker: { register } });
				const pending = yield* webPush('AQAB').pipe(Effect.forkChild);
				yield* Effect.promise(() => vi.waitFor(() => expect(added).toHaveBeenCalledOnce()));
				expect(register).toHaveBeenCalledWith('/workspace/__fuselage/sw.js', {
					scope: '/workspace/'
				});
				expect(subscribe).not.toHaveBeenCalled();
				worker.state = 'activated';
				worker.dispatchEvent(new Event('statechange'));
				expect(yield* Fiber.join(pending)).toEqual({ endpoint, keys });
				expect(subscribe).toHaveBeenCalledOnce();
				expect(removed).toHaveBeenCalledOnce();
			})
	);

	it.live(
		'cancels activation observation on close and fails a redundant worker without subscribing',
		() =>
			Effect.gen(function* () {
				vi.stubGlobal('Notification', { permission: 'granted' });
				vi.stubGlobal('document', { querySelector: () => null });
				const worker = Object.assign(new EventTarget(), { state: 'installing' });
				const added = vi.spyOn(worker, 'addEventListener'),
					removed = vi.spyOn(worker, 'removeEventListener');
				const subscribe = vi.fn();
				vi.stubGlobal('navigator', {
					serviceWorker: {
						register: async () => ({
							installing: worker,
							active: null,
							waiting: null,
							pushManager: { subscribe }
						})
					}
				});
				const pending = yield* webPush('AQAB').pipe(Effect.forkChild);
				yield* Effect.promise(() => vi.waitFor(() => expect(added).toHaveBeenCalledOnce()));
				yield* Fiber.interrupt(pending);
				expect(removed).toHaveBeenCalledOnce();
				worker.state = 'redundant';
				expect(yield* Effect.flip(webPush('AQAB'))).toMatchObject({
					operation: 'serviceWorker.activate'
				});
				expect(subscribe).not.toHaveBeenCalled();
			})
	);

	it.effect('opens a link out of the workspace through the shell, else in the browser', () =>
		Effect.gen(function* () {
			const page = { href: 'https://acme.example/' };
			vi.stubGlobal('location', page);
			const openExternalUrl = vi.fn(async () => undefined);
			yield* open_external(
				{ navigation: { open_external: openExternalUrl } },
				'https://maps.example/x'
			);
			expect(openExternalUrl).toHaveBeenCalledWith('https://maps.example/x');
			expect(page.href).toBe('https://acme.example/');
			yield* open_external({}, 'https://maps.example/y');
			expect(page.href).toBe('https://maps.example/y');
		})
	);
});
