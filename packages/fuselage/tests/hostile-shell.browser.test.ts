/// <reference types="@vitest/browser-playwright" />
// The shell's own surfaces, fed the values a workspace really holds: none sets text one character to a line, draws past
// its place, or lets a row or chip grow with what it names.
import { afterEach, expect, it } from '@effect/vitest';
import { Effect, Exit, Layer, ManagedRuntime, Queue, Schema, Scope, Stream } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { createRawSnippet, mount, tick, unmount, type Component } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import { page, userEvent } from 'vitest/browser';
import type { AuditLine } from '../src/decl/workspace-client.ts';
import type { InstanceStatus, StudioView } from '@norbital-ai/host-api';
import IntegrationCard from '../src/page/IntegrationCard.svelte';
import { integration_client } from '../src/page/integrations.ts';
import Setup from '../src/shell/integration/Setup.svelte';
import Tour from '../src/shell/Tour.svelte';
import { tourAnchor } from '../src/shell/tour-dom.ts';
import { shell_fuselage } from '../src/shell/runtime.ts';
import ShellView from './support/shell-view.svelte';
import { create_fuselage } from '../src/page/fuselage.ts';
import { view_client } from '../src/page/view-client.ts';
import type { FinderRead } from '../src/shell/finder/model.ts';
import { ShellError } from '../src/shell/api-types.ts';
import type { TourMove } from '../src/shell/tour.ts';
import { shell_api } from '../src/shell/runtime.ts';
import Agent from '../src/shell/agent/Agent.svelte';
import StudioApproval from '../src/shell/agent/StudioApproval.svelte';
import Bell from '../src/shell/Bell.svelte';
import DetailSheet from '../src/shell/DetailSheet.svelte';
import Nav from '../src/shell/Nav.svelte';
import PlanCards from '../src/shell/agent/PlanCards.svelte';
import type { JsonObject } from '../src/shell/agent/json.ts';
import ReadTable from '../src/shell/agent/ReadTable.svelte';
import Steps from '../src/shell/agent/Steps.svelte';
import Facts from '../src/shell/integration/Facts.svelte';
import type { ActOutcome } from '../src/engine/contracts.ts';
import {
	QBody,
	type AgentConversation,
	type AgentRow,
	type NoticeRow
} from '../src/protocol/schema.ts';
import type { NavItem, NavModel } from '../src/shell/model.ts';
import { FULL, HOSTILE, misrendered } from './support/hostile.ts';
import { required } from './support/required.ts';
import './support/shell.css';

const WIDTHS = FULL ? [390, 820, 1280] : [390, 1280];
const t = (key: string) => key;
const ctx = { ui: { kinds: {} } };
/** The values with something to draw. */
const SHOWN = (FULL ? HOSTILE : HOSTILE.slice(0, 6)).filter((value) => value.trim() !== '');
const label = (value: string) => JSON.stringify(value.slice(0, 16));

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
	await close?.();
	close = undefined;
	document.body.replaceChildren();
});

/** Mounts one surface in a box `frame` wide (the viewport's width when none is given) under a `width` viewport. */
async function show<Props extends Record<string, unknown>>(
	width: number,
	component: Component<Props>,
	props: Props,
	frame?: { width?: number; height?: number }
): Promise<HTMLElement> {
	await page.viewport(width, 900);
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	target.style.cssText = `position:relative;box-sizing:border-box;width:${Math.min(frame?.width ?? width, width)}px;${frame?.height === undefined ? '' : `height:${frame.height}px;`}`;
	document.body.replaceChildren(target);
	const view = mount(component, { target, props });
	close = async () => {
		await unmount(view);
		await dispose();
	};
	await tick();
	await document.fonts.ready;
	return target;
}
const all = <T extends HTMLElement = HTMLElement>(root: ParentNode, selector: string) => [
	...root.querySelectorAll<T>(selector)
];
const box = (element: Element) => element.getBoundingClientRect();
/** Elements under `root` taller than `limit`: a line that wrapped, a row that grew with its text. */
const taller = (root: ParentNode, selector: string, limit: number) =>
	all(root, selector)
		.filter((element) => box(element).height > limit)
		.map(
			(element) =>
				`${Math.round(box(element).height)}px: ${element.textContent?.trim().slice(0, 24)}`
		);
/** Elements under `root` that reach past `frame`'s sides. */
const wider = (root: ParentNode, selector: string, frame: Element) =>
	all(root, selector)
		.filter(
			(element) =>
				box(element).right > box(frame).right + 1 || box(element).left < box(frame).left - 1
		)
		.map(
			(element) =>
				`${Math.round(box(element).left)}..${Math.round(box(element).right)}: ${element.textContent?.trim().slice(0, 24)}`
		);

/** Boxes under `root` (itself too) a reader would have to scroll sideways, but for the panes meant to (`allow`): each with what pushes it. */
const sideways = (root: HTMLElement, allow = '[data-never]') =>
	[root, ...all(root, '*')]
		.filter(
			(element) =>
				element.scrollWidth > element.clientWidth + 1 &&
				['auto', 'scroll'].includes(getComputedStyle(element).overflowX) &&
				element.closest(allow) === null
		)
		.map((element) => {
			const edge = box(element).left + element.clientWidth + 1;
			// an element's own text can run past its box
			const reach = (inner: Element) => {
				const range = document.createRange();
				range.selectNodeContents(inner);
				return getComputedStyle(inner).overflowX === 'visible'
					? Math.max(box(inner).right, range.getBoundingClientRect().right)
					: box(inner).right;
			};
			const clipped = (inner: Element) => {
				for (let up = inner.parentElement; up !== null && up !== element; up = up.parentElement)
					if (getComputedStyle(up).overflowX !== 'visible') return true;
				return false;
			};
			const pushing = all(element, '*')
				.filter(
					(inner) =>
						reach(inner) > edge &&
						!clipped(inner) &&
						![...inner.children].some((child) => reach(child) > edge)
				)
				.slice(0, 3)
				.map(
					(inner) =>
						`${inner.tagName.toLowerCase()}.${inner.className.toString().slice(0, 60)} "${inner.textContent?.trim().slice(0, 12)}"`
				);
			return `${element.closest('[data-role]')?.getAttribute('data-role') ?? ''} ${element.tagName.toLowerCase()}.${element.className.toString().slice(0, 30)} scrolls ${element.scrollWidth} in ${element.clientWidth}: ${pushing.join(' | ')}`;
		});
