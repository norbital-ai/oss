import './dom.ts';
import assert from 'node:assert/strict';
import { it } from '@effect/vitest';
import { revisionAction, TIMELINE_ICON, type TimelineAction } from '../src/timeline/timeline.ts';
import type { Checkpoint } from '../src/record/history.ts';
import { browser, required, textOf } from './view-fixture.ts';
const { flushSync, mount, unmount } = await import('svelte');
const { default: Timeline } = await import('../src/timeline/Timeline.svelte');

const at = (more: Partial<Checkpoint>): Checkpoint => ({
	revision: 2,
	at: '2026-11-13T11:49:00Z',
	actor: null,
	changes: [{ field: 'title', before: 'Old', after: 'New' }],
	values: { title: 'New' },
	restored_from: null,
	approval: null,
	valid: true,
	...more
});

it('every action has its own icon, and a revision names what it did', () => {
	const icons: Readonly<Record<TimelineAction, string>> = {
		request: 'send',
		resubmit: 'sync',
		request_changes: 'messageWarning',
		approve: 'circleCheck',
		reject: 'circleX',
		withdraw: 'undo',
		supersede: 'circleSlash',
		create: 'circlePlus',
		update: 'pencil',
		move: 'arrowRight',
		delete: 'trash',
		restore: 'rotateCcw',
		rollback: 'rotateCcw',
		step: 'fieldTime'
	};
	assert.deepEqual(TIMELINE_ICON, icons);
	const states = new Set(['status']);
	assert.equal(revisionAction(at({ revision: 1 }), states), 'create');
	assert.equal(revisionAction(at({}), states), 'update');
	assert.equal(
		revisionAction(at({ changes: [{ field: 'status', before: 'open', after: 'done' }] }), states),
		'move'
	);
	assert.equal(revisionAction(at({ cause: 'erased' }), states), 'delete');
	assert.equal(revisionAction(at({ restored_from: 1 }), states), 'restore');
	assert.equal(
		revisionAction(
			at({ restored_from: 1, approval: { request: 'r1', status: 'Rejected' } }),
			states
		),
		'rollback'
	);
});

it.live(
	'an entry is an icon, one quiet line, its reason quoted and its notes below; a pickable one is a button',
	() =>
		browser(async () => {
			const target = document.body.appendChild(document.createElement('div'));
			let picked = 0;
			const view = mount(Timeline, {
				target,
				props: {
					label: 'History',
					entries: [
						{
							key: 'a',
							action: 'request_changes',
							line: ['Requested changes', 'Sales rep', '13 Nov, 7:49 pm'],
							quote: 'Attach the receipt',
							data: { 'data-move-key': 'a' }
						},
						{
							key: 'b',
							action: 'update',
							line: ['Updated', 'Ada', '12 Nov'],
							notes: [{ kind: 'fields', text: 'Title, Crew' }],
							mark: { text: 'Current' },
							current: true,
							interaction: {
								kind: 'pick',
								onpick: () => {
									picked++;
								}
							}
						}
					]
				}
			});
			flushSync();
			const [first, second] = [...target.querySelectorAll<HTMLElement>('li[data-action]')];
			assert.equal(required(first).dataset['moveKey'], 'a');
			assert.equal(required(first).querySelector('svg')?.dataset['icon'], 'messageWarning');
			assert.equal(
				textOf(required(first).querySelector('[data-line]')),
				'Requested changes · Sales rep · 13 Nov, 7:49 pm'
			);
			assert.equal(textOf(required(first).querySelector('[data-reason]')), '“Attach the receipt”');
			assert.equal(required(first).querySelector('button'), null);
			assert.equal(required(second).querySelector('svg')?.dataset['icon'], 'pencil');
			assert.equal(textOf(required(second).querySelector('[data-note=fields]')), 'Title, Crew');
			assert.equal(textOf(required(second).querySelector('[data-mark]')), 'Current');
			const pick = required(required(second).querySelector<HTMLButtonElement>('[data-pick]'));
			assert.equal(pick.getAttribute('aria-current'), 'true');
			pick.click();
			assert.equal(picked, 1);
			await unmount(view);
			target.remove();
		})
);

