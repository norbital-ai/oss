import { committed, single_act } from './act-envelope.ts';
import { required, textOf } from './view-fixture.ts';
import { element } from './elements.ts';
import { Effect } from 'effect';
// Progressive disclosure: a titled section collapses from its heading, remembers the viewer's choice, shows a summary
// while closed, opens itself over an error, and keeps its fields mounted so a collapsed field still saves.
import './dom.ts';
import assert from 'node:assert/strict';
import { it, afterEach, vi } from '@effect/vitest';
import { viewFixture, jsonArray, jsonRecord, browser, type ViewScript } from './view-fixture.ts';
import type { Json } from '@norbital-ai/store';
import type { KindsHost } from '../src/kinds/context.ts';
const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./section-harness.svelte');
const { default: RecordHarness } = await import('./view-harness.svelte');
const { default: RecordShell } = await import('../src/record/RecordShell.svelte');

const catalog = {
	jobs: {
		record_label: 'record.title',
		label: ['title'],
		fields: {
			title: { kind: 'text', help: 'The role’s public name.' },
			notes: { kind: 'text', optional: true },
			kind: { kind: 'enum', values: ['a', 'b'], optional: true },
			code: { kind: 'text', optional: true },
			remarks: { kind: 'text', optional: true },
			tier: { kind: 'enum', values: ['x', 'y'], optional: true },
			tags: { kind: 'text', optional: true },
			meta: {
				kind: 'object',
				fields: { a: { kind: 'text' }, b: { kind: 'text' } },
				optional: true
			},
			rates: {
				kind: 'object',
				optional: true,
				fields: {
					rules: {
						kind: 'object',
						fields: { a: { kind: 'text' }, b: { kind: 'text' } },
						many: true,
						label: 'Rates'
					}
				}
			}
		},
		create: {
			columns: ['title', 'notes', 'kind', 'code', 'remarks', 'tier', 'tags', 'meta', 'rates']
		}
	}
} satisfies NonNullable<KindsHost['catalog']>;
const settle = async () => {
	for (let i = 0; i < 5; i++) {
		flushSync();
		await tick();
		await new Promise((r) => setTimeout(r, 0));
	}
	flushSync();
};
const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of mounted.splice(0).reverse()) await close();
	localStorage.clear();
});
async function show(act: ViewScript['act'] = committed) {
	const sent: [string, Json][] = [];
	const { fuselage } = await viewFixture({
		catalog,
		act: (body, key) => {
			const { callable, input } = single_act(body);
			sent.push([callable, input]);
			return act(body, key);
		}
	});
	const target = document.createElement('div');
	document.body.append(target);
	const app = mount(Harness, { target, props: { fuselage, catalog } });
	await settle();
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	return { target, sent };
}
const section = (t: ParentNode, name: string) =>
	element<HTMLElement>(t, `[data-section="${name}"]`);
const header = (t: ParentNode, name: string) =>
	element<HTMLButtonElement>(section(t, name), 'h3 button');
const body = (t: ParentNode, name: string) =>
	element<HTMLElement>(
		t,
		`#${CSS.escape(required(header(t, name).getAttribute('aria-controls')))}`
	);
const type = (t: ParentNode, field: string, value: string) => {
	const input = element<HTMLInputElement | HTMLTextAreaElement>(
		t,
		`[data-field=${field}] input, [data-field=${field}] textarea`
	);
	input.value = value;
	input.dispatchEvent(new Event('input', { bubbles: true }));
};

it.live(
	'the heading is a button that toggles the body; aria-expanded and aria-controls follow',
	() =>
		Effect.gen(function* () {
			const { target } = yield* browser(() => show());
			const b = header(target, 'Job');
			assert.equal(b.type, 'button', 'a native button: Enter and Space work');
			assert.equal(b.getAttribute('aria-expanded'), 'true');
			assert.equal(body(target, 'Job').hidden, false);
			b.click();
			flushSync();
			assert.equal(b.getAttribute('aria-expanded'), 'false');
			assert.equal(body(target, 'Job').hidden, false, 'the body shrinks closed before it hides');
			yield* Effect.sleep('250 millis');
			flushSync();
			assert.equal(body(target, 'Job').hidden, true);
			assert.ok(
				element<HTMLElement>(target, '[data-field=title]'),
				'collapsed, the field stays mounted'
			);
		})
);

