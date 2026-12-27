import { expect, it, vi } from '@effect/vitest';
import { Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { page, userEvent } from 'vitest/browser';
import { mount, unmount, type ComponentProps } from 'svelte';
import Bulletin from '../src/shell/bulletin/Bulletin.svelte';
import type { ThreadSummary } from '../src/protocol/bulletin.ts';
import './support/shell.css';

const config = {
	enabled: false,
	triggers: { feedback: true, failures: true },
	policies: [],
	monthly_limit: 10,
	task_limit: 1
};
const view = null;
type Props = ComponentProps<typeof Bulletin>;
const withMount = async (
	run: (mounted: { update: (props: Partial<Props>) => void }) => Promise<void>,
	overrides: Partial<Props>,
	answer: (url: string) => unknown
) => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	vi.stubGlobal('EventSource', undefined);
	await page.viewport(1200, 800);
	const target = document.body.appendChild(document.createElement('div'));
	target.style.height = '700px';
	const props: Props = {
		t: (key: string) => key,
		admin: true,
		hosted: true,
		path: '',
		onNavigate: () => {},
		onConversation: null,
		fetcher: async (input: RequestInfo | URL) => {
			const url = String(input);
			return Response.json(
				url.endsWith('/__fuselage/q') || url.endsWith('/__fuselage/act')
					? answer(url)
					: { value: answer(url) }
			);
		},
		...overrides
	};
	let component = mount(Bulletin, { target, props });
	try {
		await run({
			update: (next) => {
				void unmount(component);
				component = mount(Bulletin, { target, props: { ...props, ...next } });
			}
		});
	} finally {
		await unmount(component);
		target.remove();
		await dispose();
		vi.unstubAllGlobals();
	}
};

it('lets administrators reply, mark an item done or explicitly assign it to Norbius', async () => {
	const moved: string[] = [],
		posted: string[] = [];
	const task: ThreadSummary = {
		id: 'one',
		kind: 'request',
		origin: 'ticket',
		status: 'open',
		title: 'Please add Ann to the workspace',
		route: null,
		seen: 1,
		report_count: 1,
		reporters: 1,
		updated_at: '2030-01-01T00:00:00.000Z',
		last: null,
		held: null,
		change_id: null,
		conversation: null
	};
	const at = (path: string): Partial<Props> => ({
		path,
		onNavigate: (href: string) => void moved.push(href)
	});
	await withMount(
		async (mounted) => {
			await expect.element(page.getByRole('region', { name: 'Needs you' })).toBeVisible();
			await page.getByText(task.title).click();
			mounted.update(at('one'));
			// what is written below answers whoever asked; no agent is there to steer or assign
			await expect.element(page.getByRole('button', { name: 'Send reply' })).toBeVisible();
			await expect
				.element(page.getByRole('button', { name: 'Steer agent' }))
				.not.toBeInTheDocument();
			await expect
				.element(page.getByRole('button', { name: 'Assign to agent' }))
				.not.toBeInTheDocument();
			await expect.element(page.getByRole('button', { name: 'Assign to Norbius' })).toBeVisible();
			await expect.element(page.getByText('Make it an admin task')).not.toBeInTheDocument();
			expect(posted).toEqual([]);
			// Mark as done sits in the sheet footer alongside Send reply
			await page.getByRole('button', { name: 'Mark as done' }).click();
			await expect.poll(() => posted.at(-1)).toMatch(/\/ext\/improvements\/one\/done$/);
			// Continue with Norbius starts System Norbius in-place on this card (no redirect, no popup panel)
			await page.getByRole('button', { name: 'Assign to Norbius' }).click();
			await expect.poll(() => posted.at(-1)).toMatch(/\/ext\/improvements\/one\/assign$/);
			expect(moved).toEqual(['/workspace/bulletin/one']);
			await expect.element(page.getByText('Norbius is working on this…')).toBeVisible();
			// When System Norbius pauses for human approval on a tenant write/setting, the approval card renders in-place
			await expect.element(page.getByText('Allow Norbius to do this?')).not.toBeInTheDocument();
		},
		at(''),
		(url) => {
			if (url.endsWith('/done') || url.endsWith('/assign')) posted.push(url);
			if (url.endsWith('/assign'))
				return {
					thread: { ...task, status: 'working', conversation: 'conv-task-1' },
					reports: [],
					timeline: []
				};
			if (url.endsWith('/__fuselage/q')) return { answers: [{ rows: [] }] };
			return /\/ext\/improvements\/one/.test(url)
				? { thread: task, reports: [], timeline: [] }
				: url.endsWith('/ext/improvements')
					? {
							threads: [task],
							config: config,
							active_count: 0,
							max_open: 3,
							monthly_spent: 0,
							policies: []
						}
					: view;
		}
	);
});

