// The command center and approvals name automations, run states and causes, audit operations and record kinds in
// words from the manifest and catalog, never by their handles.
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import { Effect, Exit, Layer, ManagedRuntime, Scope } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { mount, unmount } from 'svelte';
import { page } from 'vitest/browser';
import ShellView from './support/shell-view.svelte';
import type { AuditLine } from '../src/decl/workspace-client.ts';
import type { Json } from '../src/decl/values.ts';
import { shell_api, shell_fuselage } from '../src/shell/runtime.ts';
import './support/shell.css';

const nativeApi = shell_api(async () => Response.json({ value: [] }));
/** The workspace catalog: the shell's `t` and the page client both read it. */
const MESSAGES: Readonly<Record<string, string>> = {
	'models.orders.label': 'Sales orders',
	'models.orders.singular': 'Sales order',
	'approvals.manager_review': 'Commercial manager review'
};
const t = (key: string) => MESSAGES[key] ?? key;
let close: (() => Promise<void>) | undefined;
beforeEach(async () => {
	Object.defineProperty(window, 'fuselage_live_mode', { value: 'snapshot', configurable: true });
	// the views' tables, not their phone cards
	await page.viewport(1200, 900);
});
afterEach(async () => {
	await close?.();
	close = undefined;
	Reflect.deleteProperty(window, 'fuselage_live_mode');
});

/** Mounts one shell view whose every read answers `answer`, in a workspace of time zone `tz`. */
async function show(
	view: 'runs' | 'audit' | 'inbox',
	answer: Json,
	api: Partial<Pick<typeof nativeApi, 'audit' | 'settings'>> = {},
	on_request?: (id: string | null) => void,
	tz = 'UTC'
) {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const fuselage = await runtime.runPromise(
		shell_fuselage(
			{
				workspace: { name: 'Fixture', locale: 'en', tz },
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
				messages: MESSAGES,
				fetch: async () => Response.json({ answers: [answer] }),
				open_stream: () => ({ onmessage: null, onerror: null, close() {} })
			}
		).pipe(Effect.provideService(Scope.Scope, scope))
	);
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const mounted = mount(ShellView, {
		target,
		props: {
			api: { ...nativeApi, ...api },
			fuselage,
			t,
			view,
			...(on_request === undefined ? {} : { on_request })
		}
	});
	close = async () => {
		await unmount(mounted);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	};
	return target;
}
const cells = (target: HTMLElement) =>
	[...target.querySelectorAll('tbody td')].map(
		(cell) => cell.textContent?.replace(/\s+/g, ' ').trim() ?? ''
	);

it('the queue names an automation, its state and its cause in words', async () => {
	const target = await show('runs', {
		rows: [
			{
				id: 'run-1',
				automation: 'source_health',
				cause: 'cron',
				trigger: { kind: 'system', cause: 'cron', zone: 'UTC', at: '2026-11-13T00:00:00Z' },
				status: 'succeeded',
				due_at: '2026-11-13T00:00:00Z',
				alive_at: '2026-11-13T00:00:01Z',
				finished_at: '2026-11-13T00:00:02Z',
				progress: null,
				detail: 'brief',
				error: null,
				attempt_count: 1
			}
		],
		next: null
	});
	await expect.element(page.getByText('Source health', { exact: true }).first()).toBeVisible();
	const shown = cells(target);
	expect(shown).toContain('Succeeded');
	expect(shown).toContain('Cron');
	expect(shown).toContain('System · Cron');
	for (const raw of ['source_health', 'succeeded', 'cron']) expect(shown).not.toContain(raw);
});

it('an audited write is named after its writes, in the catalog’s words', async () => {
	const event = (id: string, more: Partial<AuditLine>): AuditLine => ({
		id,
		operation_id: 'op-1',
		at: '2026-11-13T00:00:00Z',
		category: 'write',
		action: 'orders.update',
		status: 'committed',
		actor: { kind: 'member', id: 'u1', label: 'Ada' },
		model: null,
		record: null,
		revision: null,
		invocation: null,
		transaction: null,
		run: null,
		approval: null,
		recorded_at: '2026-11-13T00:00:00Z',
		payload_bytes: 0,
		...more
	});
	const target = await show(
		'audit',
		{},
		{
			settings: () => Effect.never,
			audit: {
				list: () =>
					Effect.succeed({
						rows: [
							event('e1', {}),
							event('e2', { model: 'orders', record: 'o1', revision: 2 }),
							event('e3', { action: 'orders.update, lines.create' })
						],
						next: null
					}),
				get: () => Effect.never
			}
		}
	);
	await expect
		.element(page.getByText('Updated Sales orders', { exact: true }).first())
		.toBeVisible();
	const rows = [...target.querySelectorAll('tbody tr')].map(
		(row) => row.textContent?.replace(/\s+/g, ' ') ?? ''
	);
	expect(rows.some((row) => row.includes('orders.update'))).toBe(false);
	await expect
		.element(page.getByText('Updated Sales orders, Created Lines', { exact: true }).first())
		.toBeVisible();
	expect(rows.every((row) => row.includes('Sales orders'))).toBe(true);
	// the Who column names the person from the event's label while the directory has not answered
	expect(rows.every((row) => row.includes('Ada'))).toBe(true);
});