it.live(
	'every titled section renders an icon box (defaulting when omitted) and aligns its body to the title label',
	() =>
		Effect.gen(function* () {
			const { target } = yield* browser(() => show());
			const icon = element<HTMLElement>(section(target, 'Job'), '[data-section-icon]');
			assert.equal(icon.querySelectorAll('svg').length, 2, 'the icon and the hover chevron');
			const fallbackIcon = element<HTMLElement>(section(target, 'Notes'), '[data-section-icon]');
			assert.equal(
				fallbackIcon.querySelectorAll('svg').length,
				2,
				'omitted icon falls back to the default section icon and hover chevron'
			);
			assert.ok(
				body(target, 'Job').className.includes('ps-[1.625rem]'),
				'section body carries inherent start padding to align content with the section title'
			);
		})
);

it.live('a closed section always shows its chevron, so it never reads as an empty one', () =>
	Effect.gen(function* () {
		const { target } = yield* browser(() => show());
		const marks = (title: string) =>
			[...element<HTMLElement>(section(target, title), '[data-section-icon]').children].map(
				(mark) => !mark.classList.contains('hidden')
			);
		assert.deepEqual(marks('Job'), [true, false], 'open: its icon, the chevron on hover');
		assert.deepEqual(marks('Notes'), [false, true], 'closed: the chevron');
		header(target, 'Job').click();
		flushSync();
		assert.deepEqual(marks('Job'), [false, true]);
	})
);

it.live(
	'default_open={false} starts closed with its summary in the heading; opening hides the summary',
	() =>
		Effect.gen(function* () {
			const { target } = yield* browser(() => show());
			const b = header(target, 'Notes');
			assert.equal(b.getAttribute('aria-expanded'), 'false');
			assert.equal(
				textOf(element<HTMLElement>(section(target, 'Notes'), '[data-section-summary]')),
				'Not set'
			);
			assert.equal(
				section(target, 'Job').querySelector('[data-section-summary]'),
				null,
				'an open section shows no summary'
			);
			b.click();
			flushSync();
			assert.equal(section(target, 'Notes').querySelector('[data-section-summary]'), null);
		})
);

it.live("the viewer's choice is remembered per model and section", () =>
	Effect.gen(function* () {
		const first = yield* browser(() => show());
		header(first.target, 'Notes').click();
		header(first.target, 'Job').click();
		flushSync();
		assert.equal(localStorage.getItem('norbital.section:jobs:Notes'), '1');
		{
			const close = mounted.pop();
			assert.ok(close);
			yield* browser(close);
		}
		const again = yield* browser(() => show());
		assert.equal(header(again.target, 'Notes').getAttribute('aria-expanded'), 'true');
		assert.equal(header(again.target, 'Job').getAttribute('aria-expanded'), 'false');
	})
);

it.live('storage that throws: sections still render and toggle', () =>
	Effect.gen(function* () {
		const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
		Object.defineProperty(globalThis, 'localStorage', {
			get() {
				throw new Error('blocked');
			},
			configurable: true
		});
		try {
			const { target } = yield* browser(() => show());
			header(target, 'Notes').click();
			flushSync();
			assert.equal(header(target, 'Notes').getAttribute('aria-expanded'), 'true');
		} finally {
			assert.ok(real);
			Object.defineProperty(globalThis, 'localStorage', real);
		}
	})
);

it.live('a section that does not opt in, or opts out of collapsing, stays open', () =>
	Effect.gen(function* () {
		const { target } = yield* browser(() => show());
		assert.equal(header(target, 'Job').getAttribute('aria-expanded'), 'true');
		assert.equal(
			section(target, 'Fixed').querySelector('h3 button'),
			null,
			'collapsible={false}: no toggle'
		);
		assert.equal(section(target, 'Fixed').querySelector('[hidden]'), null);
	})
);

it.live('Field readonly keeps one field read-only while its form edits', () =>
	Effect.gen(function* () {
		const { target } = yield* browser(() => show());
		assert.ok(element<HTMLElement>(target, '[data-field=title] input'), 'its neighbour edits');
		const kind = element<HTMLElement>(target, '[data-field=kind]');
		assert.ok(kind.hasAttribute('data-readonly'));
		assert.equal(kind.querySelector('input, [role=combobox], select'), null);
	})
);

it.live(
	'a content section takes its whole height; a fill section keeps its floor while open, never closed',
	() =>
		Effect.gen(function* () {
			const { target } = yield* browser(() => show());
			assert.equal(section(target, 'Job').style.minHeight, '', 'content: no floor, never shrinks');
			assert.match(section(target, 'Job').className, /flex-none/);
			assert.equal(section(target, 'Fixed').style.minHeight, '8rem');
			assert.equal(section(target, 'Notes').style.minHeight, '', 'collapsed: no floor');
			header(target, 'Notes').click();
			flushSync();
			assert.equal(section(target, 'Notes').style.minHeight, '8rem');
		})
);

