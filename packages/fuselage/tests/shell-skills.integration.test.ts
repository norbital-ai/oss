// The workspace's installed skills over the shell's routes: an administrator's, through the host's port alone, each
// change audited without a zip's bytes; none in a preview, and none where the host keeps no skills.
import { describe, expect, it, layer } from '@effect/vitest';
import { Context, Effect, FiberSet, Layer, Result } from 'effect';
import {
	type InstalledSkill,
	SKIP_REASONS,
	type SkillReview,
	type SkillsPort
} from '@norbital-ai/host-api';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { Audit } from '../src/engine/audit.ts';
import { founder_bootstrap } from '../src/engine/identity/session.ts';
import { HostIdentity } from '../src/engine/services.ts';
import type { ShellHostConfig } from '../src/shell/host.ts';
import { SHELL_ZH } from '../src/shell/i18n-zh.ts';
import { shell_api } from '../src/shell/runtime.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';

const ORIGIN = 'https://acme.example';
const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en', apps: [] },
		models: {},
		relationships: {},
		exposures: {},
		integrations: {},
		policies: {},
		apps: {},
		automations: {},
		custom_fields: {},
		agent: { skills: {} }
	})
);
const origin = {
	kind: 'git',
	repository: 'https://github.com/someone/skills',
	commit: 'c1'
} as const;
const pdf: InstalledSkill = {
	name: 'pdf',
	description: 'Fills forms.',
	files: [{ path: 'SKILL.md', bytes: 12, runs: false }],
	digest: 'd1',
	origin,
	plugin: null,
	active: true,
	installed_at: '2030-01-01T00:00:00.000Z',
	installed_by: 'u1'
};
const found: SkillReview = {
	kind: 'skills',
	origin,
	digest: 'd1',
	plugin: null,
	skills: [{ name: 'pdf', description: 'Fills forms.', files: pdf.files, replaces: null }],
	servers: [],
	skipped: [],
	removes: []
};
const heard: unknown[] = [];
const hears =
	(name: string) =>
	async (_auth: unknown, ...input: readonly unknown[]) => {
		heard.push([name, ...input.filter((given) => !(given instanceof AbortSignal))]);
	};
const skills: SkillsPort = {
	list: async () => [pdf],
	review: async (_auth, source) => {
		heard.push(['review', source]);
		return found;
	},
	check: () =>
		Promise.reject({
			_tag: 'HostFailure',
			code: 'not_found',
			phase: 'admission',
			message: 'No skill named pdf is installed.'
		}),
	install: hears('install'),
	set_active: hears('set_active'),
	remove: hears('remove')
};
const workspace = (host: Partial<ShellHostConfig>) =>
	Layer.effectContext(
		Effect.gen(function* () {
			const context = yield* Layer.build(
				TestWorkspace.layer({
					manifest,
					host: {
						public_url: ORIGIN,
						workspace: () => ({ name: 'Acme', handle: 'acme' }),
						...host
					}
				})
			);
			yield* founder_bootstrap(Context.get(context, HostIdentity), 'boss@acme.example');
			return context;
		})
	);
/** The shell's client, signed in as `address`. */
const signedIn = Effect.fnUntraced(function* (address: string) {
	const t = yield* TestWorkspace,
		run = yield* FiberSet.makeRuntimePromise<never>(),
		cookies = new Map<string, string>();
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(
			input instanceof Request ? input : new URL(String(input), ORIGIN),
			init
		);
		request.headers.set('cookie', [...cookies].map((pair) => pair.join('=')).join('; '));
		const response = await run(t.handle(request, { address: '203.0.113.9' }));
		for (const cookie of response.headers.getSetCookie()) {
			const [name = '', value = ''] = (cookie.split(';')[0] ?? '').split('=');
			cookies.set(name, value);
		}
		return response;
	};
	const api = shell_api(fetch, { base: ORIGIN });
	yield* api.send_code(address);
	yield* api.verify(address, '123456');
	return api;
});

layer(workspace({ skills }))('the workspace’s skills', (it) => {
	it.effect('an administrator reads, reviews and changes them, each change audited', () =>
		Effect.gen(function* () {
			const api = yield* signedIn('boss@acme.example');
			expect((yield* api.boot()).workspace.skills).toBe(true);
			const { external, system } = yield* api.skills();
			expect(external).toEqual([pdf]);
			expect(system.find(({ name }) => name === 'records')?.description).toMatch(/\w/);
			const zip = { kind: 'zip', name: 'pdf.zip', base64: 'UEsDBA==' } as const;
			expect(yield* api.review_skills(zip)).toEqual(found);
			yield* api.install_skills({ source: zip, digest: 'd1' });
			yield* api.set_skill_active('pdf', false);
			yield* api.remove_skill('pdf');
			expect(heard).toEqual([
				['review', zip],
				['install', { source: zip, digest: 'd1' }, 'workspace'],
				['set_active', 'pdf', false, 'workspace'],
				['remove', 'pdf', 'workspace']
			]);
			const audit = yield* Audit;
			const requests = yield* Effect.forEach(['install', 'set_active', 'remove'], (op) =>
				Effect.gen(function* () {
					const { rows } = yield* audit.query({ action: `skills.${op}`, status: 'committed' });
					expect(rows).toHaveLength(1);
					return JSON.stringify((yield* audit.detail(rows[0]?.id ?? ''))?.payload);
				})
			);
			expect(requests[0]).toContain('pdf.zip');
			expect(requests.join()).not.toContain(zip.base64);
			// what the host refuses is said in its words
			expect(yield* Effect.flip(api.check_skill('pdf'))).toMatchObject({
				code: 'not_found',
				status: 404,
				message: 'No skill named pdf is installed.'
			});
		})
	);
	it.effect('nobody else reads or changes them', () =>
		Effect.gen(function* () {
			const boss = yield* signedIn('boss@acme.example');
			yield* boss.settings_op('invite', { email: 'staff@acme.example' });
			const api = yield* signedIn('staff@acme.example');
			const before = heard.length;
			for (const call of [
				api.skills(),
				api.review_skills(origin),
				api.install_skills({ source: origin, commit: 'c1', digest: 'd1' }),
				api.remove_skill('pdf')
			])
				expect(yield* Effect.flip(call)).toMatchObject({ code: 'forbidden', status: 403 });
			expect(heard).toHaveLength(before);
		})
	);
});
layer(workspace({ skills, live: 'https://live.acme.example' }))('a preview', (it) => {
	it.effect('changes no skills', () =>
		Effect.gen(function* () {
			const api = yield* signedIn('boss@acme.example');
			expect(yield* Effect.flip(api.skills())).toMatchObject({ code: 'forbidden', status: 403 });
			expect(yield* Effect.flip(api.remove_skill('pdf'))).toMatchObject({ status: 403 });
		})
	);
});
layer(workspace({}))('a host that keeps no skills', (it) => {
	it.effect(
		'serves system skills on read, omits boot skills flag, and refuses external mutations',
		() =>
			Effect.gen(function* () {
				const api = yield* signedIn('boss@acme.example');
				expect((yield* api.boot()).workspace.skills).toBeUndefined();
				const listed = yield* api.skills();
				expect(listed.external).toEqual([]);
				expect(listed.system.some(({ name }) => name === 'records')).toBe(true);
				expect(yield* Effect.flip(api.remove_skill('pdf'))).toMatchObject({
					code: 'unavailable',
					status: 503
				});
			})
	);
});
describe('why a part is left out', () => {
	it('is said in Chinese too', () => {
		expect(Object.values(SKIP_REASONS).filter((why) => !Object.hasOwn(SHELL_ZH, why))).toEqual([]);
	});
});