/** What moved in its own layout under `root` when its controls were hovered and focused: a control that appears takes no room. */
async function shifted(root: HTMLElement, controls: string): Promise<string[]> {
	// offsets, not viewport boxes: focusing a control may scroll its list
	const place = (element: HTMLElement) => [
		element.offsetLeft,
		element.offsetTop,
		element.offsetWidth,
		element.offsetHeight
	];
	const watched = all(root, '*').filter((element) => element instanceof HTMLElement);
	const before = watched.map(place);
	for (const control of all(root, controls).slice(0, 8)) {
		await userEvent.hover(control);
		control.focus({ preventScroll: true });
	}
	await tick();
	return watched.flatMap((element, index) => {
		const was = required(before[index]),
			now = place(element);
		return element.isConnected && now.some((edge, side) => Math.abs(edge - required(was[side])) > 1)
			? [
					`${element.tagName.toLowerCase()}.${element.className.toString().slice(0, 40)} moved ${was.join(',')} -> ${now.join(',')}`
				]
			: [];
	});
}
/** A sheet's faults, part by part: its resize grip sits across its edge by design. */
const sheetFaults = (sheet: HTMLElement) =>
	all(sheet, ':scope > :not([data-sheet-resize])').flatMap((part) => misrendered(part));

// ── navigation ──
const leaf = (key: string, name: string): NavItem => ({
	key,
	label: name,
	icon: null,
	href: `/app/${key}`,
	active: false
});
const navigation = (value: string): NavModel => ({
	workspace: {
		name: value,
		handle: 'here',
		logo: null,
		switch: 'https://platform.test/pick'
	},
	user: { name: value, email: value, role: value },
	sections: [
		{
			key: 'operations',
			label: 'Operations',
			// a count is the shell's own, never a row's
			items: [{ ...leaf('inbox', value), badge: 1234 }]
		},
		{
			key: 'applications',
			label: 'Applications',
			items: [
				leaf('plain', value),
				{
					...leaf('group', value),
					children: [
						leaf('child', value),
						{
							...leaf('deep', value),
							children: [{ ...leaf('deeper', value), children: [leaf('deepest', value)] }]
						}
					]
				},
				{
					...leaf('paged', value),
					active: true,
					pages: [leaf('page-a', value), leaf('page-b', value)]
				}
			]
		}
	],
	utilities: [{ ...leaf('settings', value), children: [leaf('organization', value)] }]
});
const navProps = (value: string) => ({
	model: navigation(value),
	t,
	environment: 'staging',
	// the host words its own action
	notice: {
		text: value,
		tone: 'warning' as const,
		link: { href: '/billing', action: 'Open billing' }
	},
	on_navigate: () => {},
	on_sign_out: () => Effect.void,
	on_search: () => {},
	on_toggle: () => {}
});

for (const width of WIDTHS)
	for (const value of SHOWN)
		it(`the sidebar keeps its width and one line a row for ${label(value)} (${width}px)`, async () => {
			const target = await show(width, Nav, navProps(value), { width: 256, height: 800 });
			// every branch open
			const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
			for (let pass = 0; pass < 4; pass++) {
				for (const toggle of all(target, 'button[aria-expanded="false"]:not([aria-haspopup])'))
					toggle.click();
				await tick();
			}
			await frame();
			for (let i = 0; i < 10; i++) {
				const running = target
					.getAnimations({ subtree: true })
					.filter((animation) => animation.playState === 'running' || animation.pending);
				if (running.length === 0) break;
				await Promise.allSettled(running.map((animation) => animation.finished));
				await tick();
				await frame();
			}
			expect(misrendered(target)).toEqual([]);
			expect(wider(target, 'nav *', target)).toEqual([]);
			expect(taller(target, 'nav li > :is(a, button), nav li > div > :is(a, button)', 40)).toEqual(
				[]
			);
			expect(
				box(required(target.querySelector('[data-testid="workspace-account"]'))).height
			).toBeLessThanOrEqual(48);
			expect(await shifted(target, 'nav a, nav button')).toEqual([]);
			await page.getByRole('button', { name: 'Open account menu' }).click();
			const menu = required(document.querySelector<HTMLElement>('[data-slot="popover-content"]'));
			await Promise.all(menu.getAnimations().map((animation) => animation.finished));
			expect(misrendered(menu)).toEqual([]);
			expect(box(menu).width).toBeLessThanOrEqual(260);
			expect(sideways(menu)).toEqual([]);
		});

for (const value of SHOWN)
	it(`the collapsed sidebar stays an icon rail for ${label(value)}`, async () => {
		const target = await show(
			1280,
			Nav,
			{ ...navProps(value), expanded: false },
			{ width: 48, height: 800 }
		);
		expect(misrendered(target)).toEqual([]);
		expect(wider(target, 'nav *', target)).toEqual([]);
	});

