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

it('lets administrators comment, subscribe, mark an item done or explicitly assign it to Norbius without Reply to requester', async () => {
	const moved: string[] = [],
		posted: string[] = [];
	const task: ThreadSummary = {
		id: 'one',
		number: 1,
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
			// Open human tickets default to Comments; Reply to requester is gone
			await expect.element(page.getByRole('button', { name: 'Add comment' })).toBeVisible();
			await expect
				.element(page.getByRole('button', { name: 'Reply to requester' }))
				.not.toBeInTheDocument();
			await expect
				.element(page.getByRole('button', { name: 'Steer agent' }))
				.not.toBeInTheDocument();
			await expect.element(page.getByRole('button', { name: 'Assign to Norbius' })).toBeVisible();
			await expect
				.element(page.getByRole('button', { name: 'Subscribe to updates' }))
				.toBeVisible();
			expect(posted).toEqual([]);
			await page.getByRole('button', { name: 'Subscribe to updates' }).click();
			await expect.poll(() => posted.at(-1)).toMatch(/\/ext\/improvements\/one\/subscribe$/);
			// Mark as done and Dismiss live inside the inline More actions menu beside Add comment
			await expect
				.element(page.getByRole('button', { name: 'Mark as done' }))
				.not.toBeInTheDocument();
			await expect.element(page.getByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
			const moreBtn = document.querySelector<HTMLElement>('[data-card-actions]');
			const addCommentBtn = [...document.querySelectorAll<HTMLElement>('button')].find(
				(b) => b.textContent?.trim() === 'Add comment'
			);
			if (moreBtn === null || addCommentBtn === undefined) {
				throw new Error('Expected inline More actions and Add comment buttons');
			}
			expect(
				Math.abs(moreBtn.getBoundingClientRect().top - addCommentBtn.getBoundingClientRect().top)
			).toBeLessThanOrEqual(4);
			await page.getByRole('button', { name: 'More actions' }).click();
			await expect.element(page.getByRole('menuitem', { name: 'Dismiss' })).toBeVisible();
			await page.getByRole('menuitem', { name: 'Mark as done' }).click();
			await expect.poll(() => posted.at(-1)).toMatch(/\/ext\/improvements\/one\/done$/);
			// Continue with Norbius starts System Norbius in-place on this card
			await page.getByRole('button', { name: 'Assign to Norbius' }).click();
			await expect.poll(() => posted.at(-1)).toMatch(/\/ext\/improvements\/one\/assign$/);
			expect(moved).toEqual(['/workspace/bulletin/one']);
			await page.getByRole('tab', { name: /Norbius thread/ }).click();
			await expect.element(page.getByText('Norbius is working on this…')).toBeVisible();
		},
		at(''),
		(url) => {
			if (url.endsWith('/done') || url.endsWith('/assign') || url.endsWith('/subscribe'))
				posted.push(url);
			if (url.endsWith('/mentions')) return { people: [], tickets: [] };
			if (url.endsWith('/subscribe'))
				return { thread: task, reports: [], timeline: [], links: [], subscribed: true };
			if (url.endsWith('/assign'))
				return {
					thread: { ...task, status: 'working', conversation: 'conv-task-1' },
					reports: [],
					timeline: [],
					links: [],
					subscribed: true
				};
			if (url.endsWith('/__fuselage/q')) return { answers: [{ rows: [] }] };
			return /\/ext\/improvements\/one/.test(url)
				? { thread: task, reports: [], timeline: [], links: [], subscribed: false }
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

it('renders pending tenant-write confirmation cards, hoists the title into the sheet header, avoids duplicate chrome, and simplifies references', async () => {
	const confirmed: string[] = [];
	const navigated: string[] = [];
	const openedConversations: string[] = [];
	const blockedThread = {
		id: 'imp-confirm',
		number: 2,
		kind: 'request' as const,
		origin: 'ticket' as const,
		status: 'blocked' as const,
		title: 'Please add Alex Morgan and Jordan Lee',
		route: null,
		seen: 2,
		report_count: 2,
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
			// Additional grouped report is visible directly in the card description (not hidden behind popover)
			await expect.element(page.getByText(/Please add Sam Patel as well/)).toBeVisible();
			// Title is hoisted into the Sheet header, not duplicated inside the scrollable body
			const sheetHeader = document.querySelector<HTMLElement>('[role="dialog"] header');
			const sheetBody = document.querySelector<HTMLElement>('[data-sheet-body]');
			expect(sheetHeader?.textContent).toContain('#2');
			expect(sheetHeader?.textContent).toContain('Please add Alex Morgan and Jordan Lee');
			expect(sheetBody?.querySelector('h2')).toBeNull();
			// Redundant "2 reports · 1 person" strip is gone from the body (already on header layers button)
			expect(sheetBody?.textContent).not.toContain('2 reports');
			expect(sheetBody?.textContent).not.toContain('1 person');
			// Full transcript appears once in the header, never duplicated in the tab bar
			expect(document.querySelectorAll('[aria-label="Full transcript"]')).toHaveLength(1);
			expect(sheetBody?.textContent).not.toContain('Full transcript');
			// Needs you board card does not repeat the "Needs you" badge inside the Needs you lane
			const needsYouCard = document.querySelector<HTMLElement>('[data-board-card="imp-confirm"]');
			expect(needsYouCard?.textContent).not.toContain('Needs you');
			// References render as compact flat chips (no nested "Linked & referenced issues" heading)
			const linked = document.querySelector<HTMLElement>('[data-linked-tickets]');
			expect(linked?.textContent).toContain('References');
			expect(linked?.textContent).toContain('#4');
			expect(linked?.textContent).not.toContain('Linked & referenced issues');
			expect(linked?.textContent).not.toContain('Auto-linked');
			// Action menu sits inline on the same row as Answer & resume
			const moreBtn = document.querySelector<HTMLElement>('[data-card-actions]');
			const resumeBtn = [...document.querySelectorAll<HTMLElement>('button')].find(
				(b) => b.textContent?.trim() === 'Answer & resume'
			);
			if (moreBtn === null || resumeBtn === undefined) {
				throw new Error('Expected inline More actions and Answer & resume buttons');
			}
			expect(
				Math.abs(moreBtn.getBoundingClientRect().top - resumeBtn.getBoundingClientRect().top)
			).toBeLessThanOrEqual(4);
			await expect
				.element(page.getByRole('button', { name: 'Show full description' }))
				.toBeVisible();
			await page.getByRole('button', { name: 'Show full description' }).click();
			await expect.element(page.getByRole('button', { name: 'Show less' })).toBeVisible();
			await page.getByRole('button', { name: 'Full transcript' }).click();
			expect(openedConversations).toEqual(['conv-confirm-1']);
			await document.querySelector<HTMLButtonElement>('[data-linked-ticket="imp-4"]')?.click();
			expect(navigated.at(-1)).toBe('/workspace/bulletin/imp-4');
			await expect.element(page.getByText('Allow Norbius to do this?')).toBeVisible();
			await expect.element(page.getByText('Invite members')).toBeVisible();
			await expect
				.element(page.getByRole('button', { name: 'Allow similar' }))
				.not.toBeInTheDocument();
			await page.getByRole('button', { name: 'Approve' }).click();
			await expect.poll(() => confirmed.at(-1)).toMatch(/\/__fuselage\/act$/);
		},
		{
			admin: true,
			path: 'imp-confirm',
			onNavigate: (href: string) => void navigated.push(href),
			onConversation: (id: string) => void openedConversations.push(id)
		},
		(url) => {
			if (url.endsWith('/mentions')) return { people: [], tickets: [] };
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
										input: {
											op: 'inviteMany',
											input: { invitations: [{ email: 'alex@example.com' }] }
										}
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
							text: 'Line 1: Please add Alex Morgan and Jordan Lee to the workspace.\nLine 2: Neither has an account yet.\nLine 3: They are named on the Acme sample order form.',
							files: [],
							created_at: '2030-01-01T00:00:00.000Z'
						},
						{
							id: 'rep-long-2',
							improvement: 'imp-confirm',
							kind: 'request',
							by: 'member@example.com',
							route: null,
							text: 'Please add Sam Patel as well.',
							files: [],
							created_at: '2030-01-01T00:30:00.000Z'
						}
					],
					timeline: [],
					links: [
						{
							id: 'imp-4',
							number: 4,
							title: 'Two things for the administrators',
							status: 'done',
							kind: 'reference',
							direction: 'outgoing',
							by: 'Norbius',
							at: '2030-01-01T00:45:00.000Z'
						}
					],
					subscribed: true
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

it('shows members their accessible Bulletin tickets with unified comments, @mentions, subscriptions and no Norbius controls', async () => {
	const moved: string[] = [];
	const posted: string[] = [];
	const ticket = {
		id: 't1',
		number: 5,
		kind: 'request' as const,
		status: 'answered' as const,
		title: 'Please add Jay to Sales',
		text: 'Please add Jay to Sales',
		created_at: '2030-01-01T00:00:00.000Z',
		updated_at: '2030-01-01T01:00:00.000Z',
		last_reply: {
			by: 'administrator' as const,
			author: 'admin@example.com',
			text: 'What is Jay’s email address?',
			at: '2030-01-01T01:00:00.000Z'
		}
	};
	const detail = {
		ticket,
		reports: [
			{
				id: 'r1',
				improvement: 't1',
				kind: 'request' as const,
				by: 'bob@example.com',
				route: null,
				text: 'Please add Jay to Sales',
				files: [],
				created_at: '2030-01-01T00:00:00.000Z'
			}
		],
		messages: [
			{
				id: 'm2',
				at: '2030-01-01T01:00:00.000Z',
				by: 'administrator' as const,
				author: 'admin@example.com',
				text: 'What is Jay’s email address?'
			}
		],
		links: [],
		subscribed: true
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
				.element(page.getByRole('button', { name: 'Unsubscribe from updates' }))
				.toBeVisible();
			await page.getByRole('button', { name: 'Unsubscribe from updates' }).click();
			await expect.poll(() => posted.at(-1)).toMatch(/\/ext\/tickets\/t1\/subscribe$/);
			await page.getByRole('textbox', { name: 'Comments' }).fill('jay@example.com');
			await page.getByRole('button', { name: 'Add comment' }).click();
			await expect.poll(() => posted.at(-1)).toMatch(/\/ext\/tickets\/t1\/comment$/);
		},
		at(''),
		(url) => {
			if (url.endsWith('/mentions'))
				return {
					people: [{ id: 'u3', name: 'Carol', email: 'carol@example.com' }],
					tickets: [{ id: 't1', number: 5, title: 'Please add Jay to Sales' }]
				};
			if (url.endsWith('/ext/tickets/t1/subscribe')) {
				posted.push(url);
				return { ...detail, subscribed: false };
			}
			if (url.endsWith('/ext/tickets/t1/comment')) {
				posted.push(url);
				return {
					...detail,
					ticket: { ...ticket, status: 'received' },
					messages: [
						...detail.messages,
						{
							id: 'm3',
							at: '2030-01-01T02:00:00.000Z',
							by: 'member',
							author: 'bob@example.com',
							text: 'jay@example.com'
						}
					]
				};
			}
			if (url.endsWith('/ext/tickets/t1')) return detail;
			if (url.endsWith('/ext/tickets')) return { tickets: [ticket] };
			return view;
		}
	);
});

it('separates the Norbius agent thread from unified Comments and supports ticket link chips', async () => {
	const posted: string[] = [];
	const moved: string[] = [];
	const thread = {
		id: 'imp-1',
		number: 10,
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
			entry: {
				_tag: 'Comment' as const,
				text: 'Second comment referencing #12',
				refs: [{ id: 'imp-12', number: 12, title: 'Fix kingdee retry' }]
			}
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
		timeline,
		links: [],
		subscribed: false
	};
	await withMount(
		async () => {
			await expect.element(page.getByRole('tab', { name: /Comments/ })).toBeVisible();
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

			await page.getByRole('tab', { name: /Comments/ }).click();
			const comments = document.querySelector<HTMLElement>('[data-section="comments"]');
			if (comments === null) throw new Error('Expected comments tab active');
			expect(document.querySelector('[data-section="conversation"]')).toBeNull();
			expect(comments.textContent).not.toContain('Check the retry timeout first');
			const items = [...comments.querySelectorAll('ol > li')].map((li) => li.textContent ?? '');
			expect(items[0]).toContain('First comment chronologically');
			expect(items[1]).toContain('Second comment referencing');

			// Clicking a #12 ticket chip navigates directly to the referenced ticket
			await page.getByRole('button', { name: /#12/ }).click();
			expect(moved.at(-1)).toBe('/workspace/bulletin/imp-12');

			await page.getByRole('textbox', { name: 'Comments' }).fill('Noted, tracking');
			await page.getByRole('button', { name: 'Add comment' }).click();
			await expect.poll(() => posted.at(-1)).toMatch(/\/ext\/improvements\/imp-1\/comment$/);
		},
		{ admin: true, path: 'imp-1', onNavigate: (href: string) => void moved.push(href) },
		(url) => {
			if (url.endsWith('/mentions')) return { people: [], tickets: [] };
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

it('puts a merge request in Needs you and opens that change in Foundry without Reply to requester', async () => {
	const thread: ThreadSummary = {
		id: 'one',
		number: 7,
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
			await expect
				.element(page.getByRole('button', { name: 'Reply to requester' }))
				.not.toBeInTheDocument();
			const steer = page.getByRole('textbox', { name: 'Steer agent' });
			await steer.fill('Check the private logs');
			await expect.element(steer).toHaveValue('Check the private logs');
			await page.getByRole('button', { name: /Open in Foundry/ }).click();
			expect(moved).toEqual(['/workspace/foundry/changes/8']);
		},
		{ onNavigate: (path: string) => moved.push(path) },
		(url) =>
			url.endsWith('/mentions')
				? { people: [], tickets: [] }
				: url.endsWith('/one')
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
							],
							links: [],
							subscribed: false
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
			const reel = () =>
				document.querySelector<HTMLElement>('[data-improvement-board] [data-lane-reel]');
			await expect.poll(() => reel()?.querySelectorAll('[data-lane]').length).toBe(4);
			const port = reel();
			if (!port) throw new Error('Missing Bulletin lanes');
			expect(getComputedStyle(port).scrollSnapType).toBe('x mandatory');
			await expect.poll(() => port.clientWidth).toBe(288);
			await expect
				.poll(() => document.querySelector('[data-layout="app-media-header"]'))
				.toBeNull();
			await page.getByRole('button', { name: 'Configure' }).click();
			await expect.element(page.getByText('Autonomous fixing')).toBeVisible();
			await userEvent.keyboard('{Escape}');
			await page.getByRole('region', { name: 'Open', exact: true }).getByRole('combobox').click();
			await page.getByRole('option', { name: /^Closed/ }).click();
			await expect
				.poll(() => port.querySelector('[data-lane]:not([inert])')?.getAttribute('aria-label'))
				.toBe('Closed');
			await expect
				.poll(() => Math.abs(port.scrollLeft + port.clientWidth - port.scrollWidth))
				.toBeLessThanOrEqual(1);
		},
		{},
		(url) =>
			url.endsWith('/ext/improvements')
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
			expect(box('[data-view-toolbar]').top).toBeGreaterThan(
				box('[data-layout="app-media-header"]').bottom
			);
		},
		{},
		() => ({ threads: [], config, active_count: 0, max_open: 3, monthly_spent: 0, policies: [] })
	);
});