it('renders and settles pending tenant-write confirmation cards in-place inside ImprovementSheet', async () => {
	const confirmed: string[] = [];
	const blockedThread = {
		id: 'imp-confirm',
		kind: 'request' as const,
		origin: 'ticket' as const,
		status: 'blocked' as const,
		title: 'Please add LC Tay and Jay Tan Ju Reen',
		route: null,
		seen: 1,
		report_count: 1,
		reporters: 1,
		updated_at: '2030-01-01T01:00:00.000Z',
		last: null,
		held: 'Waiting for administrator approval on a pending write.',
		change_id: null,
		conversation: 'conv-confirm-1'
	};
	await withMount(
		async () => {
			await expect.element(page.getByText('Waiting for your approval')).not.toBeInTheDocument();
			await expect.element(page.getByText('Agent needs your answer')).not.toBeInTheDocument();
			await expect
				.element(page.getByRole('button', { name: 'Show full description' }))
				.toBeVisible();
			await page.getByRole('button', { name: 'Show full description' }).click();
			await expect.element(page.getByRole('button', { name: 'Show less' })).toBeVisible();
			await expect.element(page.getByText('Allow Norbius to do this?')).toBeVisible();
			// the panel's own card: its words for the call, and no standing permission on an administrator's task
			await expect.element(page.getByText('Invite members')).toBeVisible();
			await expect
				.element(page.getByRole('button', { name: 'Allow similar' }))
				.not.toBeInTheDocument();
			await page.getByRole('button', { name: 'Approve' }).click();
			await expect.poll(() => confirmed.at(-1)).toMatch(/\/__fuselage\/act$/);
		},
		{ admin: true, path: 'imp-confirm' },
		(url) => {
			if (url.endsWith('/__fuselage/act')) {
				confirmed.push(url);
				return { outcome: { kind: 'committed' } };
			}
			if (url.endsWith('/__fuselage/q'))
				return {
					answers: [
						{
							rows: [
								{
									id: 'msg-confirm-1',
									state: 'confirm',
									call: {
										name: 'settings',
										scope: 'task:settings:inviteMany',
										input: { op: 'inviteMany', input: { invitations: [{ email: 'lc@example.com' }] } }
									}
								}
							]
						}
					]
				};
			if (url.endsWith('/ext/improvements/imp-confirm'))
				return {
					thread: blockedThread,
					reports: [
						{
							id: 'rep-long-1',
							improvement: 'imp-confirm',
							kind: 'request',
							by: 'member@example.com',
							route: null,
							text: 'Line 1: Please add LC Tay and Jay Tan Ju Reen to the workspace.\nLine 2: Neither has an account yet.\nLine 3: They are named on the AP Tech Pantone 295C form.',
							files: [],
							created_at: '2030-01-01T00:00:00.000Z'
						}
					],
					timeline: []
				};
			if (url.endsWith('/ext/improvements'))
				return {
					threads: [blockedThread],
					config: {
						enabled: true,
						triggers: { feedback: true, failures: true },
						policies: [],
						monthly_limit: null,
						task_limit: null
					},
					active_count: 1,
					monthly_spent: 0,
					max_open: 3,
					policies: []
				};
			return view;
		}
	);
});