// ── the agent's tables, steps and plans ──
const readResult = (value: string) => ({
	orders: {
		rows: [
			{ id: 'o1', amount: value, note: value, nested: { inner: value, list: [value, value] } },
			{ id: value, amount: 'CNY 18,000.00', note: null, nested: [value] }
		],
		total: 2,
		next: 'more'
	},
	[value === '' ? 'empty' : value]: [
		{ [value === '' ? 'column' : value]: value, a: value, b: value, c: value, d: value, e: value }
	]
});

for (const width of WIDTHS)
	for (const value of SHOWN)
		it(`an agent's table scrolls inside its own box for ${label(value)} (${width}px)`, async () => {
			const rows: readonly JsonObject[] = Object.values(readResult(value)).flatMap<JsonObject>(
				(held) => ('rows' in held ? held.rows : held)
			);
			const target = await show(width, ReadTable, { ctx, rows, t }, { width: 420 });
			for (const details of all<HTMLDetailsElement>(target, 'details')) details.open = true;
			await tick();
			expect(misrendered(target)).toEqual([]);
			expect(wider(target, 'section', target)).toEqual([]);
			// a cell wraps its words inside a bounded pane; a header stays one line
			expect(taller(target, 'thead th, header', 40)).toEqual([]);
			expect(taller(target, 'section', 400)).toEqual([]);
		});

const step = (
	id: string,
	tool: NonNullable<AgentRow['tool']>,
	more: Partial<AgentRow> = {}
): AgentRow => ({
	id,
	seq: 1,
	role: 'tool',
	text: '',
	state: null,
	tag: null,
	tool,
	...more
});
const steps = (value: string): AgentRow[] => [
	step('read', {
		behavior: {},
		name: 'read',
		failed: false,
		ms: 1234,
		args: JSON.stringify({
			request: { lines: { where: { name: value }, limit: 5 }, orders: { where: { name: value } } }
		}),
		result: JSON.stringify(readResult(value))
	}),
	step('failed', {
		behavior: {},
		name: 'act',
		failed: true,
		args: '{}',
		result: JSON.stringify({ error: value, message: value })
	}),
	step('grep', {
		behavior: {},
		name: 'workspace_grep',
		failed: false,
		args: JSON.stringify({ pattern: value, path: value }),
		result: `${value}\n${value}`
	}),
	step('source', {
		behavior: {},
		name: 'workspace_read',
		failed: false,
		args: JSON.stringify({ path: value }),
		result: JSON.stringify(`${value}\n${value}`)
	}),
	step('browser', {
		behavior: {},
		name: 'browser',
		failed: false,
		args: JSON.stringify({ url: value, steps: [{ click: value }], evaluate: value }),
		result: JSON.stringify({ url: value, saved: value })
	}),
	step('web', {
		behavior: { data: true },
		name: 'web_search',
		failed: false,
		args: JSON.stringify({ query: value }),
		result: JSON.stringify({
			results: [{ url: value, title: value, site: value, date: value, excerpt: value }]
		})
	}),
	step('check', {
		behavior: { diagnostics: true },
		name: 'workspace_check',
		failed: false,
		args: '{}',
		result: JSON.stringify({
			preview: value,
			tests: { state: 'failed' },
			types: { diagnostics: [{ path: value, line: 3, code: 'TS2322', message: value }] }
		})
	}),
	step('script', {
		behavior: {},
		name: 'run_js',
		failed: false,
		args: JSON.stringify({ code: value }),
		result: JSON.stringify({ answer: { [value]: value }, console: [value] })
	}),
	step('logs', {
		behavior: {},
		name: 'workspace_logs',
		studio: 'logs',
		failed: false,
		args: '{}',
		result: JSON.stringify({
			records: [{ at: '2026-11-13T00:00:00Z', level: value, message: value }]
		})
	}),
	step('task', {
		behavior: {},
		name: 'task',
		failed: false,
		child: 'child',
		args: JSON.stringify({ description: value, prompt: value })
	}),
	step('other', {
		behavior: {},
		name: 'other_tool',
		failed: false,
		args: JSON.stringify({ [value]: value }),
		result: JSON.stringify({ [value]: value })
	}),
	step('raw', { behavior: {}, name: 'other', failed: false, args: value, result: value }),
	{ id: 'thought', seq: 2, role: 'assistant', text: '', state: null, tag: null, reasoning: value }
];

for (const width of WIDTHS)
	for (const value of SHOWN)
		for (const activity of [false, true])
			it(`${activity ? 'activity' : 'transcript'} steps keep one line each and bound what they open for ${label(value)} (${width}px)`, async () => {
				const rows = steps(value);
				const opened = new SvelteSet<string>();
				const target = await show(
					width,
					Steps,
					{ ctx, steps: rows, t, activity, opened, on_open_subagent: () => {} },
					{ width: 420 }
				);
				expect(misrendered(target)).toEqual([]);
				expect(taller(target, 'summary', 48)).toEqual([]);
				// a step's controls stay whole beside whatever it names
				expect(
					all(target, '[data-inspect-subagent], [data-open-page]')
						.filter((control) => box(control).width < 30)
						.map((control) => control.textContent)
				).toEqual([]);
				expect(await shifted(target, 'summary, summary button')).toEqual([]);
				for (const row of rows) opened.add(row.id);
				await tick();
				await expect.poll(() => target.querySelectorAll('.cm-content').length).toBeGreaterThan(0);
				for (const details of all<HTMLDetailsElement>(target, '[data-read-table] details'))
					details.open = true;
				await tick();
				expect(misrendered(target)).toEqual([]);
				expect(taller(target, 'summary', 48)).toEqual([]);
				expect(wider(target, '[data-step], [data-step] > details > div > *', target)).toEqual([]);
				// each opened step is a bounded pane, never a page of its own
				expect(taller(target, '[data-step]', 700)).toEqual([]);
				// only a table, a tree or a diff scrolls sideways, in its own pane
				expect(sideways(target, '[data-read-table], [data-step-pane], .cm-editor')).toEqual([]);
			});

