// @vitest-environment happy-dom
// Settings → Connections → Skills: a source is reviewed before anything is installed, a plugin's servers become
// connections that remember it, and removing it offers to delete them.
import '../../fuselage-cli/src/test/dom.ts';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import type { InstalledSkill, SkillReview } from '@norbital-ai/host-api';
import type { Json } from '../src/decl/values.ts';
import type { ShellApi } from '../src/shell/api-types.ts';
import type { Settings } from '../src/shell/settings/data.ts';
import Skills from '../src/shell/settings/Skills.svelte';
import { required } from './support/required.ts';

const views: (() => Promise<void>)[] = [];
let dispose: (() => Promise<void>) | undefined;
beforeEach(() => {
	dispose = mount_edge(ManagedRuntime.make(Layer.empty));
});
afterEach(async () => {
	for (const close of views.splice(0)) await close();
	await dispose?.();
});
const settle = async () => {
	for (let turn = 0; turn < 8; turn++) {
		await tick();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		flushSync();
	}
};
const REPOSITORY = 'https://github.com/someone/desk';
const origin = { kind: 'git', repository: REPOSITORY, commit: '1234567890' } as const;
const triage: InstalledSkill = {
	name: 'triage',
	description: 'Sorts the queue.',
	files: [
		{ path: 'SKILL.md', bytes: 40, runs: false },
		{ path: 'sort.js', bytes: 2048, runs: true }
	],
	digest: 'd0',
	origin,
	plugin: 'desk',
	active: true,
	installed_at: '2030-01-01T00:00:00.000Z',
	installed_by: 'u1'
};
const review = (change: Partial<Extract<SkillReview, { kind: 'skills' }>> = {}): SkillReview => ({
	kind: 'skills',
	origin: { ...origin, commit: 'abcdef1234' },
	digest: 'd1',
	plugin: 'desk',
	skills: [
		{
			name: 'triage',
			description: 'Sorts the queue.',
			files: [...triage.files, { path: 'sort.py', bytes: 10, runs: false }],
			replaces: null
		}
	],
	servers: [
		{ name: 'tracker', url: 'https://tracker.example/mcp' },
		{ name: 'mail', url: 'https://mail.example/mcp' }
	],
	skipped: [{ name: 'hooks', why: 'It runs by itself.' }],
	removes: [],
	...change
});
type Instance = Settings['instances'][number];
const connection = (name: string, url: string, plugin?: string): Instance => ({
	id: `i-${name}`,
	name,
	integration: 'mcp',
	owner: null,
	active: true,
	state: 'connected',
	listen: null,
	classifier: null,
	status: null,
	configuration: { url, ...(plugin === undefined ? {} : { plugin }) },
	revision: 3,
	delivery: {
		sent: 0,
		pending: 0,
		retrying: 0,
		failed: 0,
		skipped: 0,
		nextRetry: null,
		lastError: null
	}
});