it.live('domain entries support icon, title, badge mark, disclosure toggle and body snippet', () =>
	browser(async () => {
		const target = document.body.appendChild(document.createElement('div'));
		let toggled = 0;
		const view = mount(Timeline, {
			target,
			props: {
				label: 'Changes',
				entries: [
					{
						key: 'c1',
						icon: 'lucide:calendar',
						tone: 'brand',
						title: '1 Jan 2026',
						line: ['Base salary · 3,300'],
						mark: { text: 'In force', variant: 'brand' },
						interaction: {
							kind: 'expand',
							expanded: false,
							ontoggle: () => {
								toggled++;
							}
						}
					},
					{
						key: 'c2',
						icon: 'lucide:history',
						title: '1 Jan 2025',
						line: ['Joined'],
						current: true
					}
				]
			}
		});
		flushSync();
		const items = [...target.querySelectorAll<HTMLElement>('[data-timeline] > li')];
		assert.equal(items.length, 2);
		assert.equal(required(items[0]).dataset['tone'], 'brand');
		assert.equal(textOf(required(items[0]).querySelector('[data-title]')), '1 Jan 2026');
		assert.equal(textOf(required(items[0]).querySelector('[data-line]')), 'Base salary · 3,300');
		assert.equal(textOf(required(items[0]).querySelector('[data-mark]')), 'In force');
		const toggle = required(required(items[0]).querySelector<HTMLButtonElement>('[data-toggle]'));
		assert.equal(toggle.getAttribute('aria-expanded'), 'false');
		const node = required(toggle.querySelector<HTMLElement>('[data-timeline-node]'));
		const stepIcon = required(node.querySelector<HTMLElement>('[data-step-icon]'));
		assert.ok(stepIcon.classList.contains('group-hover/entry:hidden'));
		const chevron = required(node.querySelector<SVGElement>('svg[data-icon="right"]'));
		assert.ok(chevron.classList.contains('hidden'));
		assert.ok(chevron.classList.contains('group-hover/entry:block'));
		assert.ok(!chevron.classList.contains('rotate-90'));
		assert.equal(toggle.querySelectorAll('svg[data-icon="right"]').length, 1);
		toggle.click();
		assert.equal(toggled, 1);
		assert.equal(textOf(required(items[1]).querySelector('[data-title]')), '1 Jan 2025');
		assert.equal(required(items[1]).querySelector('svg[data-icon="right"]'), null);
		await unmount(view);
		target.remove();
	})
);

it.live('expanded entry rotates its in-node hover chevron', () =>
	browser(async () => {
		const target = document.body.appendChild(document.createElement('div'));
		const view = mount(Timeline, {
			target,
			props: {
				label: 'Changes',
				entries: [
					{
						key: 'open',
						icon: 'lucide:calendar',
						title: '18 Mar 2024',
						interaction: {
							kind: 'expand',
							expanded: true,
							ontoggle: () => {}
						}
					}
				]
			}
		});
		flushSync();
		const toggle = required(target.querySelector<HTMLButtonElement>('[data-toggle]'));
		assert.equal(toggle.getAttribute('aria-expanded'), 'true');
		const chevron = required(
			toggle.querySelector<SVGElement>('[data-timeline-node] svg[data-icon="right"]')
		);
		assert.ok(chevron.classList.contains('hidden'));
		assert.ok(chevron.classList.contains('group-hover/entry:block'));
		assert.ok(chevron.classList.contains('rotate-90'));
		await unmount(view);
		target.remove();
	})
);

it.live(
	'virtualizes long timelines above threshold while preserving entry order and rail indices',
	() =>
		browser(async () => {
			const target = document.body.appendChild(document.createElement('div'));
			const entries = Array.from({ length: 120 }, (_, i) => ({
				key: `e-${i}`,
				action: 'update' as const,
				line: [`Item ${i}`]
			}));
			const view = mount(Timeline, {
				target,
				props: { label: 'Long history', entries }
			});
			flushSync();
			const rendered = target.querySelectorAll('li[data-action]');
			assert.ok(rendered.length > 0 && rendered.length < entries.length);
			assert.equal(textOf(required(rendered[0]).querySelector('[data-line]')), 'Item 0');
			await unmount(view);
			target.remove();
		})
);

it.live('groups consecutive entries sharing a group label under one day header on the rail', () =>
	browser(async () => {
		const target = document.body.appendChild(document.createElement('div'));
		let picked = '';
		const view = mount(Timeline, {
			target,
			props: {
				label: 'Activities',
				entries: [
					{
						key: 'a1',
						group: 'Jun 26, 2026',
						icon: 'lucide:phone',
						title: 'Follow-up call',
						line: ['Call'],
						interaction: {
							kind: 'pick',
							onpick: () => {
								picked = 'a1';
							}
						}
					},
					{
						key: 'a2',
						group: 'Jun 26, 2026',
						icon: 'lucide:sticky-note',
						title: 'Sent revised quote',
						line: ['Note']
					},
					{
						key: 'a3',
						group: 'Jun 25, 2026',
						icon: 'lucide:calendar-days',
						title: 'Kickoff meeting',
						line: ['Meeting']
					}
				]
			}
		});
		flushSync();
		const groups = [...target.querySelectorAll<HTMLElement>('[data-timeline-group]')];
		assert.deepEqual(
			groups.map((el) => textOf(el.querySelector('[data-group-label]'))),
			['Jun 26, 2026', 'Jun 25, 2026']
		);
		const titles = [...target.querySelectorAll<HTMLElement>('[data-title]')].map((el) =>
			textOf(el)
		);
		assert.deepEqual(titles, ['Follow-up call', 'Sent revised quote', 'Kickoff meeting']);
		required(target.querySelector<HTMLButtonElement>('[data-pick]')).click();
		assert.equal(picked, 'a1');
		await unmount(view);
		target.remove();
	})
);