const plan = (value: string) => ({
	revision: 12,
	body: `# ${value}\n\n${value}\n\n- ${value}\n\n\`${value}\`\n\n| ${value.replaceAll('\n', ' ')} | b |\n| --- | --- |\n| ${value.replaceAll('\n', ' ')} | ${value.replaceAll('\n', ' ')} |`,
	status: 'active' as const
});
for (const width of WIDTHS)
	for (const value of SHOWN)
		for (const place of ['current', 'draft'] as const)
			it(`the ${place} plan keeps a one-line title and its body in its pane for ${label(value)} (${width}px)`, async () => {
				const target = await show(
					width,
					PlanCards,
					{
						plan: plan(value),
						place,
						starting: false,
						empty: true,
						running: false,
						on_revise: () => {},
						on_execute: () => {},
						on_discard: () => {},
						t
					},
					{ width: 420, height: 600 }
				);
				const toggle = required(target.querySelector<HTMLButtonElement>('button[aria-expanded]'));
				expect(box(toggle).height).toBeLessThanOrEqual(40);
				expect(misrendered(target)).toEqual([]);
				toggle.click();
				await tick();
				await Promise.all(
					target.getAnimations({ subtree: true }).map((animation) => animation.finished)
				);
				expect(misrendered(target)).toEqual([]);
				expect(box(toggle).height).toBeLessThanOrEqual(40);
				expect(
					all(target, 'button')
						.filter((button) => box(button).width < 20)
						.map((button) => button.textContent)
				).toEqual([]);
			});

// ── a system row's sheet, the bell, an instance's facts ──
for (const width of WIDTHS)
	for (const value of SHOWN)
		it(`a detail sheet keeps its facts in their columns for ${label(value)} (${width}px)`, async () => {
			await show(width, DetailSheet, {
				ctx,
				title: value,
				memory: 'hostile',
				fields: [
					{ label: 'Plain', value },
					{ label: 'Who', value: `${value} (${value})` },
					{ label: 'Money', value: 'CNY 18,000.00' },
					{
						label: 'Structured',
						value: { [value]: value, list: [value], nested: { [value]: value } }
					},
					{ label: 'Number', value: 0 }
				],
				acts: [{ label: 'Revoke', run: () => {} }],
				on_close: () => {}
			});
			const sheet = required(document.querySelector<HTMLElement>('[role="dialog"]'));
			await Promise.all(
				sheet.getAnimations({ subtree: true }).map((animation) => animation.finished)
			);
			expect(sheetFaults(sheet)).toEqual([]);
			expect(sideways(sheet, '[data-detail-structured]')).toEqual([]);
			expect(wider(sheet, '[data-detail-field]', sheet)).toEqual([]);
			// a fact keeps a readable measure: a long neighbour never squeezes it to a sliver
			expect(
				all(sheet, '[data-detail-field]')
					.filter((field) => box(field).width < 120)
					.map((field) => field.dataset['detailField'])
			).toEqual([]);
		});

const notice = (id: string, value: string, more: Partial<NoticeRow> = {}): NoticeRow => ({
	id,
	source: 'app',
	title: value,
	body: value,
	link: { model: 'orders', id: '1' },
	at: new Date(Date.now() - 7_200_000).toISOString(),
	read: false,
	...more
});
for (const width of WIDTHS)
	for (const value of SHOWN)
		it(`the bell's list keeps its width and bounded rows for ${label(value)} (${width}px)`, async () => {
			const rows = [
				notice('n1', value),
				notice('n2', value, { body: null, link: null }),
				notice('n4', value, { source: 'workspace' }),
				notice('n3', value, { read: true })
			];
			const done = Effect.succeed<ActOutcome>({ kind: 'committed', output: null, records: [] });
			await show(
				width,
				Bell,
				{
					api: { mark_notices_read: () => done, mark_all_notices_read: () => done },
					fuselage: {
						observe: () =>
							Stream.callback<{ rows: NoticeRow[]; unread: number }>((queue) =>
								Effect.sync(() => {
									Queue.offerUnsafe(queue, { rows, unread: 3 });
								})
							)
					},
					t,
					on_navigate: () => {}
				},
				{ width: 48 }
			);
			await page.getByTestId('notification-bell').click();
			const list = required(document.querySelector<HTMLElement>('[data-slot="popover-content"]'));
			await expect.poll(() => list.querySelectorAll('[data-notice]').length).toBeGreaterThan(0);
			await Promise.all(list.getAnimations().map((animation) => animation.finished));
			for (const toggle of all(list, '[data-notice-toggle]')) toggle.click();
			await tick();
			expect(misrendered(list)).toEqual([]);
			expect(box(list).width).toBeLessThanOrEqual(Math.min(width, 544));
			expect(wider(list, '*', list)).toEqual([]);
			expect(taller(list, '[data-notice]', 140)).toEqual([]);
			expect(sideways(list)).toEqual([]);
		});

