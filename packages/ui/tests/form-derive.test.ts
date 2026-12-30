import { committed, single_act } from './act-envelope.ts';
import './dom.ts';
import assert from 'node:assert/strict';
import { Effect } from 'effect';
import { afterEach, it } from '@effect/vitest';
import type { Json } from '@norbital-ai/store';
import type { KindsHost } from '../src/kinds/context.ts';
import type { FormSpec } from '../src/form/draft.ts';
import type { FormState as Form } from '../src/form/form-state.svelte.ts';
import { browser, required, viewFixture } from './view-fixture.ts';

const { flushSync, mount, tick, unmount } = await import('svelte');
const d = await import('../src/form/draft.ts');
const { FormState } = await import('../src/form/form-state.svelte.ts');
const { default: Harness } = await import('./form-derive-harness.svelte');

const catalog = {
	orders: {
		record_label: 'record.title',
		label: ['title'],
		fields: {
			title: { kind: 'text', optional: true },
			estimated_delivery_date: { kind: 'date', optional: true },
			reserved: { kind: 'bool', default: false }
		},
		create: { columns: ['title', 'estimated_delivery_date', 'reserved'] },
		update: { columns: ['title', 'estimated_delivery_date', 'reserved'] }
	}
} satisfies NonNullable<KindsHost['catalog']>;

const text = {
	pending_approval: 'held',
	conflict: 'conflict',
	unknown: 'unknown',
	running: 'running'
};

const specOf = (...args: Parameters<typeof d.formSpec>): FormSpec => required(d.formSpec(...args));

const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of mounted.splice(0).reverse()) await close();
	localStorage.clear();
});

const settle = async () => {
	flushSync();
	for (let i = 0; i < 5; i++) {
		await tick();
		await new Promise((r) => setTimeout(r, 0));
	}
};

it.live(
	'FormState derive tracks fn() on create, locks on user set(), persists override back to base, and reattaches',
	() =>
		Effect.gen(function* () {
			const { fuselage } = yield* browser(() => viewFixture({ catalog }));
			const spec = specOf('orders', catalog.orders, 'create');
			let sourceDate: string | undefined | null = '2026-12-19';
			let withinWindow = true;
			const storageKey = 'test:derive:create';
			const form = new FormState(spec, null, {}, fuselage.act, text, undefined, undefined, {
				kind: 'save',
				draft: storageKey
			});
			form.register_derive('estimated_delivery_date', {
				fn: () => sourceDate,
				source: 'Latest batch'
			});
			form.register_derive('reserved', {
				fn: () => withinWindow,
				source: 'Within 7d'
			});

			form.sync_derived();
			assert.equal(form.get('estimated_delivery_date'), '2026-12-19');
			assert.equal(form.derive_state('estimated_delivery_date').status, 'tracking');
			assert.equal(form.get('reserved'), true);
			assert.equal(form.derive_state('reserved').status, 'tracking');

			// While tracking, source changes propagate silently
			sourceDate = '2026-12-28';
			form.sync_derived();
			assert.equal(form.get('estimated_delivery_date'), '2026-12-28');

			// Returning undefined (loading) preserves current value
			sourceDate = undefined;
			form.sync_derived();
			assert.equal(form.get('estimated_delivery_date'), '2026-12-28');

			// User edits field -> locks to overridden and stops tracking
			sourceDate = '2026-12-28';
			form.set('estimated_delivery_date', '2026-12-25');
			assert.equal(form.derive_state('estimated_delivery_date').status, 'overridden');
			sourceDate = '2027-01-05';
			form.sync_derived();
			assert.equal(form.get('estimated_delivery_date'), '2026-12-25');
			const ovState = form.derive_state('estimated_delivery_date');
			assert.equal(ovState.status, 'overridden');
			assert.equal(ovState.latest, '2027-01-05');

			// Overriding a derived field back to its base value (false) MUST still persist override across reload
			form.set('reserved', false);
			assert.equal(form.derive_state('reserved').status, 'overridden');
			const reloaded = new FormState(spec, null, {}, fuselage.act, text, undefined, undefined, {
				kind: 'save',
				draft: storageKey
			});
			reloaded.register_derive('reserved', { fn: () => true });
			reloaded.sync_derived();
			assert.equal(reloaded.derive_state('reserved').status, 'overridden');
			assert.equal(reloaded.get('reserved'), false);

			// Reattach snaps back to live tracking
			form.reattach_derive('estimated_delivery_date');
			assert.equal(form.derive_state('estimated_delivery_date').status, 'tracking');
			assert.equal(form.get('estimated_delivery_date'), '2027-01-05');

			// Explicit detach opts out without changing value; toggle flips back cleanly
			form.detach_derive('estimated_delivery_date');
			assert.equal(form.derive_state('estimated_delivery_date').status, 'overridden');
			assert.equal(form.get('estimated_delivery_date'), '2027-01-05');
			form.toggle_derive('estimated_delivery_date');
			assert.equal(form.derive_state('estimated_delivery_date').status, 'tracking');

			// Reset clears overrides and resumes tracking
			form.set('estimated_delivery_date', '2026-12-20');
			assert.equal(form.derive_state('estimated_delivery_date').status, 'overridden');
			form.reset();
			assert.equal(form.derive_state('estimated_delivery_date').status, 'tracking');
			assert.equal(form.get('estimated_delivery_date'), '2027-01-05');
		})
);

