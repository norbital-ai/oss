// @vitest-environment happy-dom
// The shell's `?record=` sheet hands a template's own record view the same page context a page receives: its clock,
// translator and reads, not only the views' `ui`.
import './setup-happy-dom.ts';
import { randomUUID } from 'node:crypto';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer } from 'effect';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { mount_shell } from '../src/shell/mount.ts';
import { open_record } from '@norbital-ai/ui';
import { manifest } from './catalogue-fixture.ts';
import AuthoredRecordView from './support/authored-record-view.svelte';
import RecordViewWithList from './support/record-view-with-list.svelte';

it.live('a record sheet gives the authored record view the full page context', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const id = randomUUID();
			const context = yield* Layer.build(
				TestWorkspace.layer({
					manifest,
					seed: { products: [{ id, external_code: 'P-1', name: 'Widget' }] },
					host: {
						public_url: location.origin,
						workspace: () => ({ name: 'Catalogue', handle: 'catalogue' })
					}
				})
			);
			const t = Context.get(context, TestWorkspace);
			const admin = randomUUID();
			yield* t.db.write({
				text: `INSERT INTO sys_user (id, email, name, kind, admin) VALUES ($1, 'ada@x.test', 'Ada', 'staff', true)`,
				params: [admin]
			});
			const cookie = yield* t.session(admin);
			Object.defineProperty(window, 'fuselage_live_mode', {
				value: 'snapshot',
				configurable: true
			});
			history.replaceState(null, '', `/?record=products/${id}`);
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					Reflect.deleteProperty(window, 'fuselage_live_mode');
					history.replaceState(null, '', '/');
				})
			);
			const target = document.createElement('div');
			document.body.replaceChildren(target);
			const unmount = mount_shell(target, {
				manifest: { workspace: manifest.workspace, apps: manifest.apps },
				pages: {},
				representations: { products: () => Promise.resolve({ default: AuthoredRecordView }) },
				fetch: (input, init) => {
					const request = new Request(
						new URL(input instanceof Request ? input.url : String(input), location.origin),
						init
					);
					request.headers.set('cookie', cookie);
					return Effect.runPromise(t.handle(request));
				},
				open_stream: () => ({ onmessage: null, onerror: null, close() {} })
			});
			yield* Effect.addFinalizer(() => Effect.promise(unmount));
			// the view's text once its read answers: the DOM settles as the shell boots and the sheet loads
			const shown = yield* Effect.promise(
				() =>
					new Promise<string>((resolve) => {
						const check = () => {
							const text =
								document.querySelector('[data-testid="authored-view"]')?.textContent ?? 'loading';
							if (text.includes('loading')) return;
							observer.disconnect();
							resolve(text);
						};
						const observer = new MutationObserver(check);
						observer.observe(document.body, {
							subtree: true,
							childList: true,
							characterData: true
						});
						check();
					})
			);
			expect(shown).toContain('Product: view');
			expect(shown).toMatch(/\d{4}-\d{2}-\d{2}, 1/);
		})
	)
);

/** The shell with the first of two products open in its sheet, shown by `view`. */
const openedSheet = (view: typeof AuthoredRecordView | typeof RecordViewWithList) =>
	Effect.gen(function* () {
		const id1 = randomUUID();
		const id2 = randomUUID();
		const context = yield* Layer.build(
			TestWorkspace.layer({
				manifest,
				seed: {
					products: [
						{ id: id1, external_code: 'P-1', name: 'Widget One' },
						{ id: id2, external_code: 'P-2', name: 'Widget Two' }
					]
				},
				host: {
					public_url: location.origin,
					workspace: () => ({ name: 'Catalogue', handle: 'catalogue' })
				}
			})
		);
		const t = Context.get(context, TestWorkspace);
		const admin = randomUUID();
		yield* t.db.write({
			text: `INSERT INTO sys_user (id, email, name, kind, admin) VALUES ($1, 'ada@x.test', 'Ada', 'staff', true)`,
			params: [admin]
		});
		const cookie = yield* t.session(admin);
		Object.defineProperty(window, 'fuselage_live_mode', {
			value: 'snapshot',
			configurable: true
		});
		history.replaceState(null, '', `/?record=products/${id1}`);
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				Reflect.deleteProperty(window, 'fuselage_live_mode');
				history.replaceState(null, '', '/');
			})
		);
		const target = document.createElement('div');
		document.body.replaceChildren(target);
		const unmount = mount_shell(target, {
			manifest: { workspace: manifest.workspace, apps: manifest.apps },
			pages: {},
			representations: { products: () => Promise.resolve({ default: view }) },
			fetch: (input, init) => {
				const request = new Request(
					new URL(input instanceof Request ? input.url : String(input), location.origin),
					init
				);
				request.headers.set('cookie', cookie);
				return Effect.runPromise(t.handle(request));
			},
			open_stream: () => ({ onmessage: null, onerror: null, close() {} })
		});
		yield* Effect.addFinalizer(() => Effect.promise(unmount));

		return { id1, id2 };
	});
