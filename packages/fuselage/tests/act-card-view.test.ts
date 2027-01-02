// @vitest-environment happy-dom
// The card a held write waits on: one record's create or update opens as that record's form, filled with what Norbius
// proposes; Approve sends the rows the person leaves there, and nothing while the form has a problem to fix.
import '../../fuselage-cli/src/test/dom.ts';
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import type { UiContext } from '@norbital-ai/ui';
import { mount_edge } from '@norbital-ai/ui/effect';
import { Layer, ManagedRuntime } from 'effect';
import { flushSync, mount, tick, unmount, type ComponentProps } from 'svelte';
import type { KindsHost } from '../../ui/src/kinds/context.ts';
import { scriptedFuselage } from '../../ui/tests/scripted-fuselage.ts';
import type { Json } from '../src/decl/values.ts';
import { ANSWERED } from '../src/engine/agent/replies.ts';
import type { CardApproval } from '../src/shell/api-types.ts';
import { SHELL_ZH } from '../src/shell/i18n-zh.ts';
import ConfirmCardHost from './support/confirm-card-host.svelte';
import { reactive } from './support/reactive.svelte.ts';
import { required } from './support/required.ts';

const catalog = {
	jobs: {
		record_label: 'record.title',
		label: ['title'],
		fields: { title: { kind: 'text' }, crew: { kind: 'text', optional: true } },
		create: { columns: ['title', 'crew'] },
		update: { columns: ['title', 'crew'] },
		delete: true
	},
	notes: {
		label: ['body'],
		fields: { body: { kind: 'text' } },
		create: { columns: ['body'] }
	}
} satisfies NonNullable<KindsHost['catalog']>;

const closing: (() => Promise<void>)[] = [];
let dispose: (() => Promise<void>) | undefined;
beforeEach(() => {
	dispose = mount_edge(ManagedRuntime.make(Layer.empty));
});
afterEach(async () => {
	for (const close of closing.splice(0)) await close();
	await dispose?.();
});
const settle = async () => {
	for (let turn = 0; turn < 8; turn++) {
		await tick();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		flushSync();
	}
};
type Answer = { readonly approve: boolean; readonly approval: CardApproval | undefined };

async function show(
	acts: { readonly [callable: string]: Json },
	representations: ComponentProps<typeof ConfirmCardHost>['representations'] = {},
	problem: string | null = null,
	t = (key: string) => key
) {
	const fixture = await scriptedFuselage({
		catalog,
		answer: (read) =>
			read.m === 'view'
				? {
						jobs: {
							// a label's read takes the label alone
							rows: JSON.stringify(read.a).includes('"fields":["title"]')
								? [{ id: 'j1', title: 'Paint' }]
								: [{ id: 'j1', revision: 3, title: 'Paint', crew: 'B' }],
							next: null,
							total: 1
						}
					}
				: []
	});
	const { fuselage } = fixture;
	const ctx: UiContext = {
		ui: { fuselage, kinds: { catalog, query: (request) => fuselage.query(request) } }
	};
	const answers: Answer[] = [];
	const target = document.body.appendChild(document.createElement('div'));
	const props = reactive({
		ctx,
		call: { name: 'act', input: { acts }, scope: 'act:jobs.create' },
		approved: false,
		busy: false,
		problem,
		answer: (approve: boolean, approval?: CardApproval) => void answers.push({ approve, approval }),
		t,
		representations
	});
	const view = mount(ConfirmCardHost, { target, props });
	closing.push(async () => {
		await unmount(view);
		await fixture.dispose();
		target.remove();
	});
	await settle();
	const row = (callable: string) =>
		required(target.querySelector<HTMLElement>(`[data-act-row="${callable}"]`));
	return {
		target,
		answers,
		props,
		row,
		field: (name: string) => target.querySelector<HTMLInputElement>(`[data-field=${name}] input`),
		type: async (name: string, value: string) => {
			const input = required(target.querySelector<HTMLInputElement>(`[data-field=${name}] input`));
			input.value = value;
			input.dispatchEvent(new Event('input', { bubbles: true }));
			input.dispatchEvent(new Event('change', { bubbles: true }));
			await settle();
		},
		press: async (name: string, within: ParentNode = target) => {
			required(
				[...within.querySelectorAll('button')].find((node) => node.textContent?.trim() === name)
			).click();
			await settle();
		}
	};
}

it('opens one proposed record as its form and approves it as it stands', async () => {
	const { target, answers, field, press } = await show({
		'jobs.create': [{ title: 'Paint the hall', crew: 'A' }]
	});
	expect(field('title')?.value).toBe('Paint the hall');
	expect(field('crew')?.value).toBe('A');
	expect(target.querySelector('[data-act-edited]')).toBeNull();
	// the card's own buttons are the only ones that send
	expect(target.querySelector('[data-record-foot], [data-form-footer]')).toBeNull();
	await press('Approve');
	expect(answers).toEqual([{ approve: true, approval: { session: false, edits: undefined } }]);
});