it('shows members only their own Bulletin tickets with two-way reply and no admin steering controls', async () => {
	const moved: string[] = [];
	const replied: string[] = [];
	const ticket = {
		id: 't1',
		kind: 'request' as const,
		status: 'answered' as const,
		title: 'Please add Jay to Sales',
		text: 'Please add Jay to Sales',
		created_at: '2030-01-01T00:00:00.000Z',
		updated_at: '2030-01-01T01:00:00.000Z',
		last_reply: {
			by: 'administrator' as const,
			text: 'What is Jay’s email address?',
			at: '2030-01-01T01:00:00.000Z'
		}
	};
	const detail = {
		ticket,
		messages: [
			{
				id: 'm1',
				at: '2030-01-01T00:00:00.000Z',
				by: 'member' as const,
				text: 'Please add Jay to Sales'
			},
			{
				id: 'm2',
				at: '2030-01-01T01:00:00.000Z',
				by: 'administrator' as const,
				text: 'What is Jay’s email address?'
			}
		]
	};
	const at = (path: string): Partial<Props> => ({
		admin: false,
		path,
		onNavigate: (href: string) => void moved.push(href)
	});
	await withMount(
		async (mounted) => {
			await expect.element(page.getByText('Please add Jay to Sales')).toBeVisible();
			await expect.element(page.getByText('Auto-fix')).not.toBeInTheDocument();
			// new request modal has no manual type picker (auto-classified on the server)
			await page.getByRole('button', { name: 'New request' }).click();
			await expect
				.element(page.getByRole('button', { name: 'Admin request' }))
				.not.toBeInTheDocument();
			await page.getByRole('button', { name: 'Cancel' }).click();
			await page.getByText('Please add Jay to Sales').click();
			expect(moved).toEqual(['/workspace/bulletin/t1']);
			mounted.update(at('t1'));
			await expect.element(page.getByText('What is Jay’s email address?')).toBeVisible();
			await expect
				.element(page.getByRole('button', { name: 'Steer agent' }))
				.not.toBeInTheDocument();
			await expect
				.element(page.getByRole('heading', { name: 'Team comments' }))
				.not.toBeInTheDocument();
			await page.getByPlaceholder('Reply to the administrators…').fill('jay@example.com');
			await page.getByRole('button', { name: 'Send reply' }).click();
			await expect.poll(() => replied.at(-1)).toMatch(/\/ext\/tickets\/t1\/reply$/);
		},
		at(''),
		(url) => {
			if (url.endsWith('/ext/tickets/t1/reply')) {
				replied.push(url);
				return {
					ticket: { ...ticket, status: 'received' },
					messages: [
						...detail.messages,
						{ id: 'm3', at: '2030-01-01T02:00:00.000Z', by: 'member', text: 'jay@example.com' }
					]
				};
			}
			if (url.endsWith('/ext/tickets/t1')) return detail;
			if (url.endsWith('/ext/tickets')) return { tickets: [ticket] };
			return view;
		}
	);
});

