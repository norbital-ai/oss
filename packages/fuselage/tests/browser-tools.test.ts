// The built-in browser tools drive the host's browsing facility; without one, every call says what is missing.
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import {
	BROWSER_RUN_PROFILE,
	type BrowserPort,
	type Downloaded,
	type HostTool,
	type HostToolContext,
	off
} from '@norbital-ai/host-api';
import type { EngineActor } from '../src/engine/contracts.ts';
import { Browser } from '../src/engine/ports.ts';
import { browser_profile, browserTools } from '../src/engine/agent/browser.ts';

const page = (url = 'about:blank') => ({ url, title: null, text: '' });
const browser_fixture: Browser['Service'] = {
	navigate: () => Effect.succeed(page()),
	close: () => Effect.void,
	scoped: () => Effect.die('unused scoped'),
	snapshot: () => Effect.succeed(page()),
	act: () => Effect.succeed(page()),
	evaluate: () => Effect.succeed(null),
	screenshot: () => Effect.succeed(new Uint8Array()),
	download: () => Effect.die('unused download')
};
const call = (
	tool: HostTool | undefined,
	input: Parameters<HostTool['call']>[0],
	actor: EngineActor,
	attached: Uint8Array[] = []
) =>
	Effect.promise((signal) =>
		tool === undefined
			? Promise.reject(new Error('no such tool'))
			: tool.call(
					input,
					{
						actor,
						conversation: 'r1',
						turn: 'r1',
						call_id: 'c1',
						attach: (file) => attached.push(file.bytes)
					},
					signal
				)
	);
const run: EngineActor = { kind: 'system', run: 'r1', by: { automation: 'drift' } };
const member: EngineActor = {
	kind: 'member',
	id: 'm1',
	email: null,
	phone: null,
	external: false,
	teams: [],
	team_path: [],
	admin: false,
	party: null
};