for (const width of WIDTHS)
	for (const value of SHOWN)
		it(`an instance's facts keep label and value side by side for ${label(value)} (${width}px)`, async () => {
			const target = await show(
				width,
				Facts,
				{
					facts: [
						['webhook_url', value],
						['inviteUrl', value],
						['address', value],
						// a fact the shell has no label for shows under the provider's own key, an identifier
						['customKey', value],
						['guilds', [{ name: value }, value]]
					],
					t
				},
				{ width: 420 }
			);
			expect(misrendered(target)).toEqual([]);
			expect(wider(target, '*', target)).toEqual([]);
			// a long key never takes the value's column
			expect(
				all(target, '[data-fact]')
					.filter((fact) => box(fact).width < 120)
					.map((fact) => fact.dataset['fact']?.slice(0, 16))
			).toEqual([]);
		});

// ── a held update's card ──
for (const width of WIDTHS)
	for (const value of SHOWN)
		it(`a held update's card keeps its summary and controls in the card for ${label(value)} (${width}px)`, async () => {
			const studio: StudioView = {
				commit: 'head',
				files: {},
				changes: [],
				manifest: { status: 'unbuilt' },
				log: [],
				preview: null,
				releases: [],
				builds: [
					{
						commit: 'head',
						message: value,
						at: '2026-11-06T00:00:00Z',
						status: 'built',
						deployed: false,
						live: false,
						lines: 0,
						diagnostics: 0
					}
				],
				change_sets: [
					{
						id: '1',
						title: value,
						state: 'open',
						opened_by: 'ana',
						contributors: ['ana'],
						branch: 'change/1',
						base: 'base',
						head: 'head',
						commits: [value],
						behind: 0,
						preview: null,
						log: [],
						created_at: '2026-11-06T00:00:00Z',
						updated_at: '2026-11-06T00:00:00Z'
					}
				],
				approvals: [
					{
						id: 'ask',
						op: { op: 'change.merge', id: '1' },
						requestor: 'ana',
						conversation: 'talk',
						at: '2026-11-06T00:00:00Z',
						head: 'head',
						destructive: [value]
					}
				]
			};
			const target = await show(
				width,
				StudioApproval,
				{
					t,
					studio,
					step: step(
						'merge',
						{
							behavior: {},
							name: 'workspace_merge',
							failed: false,
							approval: 'ask',
							studio: 'merge',
							args: JSON.stringify({ summary: `${value} ${value}` })
						},
						{ state: 'confirm', tag: 'confirm' }
					),
					api: {
						...shell_api(async () => Response.json({ value: null })),
						studio_run: () =>
							Effect.fail(new ShellError({ status: 409, code: 'refused', message: value }))
					}
				},
				{ width: 420 }
			);
			for (const details of all<HTMLDetailsElement>(target, 'details')) details.open = true;
			await page.getByRole('button', { name: 'Merge', exact: true }).click();
			await expect.poll(() => target.querySelector('p[role="alert"]')).not.toBeNull();
			expect(misrendered(target)).toEqual([]);
			expect(sideways(target)).toEqual([]);
			expect(taller(target, 'button', 44)).toEqual([]);
		});

// ── the agent panel: transcript, composer, session rail ──
const said = (id: string, seq: number, text: string, more: Partial<AgentRow> = {}): AgentRow => ({
	id,
	seq,
	role: 'user',
	text,
	state: null,
	tag: null,
	at: new Date(Date.now() - 60_000).toISOString(),
	...more
});
const markdown = (value: string) => {
	const line = value.replaceAll('\n', ' ');
	return `${value}\n\n# ${line}\n\n- ${line}\n\n\`${line}\`\n\n\`\`\`\n${value}\n\`\`\`\n\n[${line}](https://example.com/${encodeURIComponent(line)})\n\n| a | ${line} |\n| --- | --- |\n| ${line} | ${line} |`;
};
const conversationOf = (value: string) => {
	const conversation: AgentConversation = {
		id: 'talk',
		title: value,
		at: new Date().toISOString(),
		status: 'idle',
		model: 'default',
		plan: { revision: 3, body: `# ${value}\n\n${value}`, status: 'active' },
		envoy: null,
		integration: null,
		kind: null,
		thread: null,
		peer: null
	};
	const rows: AgentRow[] = [
		said('prompt', 1, value, {
			files: [{ id: 'input', name: `${value}.pdf`, mime: 'application/pdf' }]
		}),
		...steps(value)
			.slice(0, 4)
			.map((row, index) => ({ ...row, seq: index + 2 })),
		said('spawn', 7, '', {
			role: 'tool',
			tool: {
				behavior: {},
				name: 'task',
				failed: false,
				child: 'kid',
				ms: 20,
				args: JSON.stringify({ description: value, prompt: value, subagent_type: 'general' })
			}
		}),
		said('reply', 8, markdown(value), {
			role: 'assistant',
			tag: 'reply',
			detail: value,
			receipts: [{ outcome: 'committed', callable: 'orders.update', records: [] }]
		}),
		said('again', 9, value),
		said('ask', 10, '', {
			role: 'assistant',
			question: {
				question: value,
				items: [{ prompt: value, kind: 'single', options: [value, `${value} 2`] }]
			}
		}),
		said('hold', 11, '', {
			role: 'tool',
			state: 'confirm',
			tag: 'confirm',
			call: { name: 'send', input: { to: value, body: { text: value } } }
		}),
		said('hold-act', 12, '', {
			role: 'tool',
			state: 'confirm',
			tag: 'confirm',
			call: {
				name: 'act',
				input: { acts: { 'orders.update': { id: value, name: value, lines: [{ note: value }] } } }
			}
		}),
		said('summary', 13, value, {
			role: 'system',
			tag: 'compact',
			compact: { cutoff: 1, keep: [], origin: 'manual' }
		}),
		said('queued', 14, value, { state: 'queued' }),
		// the question still waiting: its form
		said('ask-now', 15, '', {
			role: 'assistant',
			question: {
				question: value,
				items: [{ prompt: value, kind: 'single', options: [value, `${value} 2`] }]
			}
		})
	];
	const kid: AgentRow[] = [
		said('kid-task', 1, value),
		{ ...required(steps(value)[2]), seq: 2 },
		said('kid-answer', 3, markdown(value), { role: 'assistant', tag: 'reply' })
	];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		if (new URL(request.url).pathname.endsWith('/models'))
			return Response.json({
				value: { models: [{ id: 'default', label: value }], default: 'default', mcp: [] }
			});
		const { reads } = Schema.decodeUnknownSync(QBody)(await request.json());
		const read = reads[0];
		if (read?.m === 'conversations')
			return Response.json({
				answers: [
					{
						rows:
							read.a.length === 0
								? [conversation, { ...conversation, id: 'other', plan: null }]
								: []
					}
				]
			});
		return read?.a[0] === 'talk'
			? Response.json({
					answers: [
						{
							rows,
							access: 'writable',
							inputs: [{ id: 'input', name: `${value}.pdf`, mime: 'application/pdf' }],
							outputs: [{ id: 'output', name: `${value}.md`, mime: 'text/markdown' }]
						}
					]
				})
			: Response.json({ answers: [{ rows: kid, status: 'running', access: 'writable' }] });
	};
	return fetch;
};
const settled = async (root: HTMLElement) => {
	await tick();
	await Promise.allSettled(
		root
			.getAnimations({ subtree: true })
			.filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
			.map((animation) => animation.finished)
	);
};
/** The panes of the panel that scroll sideways by design: a table, code, a diff, structured data. */
const PANES = '[data-read-table], [data-step-pane], .cm-editor, pre, table, [data-structured-data]';