it('keeps internal team comments strictly separate from the Norbius conversation thread in ImprovementSheet', async () => {
	const posted: string[] = [];
	const thread = {
		id: 'imp-1',
		kind: 'failure' as const,
		origin: 'system' as const,
		status: 'working' as const,
		title: 'Integration kingdee keeps failing',
		route: null,
		seen: 14,
		report_count: 14,
		reporters: 0,
		updated_at: '2030-01-01T01:00:00.000Z',
		last: null,
		held: null,
		change_id: null,
		conversation: 'conv-1'
	};
	const timeline = [
		{
			id: 'ev-steer',
			at: '2030-01-01T00:30:00.000Z',
			actor: 'admin@example.com',
			entry: { _tag: 'Steer' as const, text: 'Check the retry timeout first', delivered: true }
		},
		{
			id: 'ev-comment-later',
			at: '2030-01-01T00:55:00.000Z',
			actor: 'lead@example.com',
			entry: { _tag: 'Comment' as const, text: 'Second comment chronologically' }
		},
		{
			id: 'ev-comment-earlier',
			at: '2030-01-01T00:45:00.000Z',
			actor: 'teammate@example.com',
			entry: { _tag: 'Comment' as const, text: 'First comment chronologically' }
		}
	];
	const detail = {
		thread,
		reports: [
			{
				id: 'rep-1',
				improvement: 'imp-1',
				kind: 'failure' as const,
				by: null,
				route: null,
				text: 'kingdee: orders.sync.kingdee: Database request failed.',
				files: [],
				created_at: '2030-01-01T00:00:00.000Z'
			}
		],
		timeline
	};
	await withMount(
		async () => {
			await expect.element(page.getByRole('tab', { name: /Team comments/ })).toBeVisible();
			const conversation = document.querySelector<HTMLElement>('[data-section="conversation"]');
			if (conversation === null) throw new Error('Expected conversation tab active');
			expect(conversation.textContent).toContain('Check the retry timeout first');
			expect(conversation.textContent).not.toContain('First comment chronologically');
			expect(document.querySelector('[data-section="comments"]')).toBeNull();

			await page
				.getByPlaceholder('Interject & steer the running agent (delivered on its next step)…')
				.fill('Inspect the SQL pool');
			await page.getByRole('button', { name: 'Interject now' }).click();
			await expect.poll(() => posted.at(-1)).toMatch(/\/ext\/improvements\/imp-1\/steer$/);

			await page.getByRole('tab', { name: /Team comments/ }).click();
			const comments = document.querySelector<HTMLElement>('[data-section="comments"]');
			if (comments === null) throw new Error('Expected comments tab active');
			expect(document.querySelector('[data-section="conversation"]')).toBeNull();
			expect(comments.textContent).not.toContain('Check the retry timeout first');
			const items = [...comments.querySelectorAll('ol > li')].map((li) => li.textContent ?? '');
			expect(items[0]).toContain('First comment chronologically');
			expect(items[1]).toContain('Second comment chronologically');

			await page
				.getByPlaceholder('Write an internal team comment…')
				.fill('Noted, tracking internally');
			await page.getByRole('button', { name: 'Add comment' }).click();
			await expect.poll(() => posted.at(-1)).toMatch(/\/ext\/improvements\/imp-1\/comment$/);
		},
		{ admin: true, path: 'imp-1' },
		(url) => {
			if (url.endsWith('/__fuselage/q')) return { answers: [{ rows: [] }] };
			if (
				url.endsWith('/ext/improvements/imp-1/comment') ||
				url.endsWith('/ext/improvements/imp-1/steer')
			) {
				posted.push(url);
				return detail;
			}
			if (url.endsWith('/ext/improvements/imp-1')) return detail;
			if (url.endsWith('/ext/improvements'))
				return {
					threads: [thread],
					config: {
						enabled: true,
						triggers: { feedback: true, failures: true },
						policies: [],
						monthly_limit: null,
						task_limit: null
					},
					active_count: 1,
					monthly_spent: 0,
					max_open: 3,
					policies: []
				};
			return view;
		}
	);
});