function show(given: {
	installed?: readonly InstalledSkill[];
	instances?: Instance[];
	reviews?: (source: unknown) => SkillReview;
	check?: SkillReview;
	tier?: 'system' | 'external' | 'custom';
}) {
	const calls: unknown[] = [];
	const hears = (name: string, ...input: readonly unknown[]) =>
		Effect.sync(() => void calls.push([name, ...input]));
	const api: Pick<
		ShellApi,
		| 'skills'
		| 'skill_file'
		| 'review_skills'
		| 'check_skill'
		| 'install_skills'
		| 'set_skill_active'
		| 'remove_skill'
		| 'save_personal_skill'
		| 'set_personal_skill_active'
		| 'remove_personal_skill'
	> = {
		skills: (scope = 'workspace') =>
			Effect.succeed({
				scope,
				system: [
					{
						name: 'records',
						description: 'Reads and changes records.',
						category: 'platform' as const,
						files: ['SKILL.md']
					}
				],
				external: given.installed ?? [],
				custom: []
			}),
		skill_file: (_query) =>
			Effect.succeed({
				path: 'SKILL.md',
				content: '---\ndescription: Test\n---\n',
				editable: false
			}),
		review_skills: (source) =>
			hears('review', source).pipe(Effect.as((given.reviews ?? (() => review()))(source))),
		check_skill: (name) => hears('check', name).pipe(Effect.as(given.check ?? review())),
		install_skills: (install) => hears('install', install),
		set_skill_active: (name, active) => hears('set_active', name, active),
		remove_skill: (name) => hears('remove', name),
		save_personal_skill: (name, text) => hears('save_personal_skill', name, text),
		set_personal_skill_active: (name, active) => hears('set_personal_skill_active', name, active),
		remove_personal_skill: (name) => hears('remove_personal_skill', name)
	};
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Skills, {
		target,
		props: {
			ctx: { ui: { kinds: { locale: 'en' } } },
			api,
			...(given.tier === undefined ? {} : { at: { tier: given.tier } }),
			fuselage: {
				native_act: (acts: Json) =>
					hears('act', acts).pipe(
						Effect.as({
							kind: 'committed' as const,
							records: [{ model: 'sys_integration', id: 'i-new', revision: 1 }]
						})
					)
			},
			t: (key: string) => key,
			settings: {
				instances: given.instances ?? [],
				members: [{ id: 'u1', name: 'An administrator' }]
			},
			locale: 'en',
			reload: () => hears('reload')
		}
	});
	views.push(async () => {
		await unmount(view);
		target.remove();
	});
	return { el: target, calls };
}
const button = (label: string, root: ParentNode = document) =>
	required(
		[...root.querySelectorAll<HTMLButtonElement>('button')].find(
			(one) => one.textContent?.trim() === label
		)
	);
const type = (input: HTMLInputElement, value: string) => {
	input.value = value;
	input.dispatchEvent(new Event('input', { bubbles: true }));
};
const sheet = () => required(document.querySelector<HTMLElement>('[data-skill-install]'));
const confirmation = () =>
	required(document.querySelector<HTMLElement>('[data-confirm-dialog][data-state=open]'));

it('lists system skills, reviews an external address, installs exactly that, and adds only the servers not there yet', async () => {
	const sys = show({ tier: 'system' });
	await settle();
	expect(sys.el.textContent).toContain('records');
	const { el, calls } = show({
		tier: 'external',
		instances: [connection('mail', 'https://mail.example/mcp')]
	});
	await settle();
	expect(el.textContent).toContain('No external skills installed');
	button('Add skill or plugin', el).click();
	await settle();
	expect(button('Review').disabled).toBe(true);
	type(required(sheet().querySelector<HTMLInputElement>('input[type="url"]')), ` ${REPOSITORY} `);
	await settle();
	button('Review').click();
	await settle();
	const source = { kind: 'git', repository: REPOSITORY };
	expect(calls).toEqual([['review', source]]);
	const shown = sheet();
	expect(shown.dataset['skillInstall']).toBe('review');
	expect(shown.textContent).toContain('github.com/someone/desk @ abcdef1');
	const files = [...shown.querySelectorAll<HTMLElement>('[data-skill-file]')].map((row) => [
		row.dataset['skillFile'],
		row.textContent?.includes('Norbius can run it')
	]);
	expect(files).toEqual([
		['SKILL.md', false],
		['sort.js', true],
		['sort.py', false]
	]);
	expect(shown.querySelector('[data-skill-skipped="hooks"]')?.textContent).toContain(
		'It runs by itself.'
	);
	expect(shown.querySelector('[data-skill-server="mail"]')?.textContent).toContain(
		'Already connected'
	);
	button('Install').click();
	await settle();
	expect(calls.slice(1)).toEqual([
		['install', { source, commit: 'abcdef1234', digest: 'd1' }],
		[
			'act',
			{
				'sys_integration.create': [
					{
						integration: 'mcp',
						name: 'tracker',
						owner: null,
						configuration: {
							url: 'https://tracker.example/mcp',
							plugin: 'desk'
						}
					}
				]
			}
		],
		['reload']
	]);
	expect(document.querySelector('[data-skill-install]')).toBeNull();
});