it('marks what the person changed, sends it, and goes back to the proposal', async () => {
	const { target, answers, field, press, type } = await show({
		'jobs.create': [{ title: 'Paint', crew: 'A' }]
	});
	await type('title', 'Paint twice');
	expect(target.querySelector('[data-act-edited]')?.textContent).toBe('Edited');
	await press('Back to Norbius’s values');
	expect(field('title')?.value).toBe('Paint');
	expect(target.querySelector('[data-act-edited]')).toBeNull();
	await type('title', 'Paint twice');
	await type('crew', '');
	await press('Allow similar');
	expect(answers).toEqual([
		{
			approve: true,
			approval: { session: true, edits: { 'jobs.create': [{ title: 'Paint twice', crew: null }] } }
		}
	]);
});

it('shows an update over the stored record and sends the revision its form loaded', async () => {
	const { answers, field, press, type } = await show({
		'jobs.update': [{ target: { id: 'j1', revision: 2 }, set: { title: 'Paint twice' } }]
	});
	expect(field('title')?.value).toBe('Paint twice');
	expect(field('crew')?.value).toBe('B');
	await type('crew', 'C');
	await press('Approve');
	expect(answers.at(-1)?.approval?.edits).toEqual({
		'jobs.update': [{ target: { id: 'j1', revision: 3 }, set: { title: 'Paint twice', crew: 'C' } }]
	});
});

it('approves nothing while a form has a problem, and brings that form back in sight', async () => {
	const { target, answers, press, row, type } = await show({
		'jobs.create': [{ title: 'Paint' }]
	});
	await type('title', '');
	await press('JSON');
	required(row('jobs.create').querySelector('button')).click();
	await settle();
	expect(row('jobs.create').querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
	await press('Approve');
	expect(answers).toEqual([]);
	expect(row('jobs.create').querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
	expect(target.querySelector('[role=alert]')).not.toBeNull();
	expect(target.textContent).toContain('Correct the form before you approve it.');
	await type('title', 'Paint again');
	await press('Approve');
	expect(answers.at(-1)?.approval?.edits).toEqual({ 'jobs.create': [{ title: 'Paint again' }] });
});

it('says in the language of the person that the card was answered elsewhere', async () => {
	const { target } = await show(
		{ 'jobs.create': [{ title: 'Paint' }] },
		{},
		ANSWERED,
		(key) => SHELL_ZH[key] ?? key
	);
	expect(target.querySelector('[role=alert]')?.textContent?.trim()).toBe('此请求已有人答复。');
});

it('starts several forms closed and approves an unopened one as it was written', async () => {
	const { answers, field, press, row, type } = await show({
		'jobs.create': [{ title: 'Paint' }],
		'notes.create': [{ body: 'Bring ladders' }]
	});
	expect(field('title')).toBeNull();
	required(row('jobs.create').querySelector('button')).click();
	await settle();
	await type('title', 'Paint twice');
	// closing the row keeps what was changed in it
	required(row('jobs.create').querySelector('button')).click();
	await settle();
	expect(row('jobs.create').querySelector('[data-act-edited]')).not.toBeNull();
	await press('Approve');
	expect(answers.at(-1)?.approval?.edits).toEqual({ 'jobs.create': [{ title: 'Paint twice' }] });
});

it('names the records a write deletes, closed as it stands', async () => {
	const { row } = await show({
		'jobs.delete': ['j1', 'j2', 'j3', 'j4'].map((id) => ({ target: { id, revision: 3 } })),
		'notes.create': [{ body: 'Bring ladders' }]
	});
	expect(row('jobs.delete').querySelector('[data-act-named]')?.textContent).toBe(
		'Paint, Paint, Paint +1'
	);
	expect(row('jobs.delete').querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
	expect(row('notes.create').querySelector('[data-act-named]')).toBeNull();
});

it('keeps several rows, a delete and a system record out of a form', async () => {
	const { target, row } = await show({
		'jobs.create': [{ title: 'A' }, { title: 'B' }],
		'jobs.delete': [{ target: { id: 'j1', revision: 3 } }],
		'sys_team.create': [{ name: 'Night' }]
	});
	for (const callable of ['jobs.create', 'jobs.delete', 'sys_team.create']) {
		expect(row(callable).querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
		required(row(callable).querySelector('button')).click();
	}
	await settle();
	expect(target.querySelector('[data-record-proposal]')).toBeNull();
	expect(target.textContent).toContain('Structured');
	expect(target.textContent).toContain('Night');
});

it('keeps a write whose representation breaks readable and answerable', async () => {
	const { target, answers, press } = await show(
		{ 'jobs.create': [{ title: 'Paint', crew: 'A' }] },
		{ jobs: () => import('./support/broken-representation.svelte') }
	);
	// the representation is a module of its own, loaded when the form opens
	await expect.poll(() => target.querySelector('[data-record-proposal]')).toBeNull();
	expect(target.textContent).toContain('Paint');
	await press('Approve');
	expect(answers).toEqual([{ approve: true, approval: { session: false, edits: undefined } }]);
});

it('shows an approved card as it was approved, out of reach', async () => {
	const { target, props, field } = await show({ 'jobs.create': [{ title: 'Paint' }] });
	Object.assign(props, {
		approved: true,
		busy: true,
		call: { ...props.call, input: { acts: { 'jobs.create': [{ title: 'Paint twice' }] } } }
	});
	await settle();
	expect(field('title')?.value).toBe('Paint twice');
	expect(field('title')?.closest('[inert]')).not.toBeNull();
	expect(target.querySelector('[data-act-edited]')).toBeNull();
});