it.live('a collapsed section with a field error opens itself', () =>
	Effect.gen(function* () {
		const { target } = yield* browser(() =>
			show(() => ({ kind: 'refused', code: 'check', message: 'Too long', field: 'notes' }))
		);
		type(target, 'title', 'Paint');
		flushSync();
		assert.equal(header(target, 'Notes').getAttribute('aria-expanded'), 'false');
		element<HTMLFormElement>(target, 'form').requestSubmit();
		yield* browser(() => settle());
		assert.equal(header(target, 'Notes').getAttribute('aria-expanded'), 'true');
		assert.equal(body(target, 'Notes').hidden, false);
		assert.match(textOf(section(target, 'Notes')), /Too long/);
	})
);

it.live('a form with collapsed sections still saves every field', () =>
	Effect.gen(function* () {
		const { target, sent } = yield* browser(() => show());
		type(target, 'title', 'Paint');
		type(target, 'notes', 'Back door');
		header(target, 'Job').click();
		yield* Effect.sleep('250 millis');
		flushSync();
		assert.equal(body(target, 'Job').hidden, true);
		assert.equal(body(target, 'Notes').hidden, true);
		element<HTMLFormElement>(target, 'form').requestSubmit();
		yield* browser(() => settle());
		assert.equal(sent.length, 1);
		assert.equal(required(sent[0])[0], 'jobs.create');
		const [row] = jsonArray(required(sent[0])[1]);
		assert.equal(jsonRecord(row).title, 'Paint');
		assert.equal(jsonRecord(row).notes, 'Back door');
	})
);

it.live(
	'a record section naming an unknown field warns; fields no section lists stay readable',
	() =>
		Effect.gen(function* () {
			const warn = vi.spyOn(console, 'warn');
			const target = yield* browser(async () => {
				const { fuselage } = await viewFixture({
					catalog,
					get: (c) =>
						c === 'jobs'
							? { id: 'j1', revision: 1, title: 'Paint', notes: 'Back door', kind: 'a' }
							: null
				});
				const target = document.createElement('div');
				document.body.append(target);
				const app = mount(RecordHarness, {
					target,
					props: {
						fuselage,
						catalog,
						part: 'record',
						view: RecordShell,
						props: {
							of: 'jobs',
							id: 'j1',
							sections: [
								{ name: 'core', title: 'Job', fields: ['title', 'notes', 'nope'] },
								{ name: 'code', title: 'Code', fields: ['code', 'title'] },
								{ name: 'meta', title: 'Meta', fields: ['meta'] }
							]
						}
					}
				});
				await settle();
				mounted.push(async () => {
					await unmount(app);
					target.remove();
				});
				return target;
			});
			assert.deepEqual(
				[...target.querySelectorAll<HTMLElement>('[data-field]')]
					.map((f) => f.dataset.field)
					.sort(),
				['code', 'kind', 'meta', 'notes', 'rates', 'remarks', 'tags', 'tier', 'title']
			);
			const overview = element<HTMLElement>(target, '[data-form-overview]');
			assert.equal(overview.querySelectorAll('[data-field]').length, 6);
			assert.equal(overview.querySelector<HTMLElement>('[data-field]')?.dataset.field, 'code');
			assert.ok(section(target, 'meta').querySelector('[data-field=meta]'));
			assert.equal(overview.querySelector('[data-field=title]'), null);
			assert.equal(
				target.querySelector('[data-form-content] > :first-child [data-form-overview]'),
				overview
			);
			assert.ok(warn.mock.calls.some(([message]) => /nope/.test(String(message))));
		})
);

