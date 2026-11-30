// @vitest-environment happy-dom
import { afterAll, beforeAll, expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import { Effect, Schema } from 'effect';
import type { ShellBoot } from '../src/shell/nav.ts';
import type { InstanceStatus } from '@norbital-ai/host-api';
import { shell_fuselage } from '../src/shell/runtime.ts';
import type { IntegrationSetupLoader } from '../src/shell/integration/setup.ts';

// The host serves the workspace under a path; the shell reads it per request.
const meta = document.createElement('meta');
beforeAll(() => {
	meta.name = 'fuselage-base';
	meta.content = '/workspaces/hq';
	document.head.append(meta);
});
afterAll(() => meta.remove());

it.live(
	'uses the tenant path and configured authenticated transport for instance setup and pairing',
	() =>
		Effect.gen(function* () {
			const status: InstanceStatus = {
				instance: 'calendar/account',
				integration: 'calendar',
				driver: 'calendar',
				state: 'unpaired',
				stored: false,
				pairing: null
			};
			const requests: {
				path: string;
				method: string;
				body: unknown;
				credentials: RequestCredentials;
			}[] = [];
			const transport = vi.fn<typeof fetch>(async (input, init) => {
				const url =
					typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
				const request = new Request(new URL(url, 'https://workspace.test'), init);
				requests.push({
					path: new URL(request.url).pathname,
					method: request.method,
					body:
						request.body === null
							? null
							: Schema.decodeUnknownSync(Schema.Json)(await request.json()),
					credentials: request.credentials
				});
				return Response.json({ value: status });
			});
			const globalTransport = vi.fn<typeof fetch>(async () => {
				throw new Error('unscoped transport');
			});
			vi.stubGlobal('fetch', globalTransport);
			vi.stubGlobal('location', new URL('https://workspace.test/workspaces/hq/'));
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					vi.unstubAllGlobals();
				})
			);
			const boot: ShellBoot = {
				workspace: { name: 'HQ', locale: 'en', tz: 'UTC' },
				actor: null,
				policies: [],
				name: null,
				admin: false,
				preview: null,
				nav: [],
				surfaces: { inbox: false, runs: false, settings: false, agent: false, studio: false },
				inbox: 0,
				kiosks: [],
				startable: [],
				envoys: {},
				search: [],
				push: null,
				visitor: null,
				catalog: {},
				automations: {},
				read_catalog: {},
				operation_outputs: { automations: {} },
				contract: 'fixture'
			};
			const load: IntegrationSetupLoader = async () =>
				import('../src/page/IntegrationSetup.svelte');
			const fuselage = yield* shell_fuselage(boot, {
				fetch: transport,
				integration_setups: { calendar: { load } }
			});
			{
				expect(fuselage.integration_setup('calendar')).toBe(load);
				expect(fuselage.integration_setup('unknown')).toBeUndefined();
				const account = fuselage.integration('calendar/account');
				expect(yield* account.status()).toEqual(status);
				yield* account.pair({ provider: 'google' });
				yield* account.import_start({ kind: 'since', date: '2026-10-21', zone: 'Asia/Singapore' });
				expect(requests[0]).toEqual({
					path: '/workspaces/hq/__fuselage/integrations/calendar%2Faccount',
					method: 'GET',
					body: null,
					credentials: 'same-origin'
				});
				expect(requests[1]).toEqual({
					path: '/workspaces/hq/__fuselage/integrations/calendar%2Faccount/pair',
					method: 'POST',
					body: { provider: 'google' },
					credentials: 'same-origin'
				});
				expect(globalTransport).not.toHaveBeenCalled();
				expect(requests[2]).toEqual({
					path: '/workspaces/hq/__fuselage/integrations/calendar%2Faccount/import-start',
					method: 'POST',
					body: { kind: 'since', date: '2026-10-21', zone: 'Asia/Singapore' },
					credentials: 'same-origin'
				});
			}
		})
);