it('the approvals table heads its record kind in words and shows the model’s label', async () => {
	const target = await show('inbox', {
		rows: [],
		unread: 0,
		requests: [
			{
				id: 'r1',
				model: 'orders',
				record: 'o1',
				action: 'update',
				rows: 1,
				requester: 'member:u1',
				revision: 1,
				step: 0,
				at: '2026-11-13T00:00:00Z',
				by: 'Ada',
				label: 'TR-1',
				status: 'Pending',
				steps: [{ name: 'approvals.manager_review', teams: ['commercial_managers'], users: [] }],
				mine: false,
				canDecide: true,
				canSupersede: false,
				moves: []
			}
		]
	});
	await expect.element(page.getByText('TR-1', { exact: true }).first()).toBeVisible();
	const heads = [...target.querySelectorAll('thead th')].map((th) => th.textContent?.trim() ?? '');
	expect(heads).not.toContain('Model');
	expect(heads).toContain('Record type');
	expect(cells(target)).toContain('Sales orders');
	expect(cells(target).some((c) => c.includes('Commercial manager review'))).toBe(true);
	expect(cells(target).some((c) => c.includes('approvals.manager_review'))).toBe(false);
});

it('the approvals inbox keeps open requests under Ongoing and decided ones under Completed', async () => {
	const request = (id: string, label: string, status: 'Pending' | 'Approved') => ({
		id,
		model: 'orders',
		record: id,
		action: 'update',
		rows: 1,
		requester: 'member:u1',
		revision: 1,
		step: 0,
		at: '2026-11-13T00:00:00Z',
		by: 'Ada',
		label,
		status,
		steps: [{ name: 'Commercial review', teams: ['commercial_managers'], users: [] }],
		mine: false,
		canDecide: status === 'Pending',
		canSupersede: false,
		moves: []
	});
	const target = await show('inbox', {
		rows: [],
		unread: 0,
		requests: [request('r1', 'TR-1', 'Pending'), request('r2', 'TR-2', 'Approved')]
	});
	const heads = () =>
		[...target.querySelectorAll('thead th')].map((th) => th.textContent?.trim() ?? '');
	await expect.element(page.getByText('TR-1', { exact: true }).first()).toBeVisible();
	expect(cells(target)).not.toContain('TR-2');
	expect(heads()).toContain('Actions');
	await page.getByRole('tab', { name: 'Completed' }).click();
	await expect.element(page.getByText('TR-2', { exact: true }).first()).toBeVisible();
	// the list left fades out as this one comes
	await expect.poll(() => cells(target)).not.toContain('TR-1');
	expect(cells(target)).toContain('Approved');
	// a closed request takes no decision
	expect(heads()).not.toContain('Actions');
});

it('a request holding many rows is listed as its verb and count, and opens as itself', async () => {
	const opened: (string | null)[] = [];
	const target = await show(
		'inbox',
		{
			rows: [],
			unread: 0,
			requests: [
				{
					id: 'r2',
					model: 'orders',
					record: 'o1',
					action: 'import',
					rows: 60,
					requester: 'member:u1',
					revision: 1,
					step: 0,
					at: '2026-11-13T00:00:00Z',
					by: 'Ada',
					label: 'TR-1',
					status: 'Pending',
					steps: [{ name: 'Commercial review', teams: ['commercial_managers'], users: [] }],
					mine: false,
					canDecide: true,
					canSupersede: false,
					moves: []
				}
			]
		},
		{},
		(id) => opened.push(id)
	);
	await expect
		.element(page.getByText('Import · 60 Sales orders', { exact: true }).first())
		.toBeVisible();
	expect(cells(target)).not.toContain('TR-1');
	await page.getByText('Import · 60 Sales orders', { exact: true }).first().click();
	expect(opened).toEqual(['r2']);
});

it('a multi-row request with a subject summary shows who it is for alongside its verb and count', async () => {
	await show('inbox', {
		rows: [],
		unread: 0,
		requests: [
			{
				id: 'r3',
				model: 'orders',
				record: 'o1',
				action: 'import',
				rows: 30,
				requester: 'member:u1',
				revision: 1,
				step: 0,
				at: '2026-11-13T00:00:00Z',
				by: 'Ada',
				label: null,
				summary: 'Ahmad, Siti',
				status: 'Pending',
				steps: [{ name: 'Commercial review', teams: ['commercial_managers'], users: [] }],
				mine: false,
				canDecide: true,
				canSupersede: false,
				moves: []
			}
		]
	});
	await expect
		.element(page.getByText('Import · 30 Sales orders · Ahmad, Siti', { exact: true }).first())
		.toBeVisible();
});

it('the approvals table dates a request in the workspace’s time zone, not the browser’s', async () => {
	// near midnight UTC; the two zones are 25 hours apart, so one of them dates it differently from the browser
	const at = '2026-12-08T23:59:00Z';
	const day = (timeZone?: string) =>
		new Date(at).toLocaleDateString('en', {
			dateStyle: 'medium',
			...(timeZone === undefined ? {} : { timeZone })
		});
	const tz = day('Pacific/Kiritimati') === day() ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati';
	const target = await show(
		'inbox',
		{
			rows: [],
			unread: 0,
			requests: [
				{
					id: 'r1',
					model: 'orders',
					record: 'o1',
					action: 'update',
					rows: 1,
					requester: 'member:u1',
					revision: 1,
					step: 0,
					at,
					by: 'Ada',
					label: 'TR-1',
					status: 'Pending',
					steps: [{ name: 'Commercial review', teams: ['commercial_managers'], users: [] }],
					mine: false,
					canDecide: true,
					canSupersede: false,
					moves: []
				}
			]
		},
		{},
		undefined,
		tz
	);
	await expect.element(page.getByText('TR-1', { exact: true }).first()).toBeVisible();
	expect(day(tz)).not.toBe(day());
	expect(cells(target).filter((cell) => cell.startsWith(day(tz)))).toHaveLength(1);
});