it.live(
	'a section groups two controls or one large one: a lone small field folds its section away',
	() =>
		Effect.gen(function* () {
			const { target } = yield* browser(() => show());
			// one small field: no heading, no rule, its own visible text-label
			const lone = section(target, 'Lone');
			assert.equal(lone.querySelector('h3'), null);
			assert.equal(lone.dataset['open'], 'true');
			const loneLabel = element<HTMLLabelElement>(lone, '[data-field=tags] label');
			assert.ok(loneLabel.classList.contains('text-label'));
			assert.equal(loneLabel.classList.contains('sr-only'), false);
			// one large structured field keeps its section and suppresses its duplicate inner label while inner JSON fields stay labeled
			assert.ok(header(target, 'Meta'));
			const metaSection = section(target, 'Meta');
			const metaLabel = element<HTMLLabelElement>(metaSection, '[data-field=meta] > label');
			assert.ok(metaLabel.classList.contains('sr-only'));
			element<HTMLButtonElement>(metaSection, '[data-field=meta] button').click();
			yield* browser(() => settle());
			const innerMetaLabels = [
				...metaSection.querySelectorAll<HTMLLabelElement>('[data-schema-field] label')
			];
			assert.ok(innerMetaLabels.length === 2);
			for (const inner of innerMetaLabels) {
				assert.ok(inner.classList.contains('text-label'));
				assert.equal(inner.classList.contains('sr-only'), false);
			}
			// two fields keep theirs with visible text-label styling
			assert.ok(header(target, 'Job'));
			const titleLabel = element<HTMLLabelElement>(
				section(target, 'Job'),
				'[data-field=title] label'
			);
			assert.ok(titleLabel.classList.contains('text-label'));
			assert.equal(titleLabel.classList.contains('sr-only'), false);
			// a lone structure whose only field repeats the section's title suppresses both its FieldControl label and inner summary
			assert.ok(header(target, 'Rates'));
			const ratesLabel = element<HTMLLabelElement>(
				section(target, 'Rates'),
				'[data-field=rates] > label'
			);
			assert.ok(ratesLabel.classList.contains('sr-only'));
			assert.equal(section(target, 'Rates').querySelector('summary'), null);
			assert.ok(section(target, 'Rates').querySelector('[data-view=table], button'));
			// a custom FieldControl alone in a section matching its title suppresses the visible duplicate label while keeping aria-labelledby
			const readsSection = section(target, 'Reads');
			const readsLabel = element<HTMLElement>(readsSection, '#reads-custom-label');
			assert.ok(readsLabel.classList.contains('sr-only'));
			assert.equal(
				element<HTMLElement>(readsSection, '[role="group"]').getAttribute('aria-labelledby'),
				'reads-custom-label'
			);
			// a sole FieldControl whose label differs from the section title keeps its visible text-label
			const customLabel = element<HTMLElement>(section(target, 'Custom'), '#custom-other-label');
			assert.ok(customLabel.classList.contains('text-label'));
			assert.equal(customLabel.classList.contains('sr-only'), false);
		})
);

it.live(
	'redacted fields render an in-place placeholder preserving order, span, and without unknown-field warnings',
	() =>
		Effect.gen(function* () {
			const warn = vi.spyOn(console, 'warn');
			const narrowCatalog = {
				jobs: {
					record_label: 'record.title',
					label: ['title'],
					query: 'logistics',
					fields: {
						title: { kind: 'text' },
						code: { kind: 'text', optional: true }
					},
					redacted: {
						notes: {},
						meta: { wide: true as const }
					}
				}
			} satisfies NonNullable<KindsHost['catalog']>;
			const target = yield* browser(async () => {
				const { fuselage } = await viewFixture({
					catalog: narrowCatalog,
					get: (c) => (c === 'jobs' ? { id: 'j1', revision: 1, title: 'Paint', code: 'J-1' } : null)
				});
				const target = document.createElement('div');
				document.body.append(target);
				const app = mount(RecordHarness, {
					target,
					props: {
						fuselage,
						catalog: narrowCatalog,
						part: 'record',
						view: RecordShell,
						props: {
							of: 'jobs',
							id: 'j1',
							sections: [{ name: 'core', title: 'Job', fields: ['title', 'notes', 'code', 'meta'] }]
						}
					}
				});
				await settle();
				mounted.push(async () => {
					await unmount(app);
					target.remove();
				});
				return target;
			});
			const ordered = [...target.querySelectorAll<HTMLElement>('[data-field]')];
			assert.deepEqual(
				ordered.map((f) => f.dataset.field),
				['title', 'notes', 'code', 'meta']
			);
			const notes = required(target.querySelector<HTMLElement>('[data-field=notes]'));
			assert.equal(notes.dataset['fieldRedacted'], 'true');
			assert.equal(textOf(notes.querySelector('[data-redacted]')), 'Redacted');
			assert.equal(notes.classList.contains('col-span-full'), false);
			const meta = required(target.querySelector<HTMLElement>('[data-field=meta]'));
			assert.equal(meta.dataset['fieldRedacted'], 'true');
			assert.equal(meta.classList.contains('col-span-full'), true);
			assert.equal(warn.mock.calls.length, 0);
		})
);