it('puts a merge request in Needs you and opens that change in Foundry', async () => {
	const thread: ThreadSummary = {
		id: 'one',
		kind: 'feedback',
		origin: 'ticket',
		status: 'blocked',
		title: 'Fix totals',
		route: null,
		seen: 1,
		report_count: 1,
		reporters: 1,
		updated_at: '2030-01-01T00:00:00.000Z',
		last: null,
		held: null,
		change_id: '8',
		conversation: null
	};
	const moved: string[] = [];
	await withMount(
		async (mounted) => {
			await expect
				.element(page.getByRole('region', { name: 'Needs you' }).getByText(thread.title))
				.toBeVisible();
			await expect.element(page.getByText('Ready to merge')).not.toBeInTheDocument();
			await expect.element(page.getByText('Reviews')).not.toBeInTheDocument();
			mounted.update({ path: 'one' });
			const steer = page.getByRole('textbox', { name: 'Steer agent' });
			await steer.fill('Check the private logs');
			await page.getByRole('button', { name: 'Reply to requester' }).click();
			await expect
				.element(page.getByRole('textbox', { name: 'Reply to requester' }))
				.toHaveValue('');
			await page.getByRole('button', { name: 'Steer agent' }).click();
			await expect.element(steer).toHaveValue('Check the private logs');
			await page.getByRole('button', { name: /Open in Foundry/ }).click();
			expect(moved).toEqual(['/workspace/foundry/changes/8']);
		},
		{ onNavigate: (path: string) => moved.push(path) },
		(url) =>
			url.endsWith('/one')
				? {
						thread,
						reports: [],
						timeline: [
							{
								id: 'm',
								actor: 'agent',
								at: thread.updated_at,
								entry: { _tag: 'Report', outcome: 'merge', text: 'Tests passed.' }
							}
						]
					}
				: {
						threads: [thread],
						config,
						active_count: 1,
						max_open: 3,
						monthly_spent: 0,
						policies: []
					}
	);
});

it('pages the four-column Bulletin by a single lane on a phone', async () => {
	await withMount(
		async () => {
			await page.viewport(320, 720);
			const reel = () => document.querySelector<HTMLElement>('[data-improvement-board] [data-lane-reel]');
			await expect.poll(() => reel()?.querySelectorAll('[data-lane]').length).toBe(4);
			const port = reel();
			if (!port) throw new Error('Missing Bulletin lanes');
			expect(getComputedStyle(port).scrollSnapType).toBe('x mandatory');
			await expect.poll(() => port.clientWidth).toBe(288);
			await expect.poll(() => document.querySelector('[data-layout="app-media-header"]')).toBeNull();
			await page.getByRole('button', { name: 'Configure' }).click();
			await expect.element(page.getByText('Autonomous fixing')).toBeVisible();
			await userEvent.keyboard('{Escape}');
			await page.getByRole('region', { name: 'Open', exact: true }).getByRole('combobox').click();
			await page.getByRole('option', { name: /^Closed/ }).click();
			await expect.poll(() => port.querySelector('[data-lane]:not([inert])')?.getAttribute('aria-label')).toBe('Closed');
			await expect.poll(() => Math.abs(port.scrollLeft + port.clientWidth - port.scrollWidth)).toBeLessThanOrEqual(1);
		},
		{},
		(url) => url.endsWith('/ext/improvements')
			? { threads: [], config, active_count: 0, max_open: 3, monthly_spent: 0, policies: [] }
			: view
	);
});

it('aligns Bulletin with the hero and fits all four lanes beside an open sidebar', async () => {
	await withMount(
		async () => {
			await page.viewport(1004, 800);
			await expect.element(page.getByRole('region', { name: 'Closed', exact: true })).toBeVisible();
			const box = (selector: string) => {
				const element = document.querySelector(selector);
				if (!element) throw new Error(selector);
				return element.getBoundingClientRect();
			};
			const icon = box('[data-layout="app-media-header"] [data-layout="frame"]');
			const title = box('[data-view-title]');
			const first = box('[data-improvement-board] [data-lane]:first-child');
			const last = box('[data-improvement-board] [data-lane]:last-child');
			expect(document.querySelectorAll('[data-improvement-board] [data-lane]')).toHaveLength(4);
			expect(title.left).toBeCloseTo(icon.left, 0);
			expect(first.left).toBeCloseTo(icon.left, 0);
			expect(last.right).toBeCloseTo(innerWidth - icon.left, 0);
			expect(box('[data-view-toolbar]').top).toBeGreaterThan(box('[data-layout="app-media-header"]').bottom);
		},
		{},
		() => ({ threads: [], config, active_count: 0, max_open: 3, monthly_spent: 0, policies: [] })
	);
});