const waitFor = (predicate: () => boolean) =>
	Effect.promise(
		() =>
			new Promise<void>((resolve) => {
				const check = () => {
					if (!predicate()) return;
					observer.disconnect();
					resolve();
				};
				const observer = new MutationObserver(check);
				observer.observe(document.body, {
					subtree: true,
					childList: true,
					attributes: true,
					characterData: true
				});
				check();
			})
	);

it.live(
	'tunneling into a nested record reuses the same persistent sheet frame and back steps cleanly without remounting',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { id1, id2 } = yield* openedSheet(AuthoredRecordView);

				yield* waitFor(
					() =>
						document.querySelector('[role="dialog"]') !== null &&
						(
							document.querySelector('[data-record-layer-active="true"]')?.textContent ?? ''
						).includes('Product: view')
				);
				const dialogBefore = document.querySelector<HTMLElement>('[role="dialog"]');
				expect(dialogBefore).not.toBeNull();
				expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
				expect(document.querySelector('[data-sheet-back]')).toBeNull();

				// Tunnel into a second record: the exact same `<Sheet>` dialog node stays mounted!
				open_record('products', id2);
				yield* waitFor(
					() =>
						document.querySelector('[data-sheet-back]') !== null &&
						document.querySelector(
							`[data-record-layer="1:products/${id2}"][data-record-layer-active="true"]`
						) !== null
				);
				expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
				expect(document.querySelector<HTMLElement>('[role="dialog"]')).toBe(dialogBefore);
				// Parent layer stays mounted underneath (hidden, preserving its state)
				const parentLayer = document.querySelector<HTMLElement>(
					`[data-record-layer="0:products/${id1}"]`
				);
				expect(parentLayer).not.toBeNull();
				expect(parentLayer?.classList.contains('hidden')).toBe(true);

				// Clicking Back pops layer 1 and reveals layer 0 inside the exact same dialog node
				document.querySelector<HTMLButtonElement>('[data-sheet-back]')?.click();
				yield* waitFor(
					() =>
						document.querySelector('[data-sheet-back]') === null &&
						document.querySelector(
							`[data-record-layer="0:products/${id1}"][data-record-layer-active="true"]`
						) !== null
				);
				expect(document.querySelector<HTMLElement>('[role="dialog"]')).toBe(dialogBefore);
			})
		)
);

it.live('a record opened from a list inside another record is named in the header itself', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { id2 } = yield* openedSheet(RecordViewWithList);
			const heading = () => document.querySelector('[role="dialog"] header')?.textContent ?? '';
			yield* waitFor(
				() =>
					heading().includes('Widget One') &&
					document.querySelector('[data-record-layer] [data-view-toolbar]') !== null
			);
			open_record('products', id2);
			yield* waitFor(() => heading().includes('Widget Two'));
			expect(heading()).not.toContain('Widget One');
			document.querySelector<HTMLButtonElement>('[data-sheet-back]')?.click();
			yield* waitFor(() => heading().includes('Widget One'));
			expect(heading()).not.toContain('Widget Two');
		})
	)
);