for (const width of WIDTHS)
	for (const value of SHOWN)
		it(`the agent panel keeps its transcript, composer and rail in their places for ${label(value)} (${width}px)`, async () => {
			await page.viewport(width, 900);
			sessionStorage.clear();
			const target = document.createElement('div');
			// the panel bleeds into its host's gutter
			target.style.cssText = 'height:100dvh;padding:16px;box-sizing:border-box';
			document.body.replaceChildren(target);
			const runtime = ManagedRuntime.make(Layer.empty);
			const dispose = mount_edge(runtime);
			const fetch = conversationOf(value);
			const scope = Effect.runSync(Scope.make());
			const client = await runtime.runPromise(
				create_fuselage({
					actor: null,
					policies: [],
					operation_outputs: { automations: {} },
					locale: 'en',
					base: location.origin,
					fetch,
					live: 'snapshot'
				}).pipe(Effect.provideService(Scope.Scope, scope))
			);
			const records = view_client(client, { models: {}, queries: {} }, {});
			const view = mount(Agent, {
				target,
				props: {
					ctx,
					t,
					envoys: {},
					api: shell_api(fetch, { base: location.origin }),
					fuselage: client,
					read: (request: Parameters<FinderRead>[0]) => records.query(request),
					request: { conversation: 'talk' }
				}
			});
			close = async () => {
				await unmount(view);
				await runtime.runPromise(Scope.close(scope, Exit.void));
				await dispose();
			};
			await expect
				.element(page.getByRole('textbox', { name: 'Message', exact: true }))
				.toBeVisible();
			await expect
				.poll(() => target.querySelectorAll('[data-role="assistant"]').length)
				.toBeGreaterThan(0);
			await document.fonts.ready;
			await settled(target);
			const transcript = required(target.querySelector<HTMLElement>('[data-agent-transcript]'));
			const check = () => {
				expect(misrendered(target)).toEqual([]);
				expect(sideways(target, PANES)).toEqual([]);
				expect(wider(transcript, '[data-role]', transcript)).toEqual([]);
				// the head is one line of controls, whatever the conversation is called
				expect(box(required(target.querySelector('[data-agent-head]'))).height).toBeLessThanOrEqual(
					56
				);
			};
			check();
			// every step group and disclosure open
			for (const details of all<HTMLDetailsElement>(transcript, 'details')) details.open = true;
			await settled(target);
			check();
			// a long draft grows the composer to its cap, then scrolls inside it
			await page
				.getByRole('textbox', { name: 'Message', exact: true })
				.fill(`${value}\n`.repeat(30));
			await settled(target);
			const composer = required(target.querySelector<HTMLElement>('[data-agent-composer]'));
			expect(box(composer).height).toBeLessThanOrEqual(600);
			check();
			// the session rail: its fixed width, its sub-agent's task and answer inside it
			required(target.querySelector<HTMLButtonElement>('[data-rail-toggle]')).click();
			await expect.poll(() => target.querySelector('[data-subagent]')).not.toBeNull();
			await settled(target);
			const rail = required(target.querySelector<HTMLElement>('[data-agent-rail]'));
			expect(box(rail).width).toBeLessThanOrEqual(Math.min(width, 23 * 16) + 1);
			expect(misrendered(rail)).toEqual([]);
			expect(sideways(rail, PANES)).toEqual([]);
			required(rail.querySelector<HTMLButtonElement>('[data-subagent] button')).click();
			await expect.poll(() => rail.querySelector('[data-subagent-answer]')).not.toBeNull();
			await settled(target);
			for (const details of all<HTMLDetailsElement>(rail, 'details')) details.open = true;
			await settled(target);
			expect(box(rail).width).toBeLessThanOrEqual(Math.min(width, 30 * 16) + 1);
			expect(misrendered(rail)).toEqual([]);
			expect(sideways(rail, PANES)).toEqual([]);
		});