describe('built-in browser tools', () => {
	it('keeps one browser identity per person and one tab per conversation', () => {
		expect(browser_profile(member, 'c1')).toBe('person:m1\u0000c1');
		expect(browser_profile(run, 'r1')).toBe(`${BROWSER_RUN_PROFILE}r1`);
		expect(browser_profile({ kind: 'visitor', app: 'a', visitor: 'v' }, 'c1')).toBeUndefined();
	});
	it('isolates a channel browser by envoy, durable account and sender', () => {
		const envoy: EngineActor = { kind: 'envoy', envoy: 'reports', instance: 'desk', sender: 'reader', member: null };
		const profile = browser_profile(envoy, 'c1');
		expect(profile).toBeDefined();
		expect(profile).toBe(browser_profile(envoy, 'c1'));
		expect(profile).not.toBe(browser_profile({ ...envoy, instance: 'another-desk' }, 'c1'));
		expect(profile).not.toBe(browser_profile({ ...envoy, sender: 'another-reader' }, 'c1'));
		expect(profile).not.toBe(browser_profile(envoy, 'c2'));
		expect(profile).not.toBe(browser_profile(member, 'c1'));
	});
	it.effect('offers one browser tool for a whole visit', () =>
		Effect.gen(function* () {
			expect(browserTools(yield* Browser).map((tool) => tool.name)).toEqual(['browser']);
		}).pipe(Effect.provide(Browser.fromAbi(off)))
	);
	it.effect('opens a workspace page in the same browser and attaches its screenshot', () =>
		Effect.gen(function* () {
			const seen: unknown[] = [],
				attached: Uint8Array[] = [],
				browser = Layer.succeed(Browser, {
				...browser_fixture,
					navigate: () => Effect.succeed(page()),
					scoped: () => Effect.die('unused scoped'),
					openWorkspace: (profile, target, caller) =>
						Effect.sync(() => {
							seen.push({ profile, target, caller });
							return { ...page('https://live.test/app/x'), page: 'ok' };
						}),
					snapshot: () => Effect.succeed(page()),
					act: () => Effect.succeed(page()),
					evaluate: () => Effect.succeed(null),
					screenshot: () => Effect.succeed(new Uint8Array([1])),
					download: () => Effect.die('unused download')
				}),
				[visit] = browserTools(yield* Browser.pipe(Effect.provide(browser)));
			const answer = yield* call(
				visit,
				{ workspace: { environment: 'live', path: '/app/x' } },
				member,
				attached
			);
			expect(answer).toEqual({ ...page('https://live.test/app/x'), page: 'ok' });
			// the page's path as its `url` beside `workspace`; an address of the web is refused there
			yield* call(visit, { workspace: { environment: 'live' }, url: '/app/x' }, member, []);
			expect(yield* call(visit, { workspace: { environment: 'live' }, url: 'https://a.test/' }, member, [])).toEqual({ error: 'specify at most one of workspace, url, or go' });
			expect(seen).toEqual(
				Array.from({ length: 2 }, () => ({
					profile: 'person:m1\u0000r1',
					target: { environment: 'live', path: '/app/x' },
					caller: { actor: member, conversation: 'r1' }
				}))
			);
			expect(attached).toHaveLength(1);
		})
	);
	it.effect('closes the tab when its scope ends, and only then', () =>
		Effect.gen(function* () {
			let closed = 0;
			const port: BrowserPort = {
				open: async () => {},
				navigate: async () => page('https://a.test/'),
				snapshot: async () => page(),
				act: async () => page(),
				evaluate: async () => null,
				screenshot: async () => new Uint8Array(),
				download: async () => {
					throw new Error('unused download');
				},
				close: async () => {
					closed += 1;
				}
			};
			yield* Effect.scoped(
				Effect.gen(function* () {
					const browser = yield* Browser;
					const session = yield* browser.scoped('person:1\\u0000c1');
					yield* session.navigate({ url: 'https://a.test/' });
					expect(closed).toBe(0);
				})
			).pipe(Effect.provide(Browser.fromAbi(port)));
			expect(closed).toBe(1);
		})
	);
	it.effect('a run that never browses opens no tab: its first call does', () =>
		Effect.gen(function* () {
			const calls: string[] = [];
			const port: BrowserPort = {
				open: async () => void calls.push('open'),
				navigate: async () => {
					calls.push('navigate');
					return page('https://a.test/');
				},
				snapshot: async () => page(),
				act: async () => page(),
				evaluate: async () => null,
				screenshot: async () => new Uint8Array(),
				download: async () => {
					throw new Error('unused download');
				},
				close: async () => {}
			};
			yield* Effect.gen(function* () {
				const browser = yield* Browser;
				const session = yield* browser.scoped('run');
				expect(calls).toEqual([]);
				yield* session.navigate({ url: 'https://a.test/' });
				expect(calls).toEqual(['navigate']);
			}).pipe(Effect.provide(Browser.fromAbi(port)), Effect.scoped);
		})
	);
	it.effect('closes its tab through browser { close }', () =>
		Effect.gen(function* () {
			let closed = 0;
			const browser = Layer.succeed(Browser, {
				...browser_fixture,
				navigate: () => Effect.succeed(page()),
				scoped: () => Effect.die('unused scoped'),
				snapshot: () => Effect.succeed(page()),
				act: () => Effect.succeed(page()),
				evaluate: () => Effect.succeed(null),
				screenshot: () => Effect.succeed(new Uint8Array()),
				close: () =>
					Effect.sync(() => {
						closed += 1;
					}),
				download: () => Effect.die('unused download')
			});
			const [visit] = browserTools(yield* Browser.pipe(Effect.provide(browser)));
			expect(yield* call(visit, { close: true }, member)).toEqual({ closed: true });
			expect(closed).toBe(1);
		})
	);
	it.effect('answer that the host supplies no browser facility', () =>
		Effect.gen(function* () {
			const [navigate] = browserTools(yield* Browser);
			expect(yield* call(navigate, { url: 'https://law.example' }, run)).toEqual({
				error: 'the host turned this facility off'
			});
		}).pipe(Effect.provide(Browser.fromAbi(off)))
	);
	it.effect('browse an automation run in its own profile, and refuse a visitor', () =>
		Effect.gen(function* () {
			const opened: string[] = [];
			const browser = Layer.succeed(Browser, {
				...browser_fixture,
				navigate: (profile) =>
					Effect.sync(() => (opened.push(profile), page('https://law.example'))),
				scoped: () => Effect.die('unused scoped'),
				snapshot: () => Effect.succeed(page()),
				act: () => Effect.succeed(page()),
				evaluate: () => Effect.succeed(null),
				screenshot: () => Effect.succeed(new Uint8Array()),
				download: () => Effect.die('unused download')
			});
			const [navigate] = browserTools(yield* Browser.pipe(Effect.provide(browser)));
			yield* call(navigate, { url: 'https://law.example' }, run);
			expect(opened).toEqual([`${BROWSER_RUN_PROFILE}r1`]);
			expect(
				yield* call(
					navigate,
					{ url: 'https://law.example' },
					{ kind: 'visitor', app: 'a', visitor: 'v' }
				)
			).toEqual({ error: 'only a member, envoy or automation run can browse' });
		})
	);
	it.effect("puts the call's files into the page's file input, and asks for them where none are named", () =>
		Effect.gen(function* () {
			const acted: unknown[] = [];
			const browser = Layer.succeed(Browser, {
				...browser_fixture,
				act: (_profile, steps) => Effect.sync(() => (acted.push(...steps), page()))
			});
			const [visit] = browserTools(yield* Browser.pipe(Effect.provide(browser)));
			const steps = [{ upload: 'e3' }, { click: 'e4' }],
				upload = (files?: HostToolContext['files']) =>
					Effect.promise(async (signal) =>
						visit?.call(
							{ files: [{ id: 'f1' }], steps },
							{ actor: member, conversation: 'c1', turn: 't1', call_id: 'c1', attach: () => {}, ...(files && { files }) },
							signal
						)
					);
			expect(visit?.files).toBe(true);
			yield* upload([
				['terms.pdf', new TextEncoder().encode('%PDF-1.7')],
				['rows.csv', new TextEncoder().encode('a,b')]
			]);
			expect(acted).toEqual([
				{
					upload: {
						ref: 'e3',
						files: [
							{ name: 'terms.pdf', mime: 'application/pdf', data: btoa('%PDF-1.7') },
							{ name: 'rows.csv', mime: 'text/csv', data: btoa('a,b') }
						]
					}
				},
				{ click: 'e4' }
			]);
			expect(yield* upload()).toEqual({ error: "name the files to upload in the call's files: [{ id }]" });
			expect(yield* upload([['big.pdf', new Uint8Array(11 * 1024 * 1024)]])).toEqual({
				error: 'the browser takes 10 MiB of files in one call'
			});
			expect(acted).toHaveLength(2);
		})
	);
	it.effect("keep a download as the person's file, and answer that a run keeps none", () =>
		Effect.gen(function* () {
			const none = () => Effect.succeed(null);
			const browser = Layer.succeed(Browser, {
				...browser_fixture,
				navigate: () => Effect.succeed(page()),
				scoped: () => Effect.die('unused scoped'),
				snapshot: () => Effect.succeed(page()),
				act: () => Effect.succeed(page()),
				evaluate: none,
				screenshot: () => Effect.succeed(new Uint8Array()),
				download: (_profile, url) =>
					Effect.succeed({
						key: 'k',
						sha256: 's',
						name: url.split('/').at(-1) ?? '',
						mime: 'image/png',
						bytes: 3
					})
			});
			const [visit] = browserTools(yield* Browser.pipe(Effect.provide(browser)));
			const kept: Downloaded[] = [];
			const answer = yield* Effect.promise((signal) =>
				visit === undefined
					? Promise.reject(new Error('no such tool'))
					: visit.call(
							{ download: 'https://law.example/seal.png' },
							{
								actor: run,
								conversation: 'c1',
								turn: 't1',
								call_id: 'c1',
								attach: () => {},
								keep: (file) => kept.push(file)
							},
							signal
						)
			);
			expect(answer).toEqual({ saved: 'seal.png', mime: 'image/png', bytes: 3 });
			expect(kept.map((file) => file.name)).toEqual(['seal.png']);
			expect(yield* call(visit, { download: 'https://law.example/seal.png' }, run)).toEqual({
				error: 'files are kept only in a conversation with a person'
			});
		})
	);
});