it('a list of plugins says which cannot be installed, and reviews the picked one', async () => {
	const { el, calls } = show({
		tier: 'external',
		reviews: (source) =>
			typeof source === 'object' && source !== null && 'plugin' in source
				? review({ servers: [] })
				: {
						kind: 'marketplace',
						name: 'shop',
						plugins: [
							{ name: 'desk', description: 'For the desk', why: null },
							{ name: 'packed', description: '', why: 'It is not kept in a git repository.' }
						]
					}
	});
	await settle();
	button('Add skill or plugin', el).click();
	await settle();
	type(required(sheet().querySelector<HTMLInputElement>('input[type="url"]')), REPOSITORY);
	await settle();
	button('Review').click();
	await settle();
	expect(sheet().dataset['skillInstall']).toBe('pick');
	expect(sheet().querySelector('[data-skill-skipped="packed"]')).not.toBeNull();
	expect(button('Review').disabled).toBe(true);
	required(sheet().querySelector<HTMLElement>('[aria-label="Plugin"]')).click();
	await settle();
	const options = [...document.querySelectorAll<HTMLElement>('[role="option"] button')];
	expect(options).toHaveLength(1);
	required(options[0]).click();
	await settle();
	button('Review').click();
	await settle();
	expect(calls.at(-1)).toEqual(['review', { kind: 'git', repository: REPOSITORY, plugin: 'desk' }]);
	expect(sheet().dataset['skillInstall']).toBe('review');
});

it('an update opens the review of what changed, and nothing opens when there is none', async () => {
	const replaces = { origin, added: ['sort.py'], changed: ['sort.js'], removed: ['old.md'] };
	const found = review({ servers: [] });
	if (found.kind !== 'skills') throw new Error('a review of skills');
	const { el, calls } = show({
		tier: 'external',
		installed: [triage],
		check: { ...found, skills: found.skills.map((skill) => ({ ...skill, replaces })) }
	});
	await settle();
	expect(el.textContent).toContain('triage');
	expect(el.textContent).toContain('desk');
	expect(el.textContent).toContain('github.com/someone/desk @ 1234567');
	button('Check for update', el).click();
	await settle();
	expect(calls).toEqual([['check', 'triage']]);
	const changed = Object.fromEntries(
		[...sheet().querySelectorAll<HTMLElement>('[data-skill-file]')].map((one) => [
			one.dataset['skillFile'],
			['Added', 'Changed', 'Removed'].find((word) => one.textContent?.includes(word))
		])
	);
	expect(changed).toEqual({
		'SKILL.md': undefined,
		'sort.js': 'Changed',
		'sort.py': 'Added',
		'old.md': 'Removed'
	});
	const same = show({ tier: 'external', installed: [triage], check: { ...found, origin } });
	await settle();
	button('Cancel').click();
	await settle();
	button('Check for update', same.el).click();
	await settle();
	expect(document.querySelector('[data-skill-install]')).toBeNull();
});

it('switches one off, and removing a plugin offers to delete its connections', async () => {
	const { el, calls } = show({
		tier: 'external',
		installed: [triage, { ...triage, name: 'reply' }],
		instances: [
			connection('tracker', 'https://tracker.example/mcp', 'desk'),
			connection('other', 'https://other.example/mcp')
		]
	});
	await settle();
	required(el.querySelector<HTMLElement>('[role="checkbox"]')).click();
	await settle();
	expect(calls).toEqual([['set_active', 'triage', false]]);
	// opening the row opens the representation sheet, where Remove removes the plugin and offers to delete its MCP servers
	required(el.querySelector<HTMLElement>('tbody tr')).click();
	await settle();
	button('Remove').click();
	await settle();
	expect(confirmation().textContent).toContain('triage, reply');
	required(confirmation().querySelector<HTMLElement>('[data-confirm-accept]')).click();
	await settle();
	expect(calls.at(-1)).toEqual(['remove', 'triage']);
	expect(confirmation().textContent).toContain('tracker');
	required(confirmation().querySelector<HTMLElement>('[data-confirm-accept]')).click();
	await settle();
	expect(calls.slice(-2)).toEqual([
		['act', { 'sys_integration.delete': [{ target: { id: 'i-tracker', revision: 3 } }] }],
		['reload']
	]);
});