// ── an integration's setup and its card ──
const instanceStatus = (value: string, state: InstanceStatus['state']): InstanceStatus => ({
	instance: 'erp',
	integration: 'erp',
	driver: 'http',
	state,
	stored: state !== 'unpaired',
	account: value,
	detail: value,
	error: value,
	about: { webhook_url: value, address: value, botName: value, guilds: [{ name: value }] },
	test: { to: { name: 'to', label: 'Send to', hint: value } },
	providers: [
		{
			id: 'http',
			label: 'HTTP',
			description: value,
			setup: {
				kind: 'form',
				steps: [{ text: value, href: 'https://example.com', copy: 'webhook_url' }],
				fields: [
					{ name: 'key', label: 'API key', secret: true, hint: value },
					{ name: 'region', label: 'Region', options: [{ value: 'a', label: value }] }
				]
			}
		}
	]
});
for (const width of WIDTHS)
	for (const value of SHOWN)
		for (const state of ['unpaired', 'connected', 'error', 'connecting'] as const)
			it(`a ${state} instance's setup keeps what its provider says in its place for ${label(value)} (${width}px)`, async () => {
				const target = await show(
					width,
					Setup,
					{
						instance: 'erp',
						status: instanceStatus(value, state),
						error: value,
						pair: () => Effect.void,
						import_start: () => Effect.succeed(true),
						unpair: () => Effect.void,
						test: () => Effect.void,
						busy: false,
						t,
						locale: 'en'
					},
					{ width: 480 }
				);
				await settled(target);
				expect(misrendered(target)).toEqual([]);
				expect(sideways(target)).toEqual([]);
				expect(
					all(target, 'button')
						.filter((button) => box(button).width < 16 || box(button).height > 48)
						.map(
							(button) =>
								`${button.outerHTML.slice(0, 120)} ${Math.round(box(button).width)}x${Math.round(box(button).height)}`
						)
				).toEqual([]);
			});

for (const width of WIDTHS)
	for (const value of SHOWN)
		for (const state of ['connected', 'error'] as const)
			it(`a ${state} connection's card keeps its size and its panel in the card for ${label(value)} (${width}px)`, async () => {
				const status = instanceStatus(value, state);
				const target = await show(
					width,
					IntegrationCard,
					{
						driver: 'http',
						name: value,
						description: value,
						providers: status.providers ?? [],
						instance: {
							id: 'erp',
							status: {
								state,
								account: value,
								error: value,
								detail: value,
								health: { state: 'attention', message: value },
								failing: { 'orders.sync.erp': '2026-12-01T00:00:00.000Z' }
							}
						},
						client: () => ({
							...integration_client('erp'),
							status: () => Effect.succeed(status),
							watch: () => Stream.never
						}),
						on_delete: () => Effect.void,
						details: createRawSnippet(() => ({ render: () => `<p class="truncate">details</p>` })),
						delivery: {
							sent: 1,
							pending: 0,
							retrying: 0,
							failed: 1,
							skipped: 0,
							nextRetry: null,
							lastError: value
						},
						t
					},
					{ width: 360 }
				);
				const card = required(target.querySelector<HTMLElement>('[data-connector]'));
				await expect.poll(() => card.dataset['connectorPhase']).toBe(state);
				await settled(target);
				expect(misrendered(target)).toEqual([]);
				expect(sideways(target)).toEqual([]);
				// a card in a grid of cards: its name, account, description, error and health line are clamped
				expect(box(card).height).toBeLessThanOrEqual(260);
				if (state === 'connected') {
					// its health details hold the sync's error and the last send error in their place
					required(card.querySelector<HTMLButtonElement>('[data-connection-health]')).click();
					await expect
						.poll(() => document.querySelector('[data-connection-health-details]'))
						.not.toBeNull();
					const details = required(
						document.querySelector<HTMLElement>('[data-connection-health-details]')
					);
					await settled(target);
					expect(misrendered(details)).toEqual([]);
					expect(sideways(details)).toEqual([]);
					document.body.dispatchEvent(
						new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
					);
				}
				required(card.querySelector<HTMLButtonElement>('[data-manage]')).click();
				await expect.poll(() => card.querySelector('[data-connector-panel]')).not.toBeNull();
				await settled(target);
				expect(misrendered(target)).toEqual([]);
				expect(sideways(target)).toEqual([]);
			});

