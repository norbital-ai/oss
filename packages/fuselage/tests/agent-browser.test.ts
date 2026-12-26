// Whose browser a call drives, and how long a run's tab lives.
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { BROWSER_RUN_PROFILE, type BrowserPort } from '@norbital-ai/host-api';
import { automationBrowserProfile, browserProfile } from '../src/engine/agent/browser.ts';
import type { EngineActor } from '../src/engine/contracts.ts';
import { Browser } from '../src/engine/ports.ts';

const page = (url = 'about:blank') => ({ url, title: null, text: '' });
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

describe('browser profiles', () => {
	it('keeps one browser identity per person and one tab per conversation, and none for whoever is not a member', () => {
		expect(browserProfile(member, 'c1')).toBe('person:m1\u0000c1');
		expect(browserProfile(run, 'r1')).toBe(`${BROWSER_RUN_PROFILE}r1`);
		expect(automationBrowserProfile('drift', 'r1')).toBe(`${BROWSER_RUN_PROFILE}drift\u0000r1`);
		expect(browserProfile({ kind: 'visitor', app: 'a', visitor: 'v' }, 'c1')).toBeUndefined();
		expect(
			browserProfile({ kind: 'envoy', envoy: 'reports', instance: 'desk', sender: 'reader', member: null }, 'c1')
		).toBeUndefined();
	});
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
});