it.live(
	'mounted Form derive renders explicit tracking toggle icon on create and edit, opts out on click or manual edit, and preserves diverged edit values until opted in',
	() =>
		Effect.gen(function* () {
			const acts: Json[] = [];
			const { fuselage } = yield* browser(() =>
				viewFixture({
					catalog,
					act: (body) => {
						acts.push(single_act(body).input);
						return committed(body);
					}
				})
			);

			// Create mode: starts tracking with active toggle icon
			const target = document.body.appendChild(document.createElement('div'));
			let createForm: Form | undefined;
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog,
					mode: 'create',
					onForm: (f: Form) => (createForm = f)
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* Effect.promise(settle);

			assert.equal(required(createForm).get('estimated_delivery_date'), '2026-12-19');
			assert.ok(target.querySelector('[data-field-tracking="true"]'));
			const onToggle = target.querySelector<HTMLButtonElement>('[data-field-tracking-toggle="on"]');
			assert.ok(onToggle);
			assert.equal(onToggle.getAttribute('aria-pressed'), 'true');
			assert.ok(onToggle.getAttribute('aria-label')?.includes('Latest batch'));

			// Clicking the icon opts out explicitly without altering the value
			onToggle.click();
			yield* Effect.promise(settle);
			assert.equal(required(createForm).get('estimated_delivery_date'), '2026-12-19');
			assert.equal(target.querySelector('[data-field-tracking="true"]'), null);
			const offToggle = target.querySelector<HTMLButtonElement>(
				'[data-field-tracking-toggle="off"]'
			);
			assert.ok(offToggle);
			assert.equal(offToggle.getAttribute('aria-pressed'), 'false');

			// Source changes stay ignored while opted out
			app.setLatestDate('2026-12-28');
			yield* Effect.promise(settle);
			assert.equal(required(createForm).get('estimated_delivery_date'), '2026-12-19');

			// Clicking the icon again opts back in and snaps to latest derived date
			offToggle.click();
			yield* Effect.promise(settle);
			assert.equal(required(createForm).get('estimated_delivery_date'), '2026-12-28');
			assert.ok(target.querySelector('[data-field-tracking-toggle="on"]'));

			// Manual edit also opts out automatically and shows the opt-in icon even if value later matches
			required(createForm).set('estimated_delivery_date', '2026-12-25');
			yield* Effect.promise(settle);
			const afterManual = target.querySelector<HTMLButtonElement>(
				'[data-field-tracking-toggle="off"]'
			);
			assert.ok(afterManual);
			afterManual.click();
			yield* Effect.promise(settle);
			assert.equal(required(createForm).get('estimated_delivery_date'), '2026-12-28');
			assert.ok(target.querySelector('[data-field-tracking-toggle="on"]'));

			// Edit mode with trackOnEdit=false: inactive -> server value preserved, no toggle icon
			const editTarget = document.body.appendChild(document.createElement('div'));
			let editForm: Form | undefined;
			const editApp = mount(Harness, {
				target: editTarget,
				props: {
					fuselage,
					catalog,
					mode: 'edit',
					id: 'o1',
					record: { id: 'o1', revision: 1, title: 'SO-1', estimated_delivery_date: '2026-12-10' },
					onForm: (f: Form) => (editForm = f)
				}
			});
			mounted.push(async () => {
				await unmount(editApp);
				editTarget.remove();
			});
			yield* Effect.promise(settle);

			assert.equal(required(editForm).get('estimated_delivery_date'), '2026-12-10');
			assert.equal(required(editForm).derive_state('estimated_delivery_date').status, 'inactive');
			assert.equal(editTarget.querySelector('[data-field-tracking-toggle]'), null);

			// Edit mode with trackOnEdit=true & diverged saved value: starts detached without overwriting, can opt in via toggle
			const divergedTarget = document.body.appendChild(document.createElement('div'));
			let divergedForm: Form | undefined;
			const divergedApp = mount(Harness, {
				target: divergedTarget,
				props: {
					fuselage,
					catalog,
					mode: 'edit',
					id: 'o2',
					record: { id: 'o2', revision: 1, title: 'SO-2', estimated_delivery_date: '2026-12-10' },
					trackOnEdit: true,
					onForm: (f: Form) => (divergedForm = f)
				}
			});
			mounted.push(async () => {
				await unmount(divergedApp);
				divergedTarget.remove();
			});
			yield* Effect.promise(settle);

			assert.equal(required(divergedForm).get('estimated_delivery_date'), '2026-12-10');
			assert.equal(required(divergedForm).dirty, false);
			assert.equal(
				required(divergedForm).derive_state('estimated_delivery_date').status,
				'overridden'
			);
			const optInBtn = divergedTarget.querySelector<HTMLButtonElement>(
				'[data-field-tracking-toggle="off"]'
			);
			assert.ok(optInBtn);
			optInBtn.click();
			yield* Effect.promise(settle);
			assert.equal(required(divergedForm).get('estimated_delivery_date'), '2026-12-19');
			assert.equal(
				required(divergedForm).derive_state('estimated_delivery_date').status,
				'tracking'
			);
			divergedApp.setLatestDate('2026-12-30');
			yield* Effect.promise(settle);
			assert.equal(required(divergedForm).get('estimated_delivery_date'), '2026-12-30');

			// Edit mode with trackOnEdit=true & matching saved value: starts tracking automatically
			const matchedTarget = document.body.appendChild(document.createElement('div'));
			let matchedForm: Form | undefined;
			const matchedApp = mount(Harness, {
				target: matchedTarget,
				props: {
					fuselage,
					catalog,
					mode: 'edit',
					id: 'o3',
					record: { id: 'o3', revision: 1, title: 'SO-3', estimated_delivery_date: '2026-12-19' },
					trackOnEdit: true,
					onForm: (f: Form) => (matchedForm = f)
				}
			});
			mounted.push(async () => {
				await unmount(matchedApp);
				matchedTarget.remove();
			});
			yield* Effect.promise(settle);

			assert.equal(
				required(matchedForm).derive_state('estimated_delivery_date').status,
				'tracking'
			);
			assert.ok(matchedTarget.querySelector('[data-field-tracking-toggle="on"]'));
			matchedApp.setLatestDate('2027-01-03');
			yield* Effect.promise(settle);
			assert.equal(required(matchedForm).get('estimated_delivery_date'), '2027-01-03');

			// Edit mode with trackOnEdit=true & stored null value: starts detached without overwriting null or dirtying form
			const nullTarget = document.body.appendChild(document.createElement('div'));
			let nullForm: Form | undefined;
			const nullApp = mount(Harness, {
				target: nullTarget,
				props: {
					fuselage,
					catalog,
					mode: 'edit',
					id: 'o4',
					record: { id: 'o4', revision: 1, title: 'SO-4', estimated_delivery_date: null },
					trackOnEdit: true,
					onForm: (f: Form) => (nullForm = f)
				}
			});
			mounted.push(async () => {
				await unmount(nullApp);
				nullTarget.remove();
			});
			yield* Effect.promise(settle);

			assert.equal(required(nullForm).get('estimated_delivery_date'), null);
			assert.equal(required(nullForm).dirty, false);
			assert.equal(required(nullForm).has_saved_draft, false);
			assert.equal(required(nullForm).derive_state('estimated_delivery_date').status, 'overridden');
		})
);