// ── the audit trail ──
const audited = (id: string, value: string, more: Partial<AuditLine> = {}): AuditLine => ({
	id,
	operation_id: value,
	at: '2026-11-13T00:00:00Z',
	category: 'write',
	action: 'orders.update',
	status: 'committed',
	actor: { kind: 'member', id: 'u1', label: value },
	model: 'orders',
	record: value,
	revision: 2,
	invocation: null,
	transaction: null,
	run: null,
	approval: null,
	recorded_at: '2026-11-13T00:00:00Z',
	payload_bytes: 0,
	...more
});
for (const width of WIDTHS)
	for (const value of SHOWN)
		it(`the audit trail keeps one line a row and its detail in the sheet for ${label(value)} (${width}px)`, async () => {
			await page.viewport(width, 900);
			Object.defineProperty(window, 'fuselage_live_mode', {
				value: 'snapshot',
				configurable: true
			});
			const runtime = ManagedRuntime.make(Layer.empty),
				dispose = mount_edge(runtime);
			const scope = Effect.runSync(Scope.make());
			const fuselage = await runtime.runPromise(
				shell_fuselage(
					{
						workspace: { name: value, locale: 'en', tz: 'UTC' },
						actor: null,
						policies: [],
						name: null,
						admin: true,
						preview: null,
						nav: [],
						kiosks: [],
						startable: [],
						envoys: {},
						search: [],
						contract: 'fixture',
						push: null,
						visitor: null,
						automations: {},
						read_catalog: { models: {}, queries: {} },
						operation_outputs: { automations: {} },
						surfaces: { inbox: true, runs: true, settings: true, agent: false, studio: false },
						catalog: {
							orders: { record_label: 'record.id', label: ['id'], fields: { id: { kind: 'text' } } }
						}
					},
					{
						messages: { 'models.orders.label': value, 'models.orders.singular': value },
						fetch: async () => Response.json({ answers: [{}] }),
						open_stream: () => ({ onmessage: null, onerror: null, close() {} })
					}
				).pipe(Effect.provideService(Scope.Scope, scope))
			);
			const rows = [
				audited('e1', value),
				audited('e2', value, { action: value, model: null, record: null, revision: null }),
				audited('e3', value, {
					action: 'orders.update, lines.create',
					actor: { kind: 'system', id: value, label: null }
				})
			];
			const target = document.createElement('div');
			target.style.cssText = 'height:100dvh;display:flex;flex-direction:column';
			document.body.replaceChildren(target);
			const native = shell_api(async () => Response.json({ value: [] }));
			const view = mount(ShellView, {
				target,
				props: {
					api: {
						...native,
						settings: () => Effect.never,
						audit: {
							list: () => Effect.succeed({ rows, next: null }),
							get: () =>
								Effect.succeed({
									...required(rows[0]),
									payload: { [value]: value, before: { name: value }, after: { name: `${value}!` } }
								})
						}
					},
					fuselage,
					t: (key: string) => (key.startsWith('models.orders') ? value : key),
					view: 'audit' as const
				}
			});
			close = async () => {
				await unmount(view);
				await runtime.runPromise(Scope.close(scope, Exit.void));
				await dispose();
				Reflect.deleteProperty(window, 'fuselage_live_mode');
			};
			const row = () => target.querySelector<HTMLElement>('tbody tr, [data-row-card]');
			await expect.poll(row).not.toBeNull();
			await settled(target);
			expect(misrendered(target)).toEqual([]);
			expect(taller(target, 'tbody tr', 64)).toEqual([]);
			// a phone's card names its event in a few lines, never a screen of them
			expect(taller(target, '[data-row-card]', 260)).toEqual([]);
			await userEvent.click(required(row()).querySelector('td:nth-child(2)') ?? required(row()));
			await expect.poll(() => document.querySelector('[data-audit-raw]')).not.toBeNull();
			const sheet = required(document.querySelector<HTMLElement>('[role="dialog"]'));
			required(sheet.querySelector<HTMLDetailsElement>('[data-audit-raw]')).open = true;
			await settled(sheet);
			expect(sheetFaults(sheet)).toEqual([]);
			expect(
				sideways(
					sheet,
					'[data-detail-structured], [aria-label="Full event payload"], [data-structured-data]'
				)
			).toEqual([]);
		});

// ── the walkthrough ──
for (const width of WIDTHS)
	for (const value of SHOWN)
		for (const outcome of ['workaround', 'missing'] as const)
			it(`a walkthrough's panel keeps a ${outcome} plan inside it for ${label(value)} (${width}px)`, async () => {
				await page.viewport(width, 780);
				const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
				const container = document.createElement('div');
				const button = document.createElement('button');
				button.textContent = 'Open menu';
				button.style.cssText = 'position:fixed;left:100px;top:80px;width:120px;height:48px';
				document.body.replaceChildren(container, button);
				const remove = tourAnchor('more')(button);
				const view = mount(Tour, {
					target: container,
					props: {
						locale: 'en',
						path: '/',
						sync: 'live' as const,
						t,
						present: () => {},
						admin: true,
						on_build: () => {},
						on_feedback: null,
						api: {
							...shell_api(async () => Response.json(null)),
							tourPlan: () =>
								Effect.succeed(
									outcome === 'missing'
										? { outcome, message: value }
										: {
												outcome,
												note: value,
												session: 'test',
												checks: [{ id: 'more', sidebar: true }],
												// a caption is ui's Timeline title: that primitive's own hostile test holds its wrapping
												steps: [
													{ id: 'more', caption: value.slice(0, 24) },
													{ id: 'link:organization', caption: value.slice(0, 24) }
												]
											}
								),
							tourMove: (move: typeof TourMove.Type) =>
								Effect.succeed({
									index: 0,
									revision: move.direction === 'check' ? move.revision : move.revision + 1,
									target: { id: 'more', label: value }
								})
						}
					}
				});
				close = async () => {
					await unmount(view);
					remove?.();
					await dispose();
				};
				view.start();
				await page
					.getByRole('textbox', { name: 'What would you like to do?' })
					.fill(value.replaceAll('\n', ' '));
				await page.getByRole('button', { name: 'Plan' }).click();
				const panel = required(document.querySelector<HTMLElement>('[data-tour-overlay] .panel'));
				const inside = () => {
					expect(misrendered(panel)).toEqual([]);
					expect(sideways(panel)).toEqual([]);
					expect(box(panel).right).toBeLessThanOrEqual(width);
					expect(box(panel).left).toBeGreaterThanOrEqual(0);
					expect(box(panel).bottom).toBeLessThanOrEqual(780);
				};
				if (outcome === 'missing') {
					await expect.poll(() => panel.querySelector('[data-tour-outcome]')).not.toBeNull();
					await settled(panel);
					inside();
					return;
				}
				await expect.element(page.getByRole('button', { name: 'Start' })).toBeVisible();
				await settled(panel);
				inside();
				await page.getByRole('button', { name: 'Start' }).click();
				await expect.element(page.getByText('Step 1 of 2')).toBeVisible();
				await settled(panel);
				inside();
			});
