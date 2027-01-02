/// <reference types="@vitest/browser-playwright" />
// The composer's queue against a fake host: a message always goes at once and waits in the queue only until the step ends;
// a timer or Send after task holds one back; held messages stay editable and removable.
import { expect, it } from '@effect/vitest';
import { Effect, Layer, ManagedRuntime, Schema } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { cdp, page, userEvent } from 'vitest/browser';
import { mount, tick, unmount } from 'svelte';
import { SHELL_ZH } from '../src/shell/i18n-zh.ts';
import Agent from '../src/shell/agent/Agent.svelte';
import { create_fuselage } from '../src/page/fuselage.ts';
import {
	AgentQuestion,
	LiveBody,
	QBody,
	type AgentConversation,
	type AgentRow,
	type WireRead
} from '../src/protocol/schema.ts';
import type { EventSourceLike } from '../src/page/stream.ts';
import { shell_api } from '../src/shell/runtime.ts';
import { message_outbox } from '../src/shell/agent/outbox.svelte.ts';
import { alpha, contrast, painted_background } from './support/contrast.ts';
import './support/shell.css';

type Act = { readonly callable: string; readonly input: { readonly [key: string]: unknown } };
type Host = {
	status: AgentConversation['status'];
	rows: AgentRow[];
	acts: Act[];
	forks: { conversation: AgentConversation; rows: AgentRow[] }[];
	post_gate?: Promise<void>;
	reject_post?: boolean;
	uploads?: number;
	multiple_models?: boolean;
	read_only?: true;
	/** The network is down: an act never reaches the host. */
	offline?: boolean;
	/** The transcript read is refused; `loads` counts the transcript reads answered. */
	unreadable?: boolean;
	loads?: number;
	/** The live stream's wire, for a panel on one: each registered view's answer goes out on it. */
	stream?: (data: string) => void;
};
const ID = 'composer';
const conversation = (status: AgentConversation['status'], id = ID): AgentConversation => ({
	id,
	title: 'Contract renewals',
	at: new Date().toISOString(),
	status,
	model: 'default',
	plan: null,
	envoy: null,
	integration: null,
	kind: null,
	thread: null,
	peer: null
});
const Body = Schema.Struct({
	callable: Schema.String,
	input: Schema.Record(Schema.String, Schema.Unknown)
});
/** The host: answers reads from `host` and applies each act the way the engine does. */
const fake = (host: Host): typeof globalThis.fetch => {
	let seq = 100;
	/** One read's answer: the conversation list, else a conversation's transcript. */
	const answer = (read: WireRead | undefined) => {
		if (read?.m === 'conversations')
			return { rows: [conversation(host.status), ...host.forks.map((fork) => fork.conversation)] };
		host.loads = (host.loads ?? 0) + 1;
		const fork = host.forks.find((fork) => fork.conversation.id === read?.a[0]);
		return {
			rows: fork?.rows ?? host.rows,
			status: fork === undefined ? host.status : 'idle',
			inputs: [],
			outputs: [],
			access: host.read_only ? 'inspecting' : 'writable'
		};
	};
	return async (input, init) => {
		const request = new Request(input, init);
		const path = new URL(request.url).pathname;
		if (path.endsWith('/files/sys_conversation.inputs')) {
			host.uploads = (host.uploads ?? 0) + 1;
			if (host.uploads === 1)
				return Response.json(
					{ error: { code: 'refused', message: 'Upload interrupted' } },
					{ status: 409 }
				);
			return Response.json({
				id: '019f6f10-3000-7000-8000-000000000022',
				name: 'evidence.txt',
				bytes: 5,
				mime: 'text/plain'
			});
		}
		if (path.endsWith('/models'))
			return Response.json({
				value: {
					models: [
						{ id: 'default', label: 'Default' },
						...(host.multiple_models ? [{ id: 'extra', label: 'Another model' }] : [])
					],
					default: 'default',
					mcp: []
				}
			});
		if (path.endsWith('/act')) {
			if (host.offline) throw new TypeError('Failed to fetch');
			const act = Schema.decodeUnknownSync(Body)(await request.json());
			host.acts.push(act);
			const id = `stored-${++seq}`;
			if (act.callable === 'sys_message.restart') {
				const index = host.rows.findIndex((row) => row.id === act.input['message']);
				const selected = host.rows[index];
				if (selected === undefined) throw new Error('Restart requires an existing message');
				host.forks.push({
					conversation: conversation('idle', id),
					rows: host.rows.slice(0, index)
				});
				return Response.json({
					outcome: {
						kind: 'committed',
						output: { conversation: id, message: selected, mode: null },
						records: []
					},
					v: 1
				});
			}
			if (act.callable === 'sys_message.post') {
				const rejected = host.reject_post;
				if (host.post_gate !== undefined) await host.post_gate;
				if (rejected)
					return Response.json(
						{ error: { code: 'refused', message: 'Send declined' } },
						{ status: 409 }
					);
				const schedule = act.input['schedule'];
				host.rows.push({
					id,
					seq,
					role: 'user',
					text: String(act.input['text']),
					// the engine stores every message queued; the turn consumes it
					state: schedule !== undefined ? 'scheduled' : 'queued',
					tag: typeof schedule === 'string' ? 'scheduled' : null,
					...(typeof act.input['question'] === 'string'
						? { answer_to: act.input['question'] }
						: {}),
					...(typeof schedule === 'string' && schedule !== 'finish' ? { due: schedule } : {})
				});
			}
			if (act.callable === 'sys_message.dequeue')
				host.rows = host.rows.filter((row) => row.id !== act.input['message']);
			if (act.callable === 'sys_message.revise')
				host.rows = host.rows.map((row) =>
					row.id === act.input['message'] ? { ...row, text: String(act.input['text']) } : row
				);
			if (act.callable === 'sys_conversation.resume') host.status = 'running';
			if (act.callable === 'sys_conversation.set_notify') {
				const subscribed = act.input['notify'] === true;
				return Response.json({
					outcome: {
						kind: 'committed',
						output: subscribed ? { subscribed: true, channels: ['Email'] } : { subscribed: false },
						records: []
					},
					v: 1
				});
			}
			return Response.json({
				outcome: { kind: 'committed', output: { id }, records: [] },
				v: 1
			});
		}
		if (path.endsWith('/live')) {
			// a registered view answers whole on the stream, as the host does
			for (const { view, read } of Schema.decodeUnknownSync(LiveBody)(await request.json()).add ??
				[])
				host.stream?.(
					JSON.stringify({ t: 'answer', view, v: host.acts.length, value: answer(read) })
				);
			return Response.json({ errors: [] });
		}
		const read = Schema.decodeUnknownSync(QBody)(await request.json()).reads[0];
		if (host.unreadable && read?.m === 'transcript')
			return Response.json(
				{ error: { code: 'internal', message: 'The transcript could not be read.' } },
				{ status: 500 }
			);
		return Response.json({ answers: [answer(read)] });
	};
};
const withPanel = async (
	start: Partial<Host>,
	check: (
		host: Host,
		controls: { target: HTMLElement; refresh: () => Promise<void>; remount: () => Promise<void> }
	) => Promise<void>,
	request: {
		readonly conversation?: string | null | undefined;
		readonly prompt?: string;
		readonly send?: string;
	} = {},
	options: {
		readonly storage_key?: string;
		readonly zh?: boolean;
		readonly open_stream?: (url: string) => EventSourceLike;
	} = {}
) => {
	const t = (key: string) => (options.zh ? (SHELL_ZH[key] ?? key) : key);
	const host: Host = { status: 'idle', rows: [], acts: [], forks: [], ...start };
	const previous = { width: innerWidth, height: innerHeight };
	await page.viewport(1100, 800);
	sessionStorage.clear();
	const target = document.createElement('div');
	// Match the sheet body. Agent cancels its 1rem inset on all four sides.
	target.style.cssText = 'height:100dvh;padding:1rem;overflow:hidden';
	document.body.replaceChildren(target);
	const runtime = ManagedRuntime.make(Layer.empty);
	const dispose = mount_edge(runtime);
	try {
		await runtime.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const fetch = fake(host);
					const fuselage = yield* create_fuselage({
						actor: null,
						policies: [],
						operation_outputs: { automations: {} },
						locale: options.zh ? 'zh' : 'en',
						base: location.origin,
						fetch,
						// a panel reads once and on refresh, unless its test hands it a stream to live on
						live: options.open_stream === undefined ? 'snapshot' : 'stream',
						...(options.open_stream === undefined ? {} : { open_stream: options.open_stream })
					});
					yield* Effect.promise(async () => {
						const props = {
							envoys: {},
							ctx: { ui: { kinds: {} } },
							api: shell_api(fetch, {
								base: location.origin,
								after_mutation: () => fuselage.refresh()
							}),
							fuselage,
							t,
							...(options.storage_key === undefined ? {} : { storage_key: options.storage_key }),
							request: 'conversation' in request ? request : { conversation: ID, ...request }
						};
						let view = mount(Agent, { target, props });
						try {
							if (host.read_only)
								await expect
									.element(page.getByText("Read-only — another member's conversation."))
									.toBeVisible();
							else
								await expect
									.element(page.getByRole('textbox', { name: t('Message'), exact: true }))
									.toBeVisible();
							await check(host, {
								target,
								refresh: () => runtime.runPromise(fuselage.refresh()),
								remount: async () => {
									await unmount(view);
									view = mount(Agent, { target, props });
								}
							});
						} finally {
							await unmount(view);
						}
					});
				})
			)
		);
	} finally {
		await dispose();
		target.remove();
		await page.viewport(previous.width, previous.height);
	}
};
const message = () => page.getByRole('textbox', { name: 'Message', exact: true });
const type = async (text: string) => {
	await message().fill(text);
	await expect.element(page.getByRole('button', { name: 'Schedule message' })).toBeVisible();
};
const openSchedule = () => page.getByRole('button', { name: 'Schedule message' }).click();
const list = (name: 'queue' | 'scheduled') =>
	document.querySelector<HTMLElement>(`[data-agent-${name}]`);

it('administrator inspection shows the transcript without composing or editing as its owner', async () => {
	await withPanel(
		{
			read_only: true,
			rows: [
				{
					id: 'other-member-message',
					seq: 1,
					role: 'user',
					text: 'Another member’s work',
					state: 'consumed',
					tag: null
				}
			]
		},
		async (host) => {
			await expect.element(page.getByText('Another member’s work')).toBeVisible();
			await expect.element(message()).not.toBeInTheDocument();
			await expect
				.element(page.getByRole('button', { name: 'Edit message', exact: true }))
				.not.toBeInTheDocument();
			expect(host.acts).toEqual([]);
		}
	);
});

it('a button asking on the person’s behalf sends its words once', async () => {
	await withPanel(
		{},
		async (host) => {
			await expect
				.poll(() => host.acts.filter((act) => act.callable === 'sys_message.post').length)
				.toBe(1);
			expect(host.acts.at(-1)).toMatchObject({ input: { text: 'Fix the conflict' } });
			await expect.element(message()).toHaveAttribute('data-value', '');
		},
		{ prompt: 'Fix the conflict', send: 'ask-1' }
	);
});

it('asking with send starts a fresh conversation instead of posting into a remembered read-only one', async () => {
	const storage_key = 'test:agent:remembered';
	localStorage.setItem(storage_key, ID);
	try {
		await withPanel(
			{},
			async (host) => {
				await expect
					.poll(() => host.acts.filter((act) => act.callable === 'sys_message.post').length)
					.toBe(1);
				expect(host.acts.some((act) => act.callable === 'sys_conversation.start')).toBe(true);
				const post = host.acts.find((act) => act.callable === 'sys_message.post');
				expect(post?.input['conversation']).not.toBe(ID);
				expect(post?.input['text']).toBe('Help me with the improvement task');
			},
			{ conversation: undefined, prompt: 'Help me with the improvement task', send: 'ask-fresh' },
			{ storage_key }
		);
	} finally {
		localStorage.removeItem(storage_key);
	}
});

it('inspecting a read-only conversation does not overwrite the remembered conversation', async () => {
	const storage_key = 'test:agent:inspect';
	localStorage.setItem(storage_key, 'own-conversation');
	try {
		await withPanel(
			{
				read_only: true,
				rows: [
					{
						id: 'other-msg',
						seq: 1,
						role: 'user',
						text: 'Member request',
						state: 'consumed',
						tag: null
					}
				]
			},
			async () => {
				expect(localStorage.getItem(storage_key)).toBe('own-conversation');
			},
			{ conversation: ID },
			{ storage_key }
		);
	} finally {
		localStorage.removeItem(storage_key);
	}
});

it('a message sent during a turn steers inline in the transcript with zero composer shift and settles in place', async () => {
	await withPanel({ status: 'running' }, async (host, { target, refresh }) => {
		const composer = () => target.querySelector<HTMLElement>('[data-agent-composer]');
		const composerBefore = composer()?.getBoundingClientRect().top;
		await message().fill('steer this');
		await expect.element(page.getByRole('button', { name: 'Change current task' })).toBeVisible();
		await userEvent.keyboard('{Enter}');
		await expect.poll(() => list('queue')?.textContent).toContain('steer this');
		await expect
			.poll(() => target.querySelector('[data-steering]')?.textContent)
			.toContain('Steering · next step');
		// OpenCode-style in-transcript steering never shifts the composer
		expect(composer()?.getBoundingClientRect().top).toBe(composerBefore);
		expect(host.acts.at(-1)).toMatchObject({
			callable: 'sys_message.post',
			input: { text: 'steer this' }
		});
		expect(host.acts.at(-1)?.input).not.toHaveProperty('schedule');
		const steeringHeight = target
			.querySelector<HTMLElement>('[data-steering]')
			?.getBoundingClientRect().height;
		// the next step takes it: it settles in place with identical height
		host.rows = host.rows.map((row) => ({
			...row,
			state: 'consumed',
			at: new Date().toISOString()
		}));
		await refresh();
		await expect.poll(() => list('queue')).toBeNull();
		await expect.element(page.getByText('steer this')).toBeVisible();
		expect(
			target.querySelector<HTMLElement>('[data-role="user"]')?.getBoundingClientRect().height
		).toBe(steeringHeight);
		expect(composer()?.getBoundingClientRect().top).toBe(composerBefore);
	});
});

it('a message sent while nothing runs stays where it was sent, one working line under it, never through the queue', async () => {
	await withPanel({}, async (host, { target, refresh }) => {
		const bubble = () => target.querySelector<HTMLElement>('[data-role="user"]');
		await message().fill('where do trials go?');
		await userEvent.keyboard('{Enter}');
		await expect.element(page.getByText('where do trials go?')).toBeVisible();
		const height = bubble()?.getBoundingClientRect().height;
		await expect.poll(() => host.rows[0]?.state).toBe('queued');
		await refresh();
		await expect.poll(() => bubble()?.textContent).toContain('where do trials go?');
		expect(list('queue')).toBeNull();
		expect(target.querySelectorAll('[data-thinking]')).toHaveLength(1);
		// the turn takes it: the message keeps its place and its height, gaining its time and actions in the same line
		host.status = 'running';
		host.rows = host.rows.map((row) => ({
			...row,
			state: 'consumed',
			at: new Date().toISOString()
		}));
		await refresh();
		await expect
			.element(page.getByRole('button', { name: 'Edit message', exact: true }))
			.toBeVisible();
		expect(list('queue')).toBeNull();
		expect(target.querySelectorAll('[data-role="user"]')).toHaveLength(1);
		expect(bubble()?.getBoundingClientRect().height).toBe(height);
		expect(target.querySelectorAll('[data-thinking]')).toHaveLength(1);
	});
});

it('a stored message that arrives before its post answers replaces its optimistic row, never beside it', () => {
	const outbox = message_outbox();
	const earlier: AgentRow = {
		id: 'earlier',
		seq: 4,
		role: 'user',
		text: 'same words',
		state: 'consumed',
		tag: null
	};
	outbox.add({
		id: 'local:1',
		seq: Number.MAX_SAFE_INTEGER,
		after: 4,
		role: 'user',
		text: 'same words',
		state: null,
		tag: null
	});
	outbox.arrived([earlier]);
	expect(outbox.rows).toHaveLength(1);
	const stored: AgentRow = {
		id: 'stored-5',
		seq: 5,
		role: 'user',
		text: 'same words',
		state: 'queued',
		tag: null
	};
	outbox.arrived([earlier, stored]);
	expect(outbox.rows).toEqual([]);
	expect(outbox.direct.has('stored-5')).toBe(true);
	expect(outbox.acknowledge('local:1', 'stored-5', [earlier, stored])).toBe(false);
	expect(outbox.rows).toEqual([]);
});

it('cancels an optimistic queue row before its post answers and dequeues the actual stored message', async () => {
	const pending = Promise.withResolvers<void>();
	await withPanel({ status: 'running', post_gate: pending.promise }, async (host, { target }) => {
		try {
			await message().fill('Cancel before the server answers');
			await userEvent.keyboard('{Enter}');
			await expect
				.poll(() => target.querySelector('[data-queued]')?.getAttribute('data-queued'))
				.toMatch(/^local:/);
			await page.getByRole('button', { name: 'Remove', exact: true }).click();
			await expect.poll(() => target.querySelector('[data-queued]')).toBeNull();
			pending.resolve();
			await expect
				.poll(() => host.acts.filter((act) => act.callable === 'sys_message.dequeue'))
				.toHaveLength(1);
			expect(host.acts.at(-1)).toMatchObject({
				callable: 'sys_message.dequeue',
				input: { message: 'stored-101' }
			});
			await expect.poll(() => host.rows).toEqual([]);
		} finally {
			pending.resolve();
		}
	});
});

it('under a coarse pointer Return is a new line, Send sends, and a queued message moves up by button', async () => {
	const touch = (enabled: boolean) => cdp().send('Emulation.setTouchEmulationEnabled', { enabled });
	await touch(true);
	try {
		await withPanel(
			{
				status: 'running',
				rows: [
					{ id: 'q1', seq: 1, role: 'user', text: 'first', state: 'queued', tag: null },
					{ id: 'q2', seq: 2, role: 'user', text: 'second', state: 'queued', tag: null }
				]
			},
			async (host, { target }) => {
				await expect
					.poll(() => target.querySelector('[data-queued="q2"]')?.textContent)
					.toContain('second');
				const up = page.getByRole('button', { name: 'Move up' });
				await expect.element(up.first()).toBeDisabled();
				await up.last().click();
				await expect
					.poll(() => host.acts.at(-1))
					.toMatchObject({
						callable: 'sys_message.reorder',
						input: { messages: ['q2', 'q1'] }
					});
				const acts = host.acts.length;
				await message().fill('steer');
				await userEvent.keyboard('{Enter}');
				await expect.element(message()).toHaveAttribute('data-value', 'steer\n');
				expect(host.acts).toHaveLength(acts);
				await page.getByRole('button', { name: 'Change current task' }).click();
				await expect
					.poll(() => host.acts.at(-1))
					.toMatchObject({
						callable: 'sys_message.post',
						input: { text: 'steer' }
					});
			}
		);
	} finally {
		await touch(false);
	}
});

it('the queue offers no separate steer: every message already steers', async () => {
	await withPanel(
		{
			status: 'running',
			rows: [
				{ id: 'q1', seq: 1, role: 'user', text: 'first', state: 'queued', tag: null },
				{ id: 'q2', seq: 2, role: 'user', text: 'second', state: 'queued', tag: null }
			]
		},
		async (_host, { target }) => {
			await expect
				.poll(() => target.querySelector('[data-queued="q2"]')?.textContent)
				.toContain('second');
			await expect
				.element(page.getByRole('button', { name: 'Change current task' }))
				.not.toBeInTheDocument();
		}
	);
});

it('the timer shows only with something to send', async () => {
	await withPanel({}, async () => {
		await expect
			.element(page.getByRole('button', { name: 'Schedule message' }))
			.not.toBeInTheDocument();
		await type('later');
		await message().fill('');
		await expect
			.element(page.getByRole('button', { name: 'Schedule message' }))
			.not.toBeInTheDocument();
	});
});

it('when the agent finishes: offered during a turn, listed, not in the transcript', async () => {
	await withPanel({ status: 'running' }, async (host) => {
		await type('next task');
		await page.getByRole('button', { name: 'Send after task' }).click();
		await expect.poll(() => list('scheduled')?.textContent).toContain('next task');
		expect(list('scheduled')?.textContent).toContain('When Norbius finishes');
		expect(host.acts.at(-1)?.input).toMatchObject({ text: 'next task', schedule: 'finish' });
		expect(list('queue')).toBeNull();
		expect(document.querySelector('[data-role="user"]')).toBeNull();
	});
});

it('a time: only the future, sent as an instant; nothing to finish when idle', async () => {
	await withPanel({}, async (host) => {
		await type('at noon');
		await openSchedule();
		await expect
			.element(page.getByRole('button', { name: 'Send after task' }))
			.not.toBeInTheDocument();
		const schedule = page.getByRole('button', { name: 'Schedule', exact: true });
		await expect.element(schedule).toBeDisabled();
		const when = page.getByRole('textbox', { name: 'Send at' });
		await when.fill('2001-01-01T10:00');
		await expect.element(schedule).toBeDisabled();
		const at = new Date(Date.now() + 86_400_000);
		at.setSeconds(0, 0);
		const local = new Date(at.getTime() - at.getTimezoneOffset() * 60_000)
			.toISOString()
			.slice(0, 16);
		await when.fill(local);
		await schedule.click();
		await expect.poll(() => list('scheduled')?.textContent).toContain('at noon');
		expect(host.acts.at(-1)?.input).toMatchObject({ schedule: at.toISOString() });
		await expect.element(message()).toHaveAttribute('data-value', '');
	});
});

it('a scheduled message can be edited inline without hijacking the composer and removed with zero shift', async () => {
	await withPanel(
		{
			rows: [
				{
					id: 's1',
					seq: 1,
					role: 'user',
					text: 'draft',
					state: 'scheduled',
					tag: 'scheduled',
					due: '2030-01-01T10:00:00.000Z'
				}
			]
		},
		async (host, { target }) => {
			await message().fill('unsent composer draft');
			const composerTop = target
				.querySelector<HTMLElement>('[data-agent-composer]')
				?.getBoundingClientRect().top;
			await expect.poll(() => list('scheduled')?.textContent).toContain('draft');
			await page.getByRole('button', { name: 'Edit' }).click();
			const inlineInput = page.getByRole('textbox', { name: 'Edit scheduled message' });
			await expect.element(inlineInput).toHaveValue('draft');
			// Main composer draft stays untouched
			await expect.element(message()).toHaveAttribute('data-value', 'unsent composer draft');
			await inlineInput.fill('final');
			await userEvent.keyboard('{Enter}');
			await expect.poll(() => list('scheduled')?.textContent).toContain('final');
			expect(host.acts.at(-1)).toMatchObject({
				callable: 'sys_message.revise',
				input: { message: 's1', text: 'final' }
			});
			expect(
				target.querySelector<HTMLElement>('[data-agent-composer]')?.getBoundingClientRect().top
			).toBe(composerTop);
			await page.getByRole('button', { name: 'Remove' }).click();
			await expect.poll(() => list('scheduled')).toBeNull();
			// Removing the floating dock moves the composer 0px
			expect(
				target.querySelector<HTMLElement>('[data-agent-composer]')?.getBoundingClientRect().top
			).toBe(composerTop);
			expect(host.acts.at(-1)).toMatchObject({
				callable: 'sys_message.dequeue',
				input: { message: 's1' }
			});
		}
	);
});

it('a message the throttle is reading says so and can be answered now', async () => {
	await withPanel(
		{
			rows: [
				{ id: 'p1', seq: 1, role: 'user', text: 'What are u doing', state: 'pending', tag: null }
			]
		},
		async (host) => {
			await expect.element(page.getByText('reading…')).toBeVisible();
			await expect.element(page.getByText('waiting for more')).not.toBeInTheDocument();
			await page.getByRole('button', { name: 'Respond now' }).click();
			await expect.poll(() => host.acts.at(-1)?.callable).toBe('sys_conversation.respond_now');
		}
	);
});

it('every open puts the caret in the message box', async () => {
	await withPanel({}, async (_host, { remount }) => {
		await expect.element(message()).toHaveFocus();
		message().element().blur();
		await remount();
		await expect.element(message()).toHaveFocus();
	});
});

it('keeps an unsent draft when the chat is closed and reopened', async () => {
	await withPanel({}, async (host, { remount }) => {
		await message().fill('Keep this while I inspect the workspace');
		await remount();
		await expect
			.element(message())
			.toHaveAttribute('data-value', 'Keep this while I inspect the workspace');
		expect(host.acts).toEqual([]);
	});
});

it('restarts from any earlier message in a new chat and leaves the original intact', async () => {
	const rows: AgentRow[] = [
		{ id: 'first', seq: 1, role: 'user', text: 'Earlier request', state: 'consumed', tag: null },
		{ id: 'answer', seq: 2, role: 'assistant', text: 'Earlier answer', state: null, tag: 'reply' },
		{ id: 'last', seq: 3, role: 'user', text: 'Most recent request', state: 'consumed', tag: null }
	];
	await withPanel({ rows }, async (host) => {
		const restart = page.getByRole('button', {
			name: 'Restart in a new chat from this message',
			exact: true
		});
		await expect
			.poll(
				() =>
					document.querySelectorAll('[aria-label="Restart in a new chat from this message"]').length
			)
			.toBe(2);
		await restart.first().click();
		await expect.element(message()).toHaveAttribute('data-value', 'Earlier request');
		expect(host.acts.at(-1)).toMatchObject({
			callable: 'sys_message.restart',
			input: { message: 'first' }
		});
		expect(host.rows).toEqual(rows);
		expect(host.forks).toHaveLength(1);
		expect(host.forks[0]?.rows).toEqual([]);
		expect(host.acts.filter((act) => act.callable === 'sys_message.post')).toEqual([]);
	});
});

it('opens at the live tail, stays latched, and detaches until Latest is pressed', async () => {
	const rows: AgentRow[] = Array.from({ length: 96 }, (_, index) => ({
		id: `reply-${index}`,
		seq: index + 1,
		role: 'assistant',
		text: `Reply ${index}: ${'A substantial transcript line. '.repeat(12)}`,
		state: null,
		tag: 'reply'
	}));
	await withPanel({ status: 'running', rows }, async (host, { target, refresh, remount }) => {
		const transcript = () => {
			const node = target.querySelector<HTMLElement>('[data-agent-transcript]');
			if (node === null) throw new Error('Missing transcript viewport');
			return node;
		};
		await expect.poll(() => transcript().scrollHeight > transcript().clientHeight).toBe(true);
		expect(Math.abs(transcript().scrollTop)).toBeLessThanOrEqual(1);
		await remount();
		await expect.poll(() => transcript().scrollHeight > transcript().clientHeight).toBe(true);
		expect(Math.abs(transcript().scrollTop)).toBeLessThanOrEqual(1);
		host.rows.push({
			id: 'live-tail',
			seq: 97,
			role: 'assistant',
			text: 'Newest live reply',
			state: 'streaming',
			tag: 'reply'
		});
		await refresh();
		await expect.element(page.getByText('Newest live reply', { exact: true })).toBeVisible();
		expect(Math.abs(transcript().scrollTop)).toBeLessThanOrEqual(1);
		const tail = host.rows.find((row) => row.id === 'live-tail');
		if (tail === undefined) throw new Error('Missing streaming tail row');
		const streamed = Array.from(
			{ length: 24 },
			(_, index) => `Streamed paragraph ${index + 1}: ${'Streaming detail. '.repeat(8)}`
		);
		host.rows = host.rows.map((row) =>
			row === tail
				? { ...row, text: ['Newest live reply', ...streamed, 'Tail remains visible'].join('\n\n') }
				: row
		);
		await refresh();
		await expect.element(page.getByText('Tail remains visible', { exact: true })).toBeVisible();
		expect(Math.abs(transcript().scrollTop)).toBeLessThanOrEqual(1);
		expect(target.querySelectorAll('[data-role="assistant"]').length).toBeLessThan(96);
		transcript().scrollTop = -300;
		transcript().dispatchEvent(new Event('scroll'));
		await expect
			.element(page.getByRole('button', { name: 'Jump to latest', exact: true }))
			.toBeVisible();
		let anchor: HTMLParagraphElement | undefined;
		await expect
			.poll(() => {
				const viewport = transcript().getBoundingClientRect();
				anchor = [...transcript().querySelectorAll('p')].find((node) => {
					const box = node.getBoundingClientRect();
					return box.height > 0 && box.top >= viewport.top && box.bottom <= viewport.bottom;
				});
				return anchor !== undefined;
			})
			.toBe(true);
		if (anchor === undefined) throw new Error('Missing visible detached transcript anchor');
		const anchored = anchor;
		const anchor_top = anchored.getBoundingClientRect().top;
		host.rows.push({
			id: 'detached-tail',
			seq: 98,
			role: 'assistant',
			text: 'Reply while detached',
			state: null,
			tag: 'reply'
		});
		await refresh();
		await expect.poll(() => target.textContent).toContain('Reply while detached');
		expect(transcript().scrollTop).toBeLessThan(-100);
		expect(Math.abs(anchored.getBoundingClientRect().top - anchor_top)).toBeLessThanOrEqual(1);
		host.rows = host.rows.map((row) =>
			row.id === 'detached-tail'
				? {
						...row,
						text: `Reply while detached\n\n${'Another streamed sentence. '.repeat(100)}\n\nDetached tail complete`
					}
				: row
		);
		await refresh();
		await expect
			.poll(() => Math.abs(anchored.getBoundingClientRect().top - anchor_top))
			.toBeLessThanOrEqual(1);
		await page.getByRole('button', { name: 'Jump to latest', exact: true }).click();
		await expect.poll(() => Math.abs(transcript().scrollTop)).toBeLessThanOrEqual(1);
		await expect.element(page.getByText('Detached tail complete', { exact: true })).toBeVisible();
		await expect
			.element(page.getByRole('button', { name: 'Jump to latest', exact: true }))
			.not.toBeInTheDocument();
	});
});

it('keeps a long question bounded with one readable region and a reachable answer action', async () => {
	const options = Array.from(
		{ length: 28 },
		(_, index) => `Choice ${index + 1}: ${'A considered alternative. '.repeat(5)}`
	);
	await withPanel(
		{
			rows: [
				{
					id: 'question-1',
					seq: 1,
					role: 'assistant',
					text: null,
					state: null,
					tag: 'reply',
					asked: true,
					question: Schema.decodeUnknownSync(AgentQuestion)({
						question: 'Which option would you like?',
						options
					})
				}
			]
		},
		async (host, { target }) => {
			const send = page.getByRole('button', { name: 'Send answer', exact: true });
			await expect.element(send).toBeVisible();
			const card = target.querySelector<HTMLElement>('[data-question="question-1"]');
			const details = target.querySelector<HTMLElement>('[data-question-details]');
			if (card === null || details === null) throw new Error('Missing question card');
			await expect.poll(() => details.scrollHeight > details.clientHeight).toBe(true);
			expect(details.tabIndex).toBe(0);
			details.focus();
			expect(document.activeElement).toBe(details);
			const scroll_top = details.scrollTop;
			await userEvent.keyboard('{PageDown}');
			await expect.poll(() => details.scrollTop).toBeGreaterThan(scroll_top);
			expect(card.getBoundingClientRect().height).toBeLessThanOrEqual(innerHeight * 0.6 + 1);
			expect(target.querySelectorAll('[data-question-details]')).toHaveLength(1);
			await page.getByRole('radio', { name: /Choice 28:/ }).click();
			await expect.element(send).toBeVisible();
			const button = send.element().getBoundingClientRect();
			const bound = card.getBoundingClientRect();
			expect(button.top).toBeGreaterThanOrEqual(bound.top);
			expect(button.bottom).toBeLessThanOrEqual(bound.bottom);
			await send.click();
			await expect
				.poll(() => host.acts.filter((act) => act.callable === 'sys_message.post'))
				.toHaveLength(1);
			expect(host.acts.at(-1)).toMatchObject({
				callable: 'sys_message.post',
				input: { question: 'question-1', text: options[27], now: true }
			});
			await expect.element(page.getByText('Answered', { exact: true })).toBeVisible();
		}
	);
});

it('renders multi-question MCQ, MRQ, and free-text forms and submits structured answers', async () => {
	await withPanel(
		{
			rows: [
				{
					id: 'question-multi',
					seq: 1,
					role: 'assistant',
					text: null,
					state: null,
					tag: 'reply',
					asked: true,
					question: {
						question: 'Invite details needed',
						items: [
							{ prompt: 'Email for Rep A', kind: 'text', placeholder: 'rep@example.com' },
							{ prompt: 'Which team?', kind: 'single', options: ['Sales', 'Operations'] },
							{ prompt: 'Which regions?', kind: 'multiple', options: ['SG, East', 'MY', 'CN'] }
						]
					}
				}
			]
		},
		async (host) => {
			const send = page.getByRole('button', { name: 'Send answer', exact: true });
			await expect.element(send).toBeDisabled();
			await expect.element(page.getByText('0 of 3 answered', { exact: true })).toBeVisible();
			await page.getByPlaceholder('rep@example.com').fill('rep.a@example.com');
			await page.getByRole('radio', { name: /Sales/ }).click();
			await expect.element(page.getByText('2 of 3 answered', { exact: true })).toBeVisible();
			await expect.element(send).toBeDisabled();
			await page.getByRole('checkbox', { name: /SG/ }).click();
			await page.getByRole('checkbox', { name: /MY/ }).click();
			await expect.element(page.getByText('3 of 3 answered', { exact: true })).toBeVisible();
			await expect.element(send).toBeEnabled();
			await send.click();
			await expect
				.poll(() => host.acts.filter((act) => act.callable === 'sys_message.post'))
				.toHaveLength(1);
			expect(host.acts.at(-1)).toMatchObject({
				callable: 'sys_message.post',
				input: {
					question: 'question-multi',
					text: '1. Email for Rep A\nrep.a@example.com\n\n2. Which team?\nSales\n\n3. Which regions?\n["SG, East","MY"]',
					now: true
				}
			});
			await expect.element(page.getByText('Answered', { exact: true })).toBeVisible();
		}
	);
});

it('says a question once when the heading of several repeats the first', async () => {
	const prompt = 'Which customer is this for?';
	await withPanel(
		{
			rows: [
				{
					id: 'question-same',
					seq: 1,
					role: 'assistant',
					text: null,
					state: null,
					tag: 'reply',
					asked: true,
					question: {
						question: prompt,
						items: [
							{ prompt, kind: 'text' },
							{ prompt: 'Which warehouse?', kind: 'single', options: ['North', 'South'] }
						]
					}
				}
			]
		},
		async (_host, { target }) => {
			await expect.element(page.getByText('0 of 2 answered', { exact: true })).toBeVisible();
			const card = target.querySelector<HTMLElement>('[data-question="question-same"]');
			if (card === null) throw new Error('Missing question card');
			const said = () => card.textContent.split(prompt).length - 1;
			expect(said()).toBe(1);
			expect(
				document.getElementById(card.getAttribute('aria-labelledby') ?? '')?.textContent
			).toContain(prompt);
			await page.getByPlaceholder('Your answer').fill('Company A');
			await page.getByRole('radio', { name: /South/ }).click();
			await page.getByRole('button', { name: 'Send answer', exact: true }).click();
			await expect.element(page.getByText('Answered', { exact: true })).toBeVisible();
			expect(said()).toBe(1);
			expect(
				document.getElementById(card.getAttribute('aria-labelledby') ?? '')?.textContent
			).toContain(prompt);
		}
	);
});

it('says how long the work took in the page’s language, not the browser’s', async () => {
	const at = Date.parse('2027-01-01T22:44:59.000Z'),
		rows: AgentRow[] = [
			{
				id: 'asked',
				seq: 1,
				role: 'user',
				text: 'Who owes us?',
				state: 'consumed',
				tag: null,
				at: new Date(at).toISOString()
			},
			{
				id: 'looked',
				seq: 2,
				role: 'tool',
				text: null,
				state: null,
				tag: null,
				at: new Date(at).toISOString(),
				tool: { name: 'data.read', behavior: {}, failed: false, args: '{}', ms: 1000 }
			},
			{
				id: 'told',
				seq: 3,
				role: 'assistant',
				text: 'Nobody.',
				state: null,
				tag: 'reply',
				at: new Date(at + 1000).toISOString()
			}
		];
	const took = async (zh: boolean) => {
		let said = '';
		await withPanel(
			{ rows },
			async (_, { target }) => {
				const summary = () =>
					target.querySelector('[data-role="steps"] summary')?.textContent?.trim() ?? '';
				await expect.poll(summary).not.toBe('');
				said = summary();
			},
			{},
			{ zh }
		);
		return said;
	};
	// the two pages open in one browser, whose own language is neither's to follow
	expect(await took(false)).toContain('Worked for 1s');
	expect(await took(true)).toContain('耗时 1秒');
});

it('shows the current action and mounts the bounded technical list only on request', async () => {
	const steps = Array.from({ length: 18 }, (_, index) => ({
		id: `step-${index + 1}`,
		seq: index + 2,
		role: 'tool' as const,
		text: null,
		state: null,
		tag: null,
		tool: {
			name: 'data.read',
			behavior: {},
			failed: false,
			args: JSON.stringify({ model: `site_check_${index + 1}` }),
			ms: 140,
			...(index === 17 ? { running: true as const } : {})
		}
	}));
	document.documentElement.classList.add('dark');
	try {
		await withPanel(
			{
				status: 'running',
				rows: [
					{
						id: 'u1',
						seq: 1,
						role: 'user',
						text: 'pull all job sites that look sus',
						state: 'consumed',
						tag: null
					},
					...steps
				]
			},
			async (host, { target }) => {
				await expect
					.poll(
						() => target.querySelector<HTMLDetailsElement>('[data-role="steps"] > details') !== null
					)
					.toBe(true);
				const group = target.querySelector<HTMLDetailsElement>('[data-role="steps"] > details');
				const summary = group?.querySelector('summary');
				if (!group || !summary) throw new Error('Missing running step group');
				expect(group.open).toBe(false);
				expect(summary.textContent).toContain('18 steps');
				expect(summary.hasAttribute('data-working')).toBe(true);
				expect(group.querySelector('[data-steps-list]')).toBeNull();
				summary.focus();
				await userEvent.keyboard('{Enter}');
				await expect.poll(() => group.querySelector('[data-steps-list]')).not.toBeNull();
				const listEl = group.querySelector<HTMLElement>('[data-steps-list]');
				if (!listEl) throw new Error('No expanded steps');
				await expect.poll(() => listEl.scrollHeight > listEl.clientHeight).toBe(true);
				expect(listEl.getBoundingClientRect().height).toBeLessThanOrEqual(300);
				summary.click();
				await expect.poll(() => group.querySelector('[data-steps-list]')).toBeNull();

				const modeToggle = target.querySelector<HTMLButtonElement>('[data-agent-mode-toggle]');
				if (modeToggle === null) throw new Error('Missing Agent/Plan mode toggle');
				expect(modeToggle.textContent?.trim()).toBe('Agent');
				modeToggle.click();
				await expect.poll(() => modeToggle.textContent?.trim()).toBe('Plan');
				modeToggle.click();
				await expect.poll(() => modeToggle.textContent?.trim()).toBe('Agent');

				await type('also include inactive sites');
				await expect
					.element(page.getByRole('button', { name: 'Send after task', exact: true }))
					.toBeVisible();
				await expect
					.element(page.getByRole('button', { name: 'Change current task' }))
					.toBeVisible();
				await page.getByRole('button', { name: 'Send after task', exact: true }).click();
				await expect
					.poll(() => host.acts.at(-1)?.input)
					.toMatchObject({
						text: 'also include inactive sites',
						schedule: 'finish'
					});
			}
		);
	} finally {
		document.documentElement.classList.remove('dark');
	}
});

it('keeps a screenshot small on the line of the work, and on its own step once that is open', async () => {
	const shot = (seq: number, files: AgentRow['files'] = []): AgentRow => ({
		id: `shot-${seq}`,
		seq,
		role: 'tool',
		text: null,
		state: null,
		tag: null,
		files,
		tool: { name: 'run_js', behavior: {}, failed: false, args: '{}', ms: 140 }
	});
	const png = (id: string) => ({ id, name: `${id}.png`, mime: 'image/png' });
	await withPanel(
		{
			rows: [
				{ id: 'u1', seq: 1, role: 'user', text: 'open the page', state: 'consumed', tag: null },
				shot(2, [{ ...png('browser-1'), seen: true }]),
				shot(3),
				shot(4, [{ ...png('browser-2'), seen: true }, png('chart')])
			]
		},
		async (_host, { target }) => {
			const names = (root: ParentNode | null | undefined) =>
				[...(root?.querySelectorAll('[data-thumbnail]') ?? [])].map((at) =>
					at.getAttribute('data-thumbnail')
				);
			await expect.poll(() => names(target)).toEqual(['browser-1.png', 'browser-2.png']);
			const group = target.querySelector<HTMLDetailsElement>('[data-role="steps"] > details');
			const summary = group?.querySelector<HTMLElement>('summary');
			if (!group || !summary) throw new Error('Missing step group');
			expect(names(summary)).toHaveLength(2);
			expect(summary.getBoundingClientRect().height).toBeLessThanOrEqual(36);
			// what it made for the person stays outside, as large as before
			expect(target.querySelector('[data-attachment="chart.png"]')).not.toBeNull();
			expect(target.querySelector('[data-attachment="browser-1.png"]')).toBeNull();

			summary.querySelector<HTMLElement>('[data-thumbnail="browser-1.png"]')?.click();
			await expect
				.poll(() => document.querySelector('[role="dialog"]')?.textContent)
				.toContain('browser-1.png');
			expect(group.open).toBe(false);
			await userEvent.keyboard('{Escape}');
			await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

			summary.click();
			await expect.poll(() => group.querySelectorAll('[data-step]').length).toBe(3);
			expect(names(summary)).toEqual([]);
			expect(
				[...group.querySelectorAll('[data-step]')].map((step) =>
					names(step.querySelector('summary'))
				)
			).toEqual([['browser-1.png'], [], ['browser-2.png']]);
		}
	);
});

it('shows a saved decision only after the server claims the call, including after a reload', async () => {
	const card: AgentRow = {
		id: 'held',
		seq: 1,
		role: 'tool',
		text: null,
		state: 'confirm',
		tag: 'confirm',
		call: {
			name: 'request',
			input: { to: 'desk', op: { method: 'POST', path: '/', output: { kind: 'json' } } }
		}
	};
	await withPanel({ rows: [card] }, async (host, { target, refresh, remount }) => {
		const status = () => target.querySelector('[data-role="confirm"] [role="status"]')?.textContent;
		await page.getByRole('button', { name: 'Approve', exact: true }).click();
		await expect.poll(status).toContain('Saving…');
		expect(host.acts.filter((act) => act.callable === 'sys_message.confirm')).toMatchObject([
			{ input: { message: card.id, approve: true } }
		]);
		host.rows = [{ ...card, state: 'approved' }];
		await refresh();
		for (const reload of [false, true]) {
			if (reload) await remount();
			await expect.element(page.getByText('Approved', { exact: true })).toBeVisible();
			await expect.poll(status).toContain('Working on it');
			expect(target.querySelectorAll('[data-role="confirm"] button')).toHaveLength(0);
		}
		expect(host.acts.filter((act) => act.callable === 'sys_message.confirm')).toHaveLength(1);
	});
});

it("brings a sub-agent's held write to the main conversation, named, until its next report", async () => {
	const report = (id: string, seq: number, held: boolean): AgentRow => ({
		id,
		seq,
		role: 'user',
		text: `<task id="helper" state="${held ? 'confirm' : 'completed'}">`,
		state: 'consumed',
		tag: 'report',
		report: { conversation: 'helper', ...(held && { held }) }
	});
	const waiting = report('waits', 1, true);
	const child: AgentRow[] = [
		{
			id: 'brief',
			seq: 1,
			role: 'user',
			text: 'Make the lamp quote',
			state: 'consumed',
			tag: null
		},
		{
			id: 'held',
			seq: 2,
			role: 'tool',
			text: null,
			state: 'confirm',
			tag: 'confirm',
			call: {
				name: 'request',
				input: { to: 'desk', op: { method: 'POST', path: '/', output: { kind: 'json' } } }
			}
		}
	];
	await withPanel(
		{ rows: [waiting], forks: [{ conversation: conversation('idle', 'helper'), rows: child }] },
		async (host, { target, refresh }) => {
			const cards = () =>
				target.querySelectorAll('[data-role="agent-cards"] [data-confirm-agent="helper"]').length;
			await expect.poll(cards).toBe(1);
			await expect.element(page.getByText('Make the lamp quote', { exact: true })).toBeVisible();
			await page.getByRole('button', { name: 'Approve', exact: true }).click();
			await expect
				.poll(() => host.acts)
				.toMatchObject([
					{ callable: 'sys_message.confirm', input: { message: 'held', approve: true } }
				]);
			host.rows = [waiting, report('done', 2, false)];
			await refresh();
			await expect.poll(cards).toBe(0);
		}
	);
});

it('keeps approval ReadTable column widths locked at 0px shift when opening nested structured cells', async () => {
	await withPanel(
		{
			rows: [
				{
					id: 'c1',
					seq: 1,
					role: 'assistant',
					text: null,
					state: 'confirm',
					tag: null,
					call: {
						name: 'act',
						input: {
							acts: {
								'job_assignments.update': [
									{
										set: { status: 'in_progress', note: 'Reopened after audit review' },
										target: { id: '019f6f10-3000-7000-8000-000000000020', revision: 3 }
									},
									{
										set: { status: 'in_progress' },
										target: { id: '019f6f10-3000-7000-8000-000000000021', revision: 4 }
									}
								]
							}
						}
					}
				}
			]
		},
		async (_host, { target }) => {
			await expect.element(page.getByText('Update job assignments')).toBeVisible();
			await page.getByRole('button', { name: /Update job assignments/ }).click();
			await expect.poll(() => target.querySelectorAll('[data-read-table] thead th').length).toBe(2);
			const headers = () =>
				[...target.querySelectorAll<HTMLElement>('[data-read-table] thead th')].map((th) => ({
					left: Math.round(th.getBoundingClientRect().left),
					width: Math.round(th.getBoundingClientRect().width)
				}));
			const before = headers();
			const summaries = [
				...target.querySelectorAll<HTMLElement>('[data-read-table] details summary')
			];
			expect(summaries.length).toBe(4);
			// Open the second column (`target`) with a long UUID and verify zero column width shift
			summaries[1]?.click();
			await expect.poll(() => target.textContent).toContain('019f6f10-3000-7000-8000-000000000020');
			expect(headers()).toEqual(before);
			// Open the first column (`set`) too and verify columns remain locked
			summaries[0]?.click();
			await expect.poll(() => target.textContent).toContain('Reopened after audit review');
			expect(headers()).toEqual(before);
		}
	);
});

it('keeps 0px layout shift across the entire new-message classifier lifecycle (local -> pending -> wait decision -> queued -> running)', async () => {
	const history: AgentRow[] = Array.from({ length: 12 }, (_, index) => ({
		id: `hist-${index + 1}`,
		seq: index + 1,
		role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
		text:
			index % 2 === 0
				? `Earlier question ${index + 1}`
				: `Earlier answer ${index + 1} with enough text to fill the viewport cleanly.`,
		state: index % 2 === 0 ? ('consumed' as const) : null,
		tag: index % 2 === 0 ? null : ('reply' as const)
	}));
	await withPanel({ rows: history }, async (host, { target, refresh }) => {
		const composer = () => target.querySelector<HTMLElement>('[data-agent-composer]');
		const latestUser = () => [...target.querySelectorAll<HTMLElement>('[data-role="user"]')].at(-1);
		const prevReply = () =>
			[...target.querySelectorAll<HTMLElement>('[data-role="assistant"]')].at(-1);
		await expect.poll(() => prevReply() !== undefined).toBe(true);
		const composerBefore = composer()?.getBoundingClientRect().top;

		// Frame 1: user sends a new message (optimistic local row)
		await message().fill('ok nvm update it');
		await userEvent.keyboard('{Enter}');
		await expect.poll(() => latestUser()?.textContent).toContain('ok nvm update it');
		const top1 = Math.round(latestUser()?.getBoundingClientRect().top ?? -1);
		const height1 = Math.round(latestUser()?.getBoundingClientRect().height ?? -1);
		const prevTop1 = Math.round(prevReply()?.getBoundingClientRect().top ?? -1);
		expect(composer()?.getBoundingClientRect().top).toBe(composerBefore);

		// Frame 2: server stores message in `pending` state while SmartThrottle classifier runs
		await expect.poll(() => host.rows.at(-1)?.text).toBe('ok nvm update it');
		const storedId = host.rows.at(-1)?.id;
		if (storedId === undefined) throw new Error('Missing stored message');
		host.rows = host.rows.map((row) =>
			row.id === storedId ? { ...row, state: 'pending' as const } : row
		);
		await refresh();
		await expect.element(page.getByText('reading…')).toBeVisible();
		expect(Math.round(latestUser()?.getBoundingClientRect().top ?? -1)).toBe(top1);
		expect(Math.round(latestUser()?.getBoundingClientRect().height ?? -1)).toBe(height1);
		expect(Math.round(prevReply()?.getBoundingClientRect().top ?? -1)).toBe(prevTop1);
		expect(composer()?.getBoundingClientRect().top).toBe(composerBefore);
		expect(target.querySelectorAll('[data-role="decision"]')).toHaveLength(0);

		// Frame 3: classifier admits message (`queued` before turn starts)
		host.rows = host.rows.map((row) =>
			row.id === storedId ? { ...row, state: 'queued' as const } : row
		);
		await refresh();
		expect(Math.round(latestUser()?.getBoundingClientRect().top ?? -1)).toBe(top1);
		expect(Math.round(latestUser()?.getBoundingClientRect().height ?? -1)).toBe(height1);
		expect(Math.round(prevReply()?.getBoundingClientRect().top ?? -1)).toBe(prevTop1);
		expect(composer()?.getBoundingClientRect().top).toBe(composerBefore);

		// Frame 4: turn runs (`consumed` + `status: 'running'`)
		host.status = 'running';
		host.rows = host.rows.map((row) =>
			row.id === storedId
				? { ...row, state: 'consumed' as const, at: new Date().toISOString() }
				: row
		);
		await refresh();
		await expect.poll(() => target.querySelectorAll('[data-thinking]').length).toBe(1);
		expect(Math.round(latestUser()?.getBoundingClientRect().top ?? -1)).toBe(top1);
		expect(Math.round(latestUser()?.getBoundingClientRect().height ?? -1)).toBe(height1);
		expect(Math.round(prevReply()?.getBoundingClientRect().top ?? -1)).toBe(prevTop1);
		expect(composer()?.getBoundingClientRect().top).toBe(composerBefore);
	});
});

it('shows the per-run notification bell beside Stop only while running and toggles sys_conversation.set_notify', async () => {
	await withPanel({ status: 'idle' }, async (host, { refresh }) => {
		await expect
			.element(page.getByRole('button', { name: 'Notify me when done' }))
			.not.toBeInTheDocument();
		host.status = 'running';
		await refresh();
		const bell = page.getByRole('button', { name: 'Notify me when done' });
		await expect.element(bell).toBeVisible();
		await expect.element(bell).toHaveAttribute('aria-pressed', 'false');
		await bell.click();
		await expect
			.poll(() => host.acts.find((act) => act.callable === 'sys_conversation.set_notify'))
			.toMatchObject({
				callable: 'sys_conversation.set_notify',
				input: { conversation: ID, notify: true }
			});
		const cancel = page.getByRole('button', { name: 'Cancel completion notification' });
		await expect.element(cancel).toBeVisible();
		await expect.element(cancel).toHaveAttribute('aria-pressed', 'true');
		await cancel.click();
		await expect
			.poll(() => host.acts.filter((act) => act.callable === 'sys_conversation.set_notify').length)
			.toBe(2);
		expect(host.acts.at(-1)).toMatchObject({
			callable: 'sys_conversation.set_notify',
			input: { conversation: ID, notify: false }
		});
	});
});

it.each([320, 375, 390])('keeps composer controls reachable at %i px', async (width) => {
	await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true });
	try {
		await withPanel({ status: 'running', multiple_models: true }, async (_host, { target }) => {
			await page.viewport(width, 760);
			await expect.poll(() => target.clientHeight).toBe(760);
			expect(innerWidth).toBe(width);
			expect(matchMedia('(pointer: coarse)').matches).toBe(true);
			await type('Also include upcoming renewals');
			const form = target.querySelector<HTMLFormElement>('[data-agent-composer] form');
			const modeToggle = target.querySelector<HTMLButtonElement>('[data-agent-mode-toggle]');
			const session = target.querySelector<HTMLButtonElement>('[data-rail-toggle]');
			const schedule = target.querySelector<HTMLButtonElement>('[data-agent-schedule]');
			const notify = target.querySelector<HTMLButtonElement>('[data-agent-notify]');
			if (!form || !modeToggle || !session || !schedule || !notify)
				throw new Error('Missing composer controls');
			const formRect = form.getBoundingClientRect();
			expect(formRect.left).toBeGreaterThanOrEqual(0);
			expect(formRect.right).toBeLessThanOrEqual(width);
			for (const el of form.querySelectorAll('button')) {
				const rect = el.getBoundingClientRect();
				expect(rect.left).toBeGreaterThanOrEqual(formRect.left - 1);
				expect(rect.right).toBeLessThanOrEqual(formRect.right + 1);
				expect(rect.bottom).toBeLessThanOrEqual(innerHeight);
				expect(
					document
						.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
						?.closest('button')
				).toBe(el);
			}
			for (const el of [modeToggle, session, schedule, notify]) {
				const rect = el.getBoundingClientRect();
				expect(rect.height).toBeGreaterThanOrEqual(36);
				expect(rect.width).toBeGreaterThanOrEqual(36);
			}
			expect(modeToggle.getBoundingClientRect().width).toBeGreaterThan(
				modeToggle.getBoundingClientRect().height
			);
			await page.getByRole('button', { name: 'Session', exact: true }).click();
			await expect.element(page.getByRole('combobox', { name: /Model/ })).toBeVisible();
			await expect
				.poll(() => target.querySelector('[data-agent-rail]')?.textContent)
				.toContain('Context');
			await userEvent.keyboard('{Escape}');
			await expect
				.element(message())
				.toHaveAttribute('data-value', 'Also include upcoming renewals');
		});
	} finally {
		await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
	}
});

it('Tab leaves the message for the attachment control without changing how the task runs', async () => {
	await withPanel({}, async (host, { target }) => {
		await message().fill('Review my draft');
		await userEvent.keyboard('{Tab}');
		expect(document.activeElement?.getAttribute('aria-label')).toBe('Attach media or files');
		expect(target.querySelector('[data-agent-mode-toggle]')?.getAttribute('aria-pressed')).toBe(
			'false'
		);
		await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
		await expect.element(message()).toHaveFocus();
		expect(host.acts).toHaveLength(0);
	});
});

it('keeps a newer draft separate from a late rejection and recovers both without resending', async () => {
	const pending = Promise.withResolvers<void>();
	await withPanel({ post_gate: pending.promise, reject_post: true }, async (host, { remount }) => {
		try {
			await message().fill('first request');
			await userEvent.keyboard('{Enter}');
			await expect.poll(() => host.acts.length).toBe(1);
			await message().fill('a different request');
			pending.resolve();
			await expect.element(page.getByText('Send declined', { exact: false })).toBeVisible();
			await expect.element(message()).toHaveAttribute('data-value', 'a different request');
			await remount();
			await expect.element(message()).toHaveAttribute('data-value', 'a different request');
			await page.getByRole('button', { name: 'Restore draft' }).click();
			await expect.element(message()).toHaveAttribute('data-value', 'first request');
			await expect.element(message()).toHaveFocus();
			await page.getByRole('button', { name: 'Restore draft' }).click();
			await expect.element(message()).toHaveAttribute('data-value', 'a different request');
			await page.getByRole('button', { name: 'Discard draft' }).click();
			await expect
				.element(page.getByRole('button', { name: 'Restore draft' }))
				.not.toBeInTheDocument();
			await expect.element(message()).toHaveAttribute('data-value', 'a different request');
			expect(host.acts).toHaveLength(1);
			expect(host.rows).toHaveLength(0);
		} finally {
			pending.resolve();
		}
	});
});

it('keeps the file and returns focus on upload refusal, then posts once on explicit retry', async () => {
	await withPanel({}, async (host, { target }) => {
		await message().fill('Check evidence');
		const input = target.querySelector<HTMLInputElement>('input[type=file]');
		if (!input) throw new Error('No file input');
		const files = new DataTransfer();
		files.items.add(new File(['hello'], 'evidence.txt', { type: 'text/plain' }));
		input.files = files.files;
		input.dispatchEvent(new Event('change', { bubbles: true }));
		await expect.poll(() => host.uploads).toBe(1);
		await page.getByRole('button', { name: 'Send', exact: true }).click();
		await expect.element(page.getByText('evidence.txt: Upload interrupted')).toBeVisible();
		await expect.element(message()).toHaveAttribute('data-value', 'Check evidence');
		expect(host.acts).toHaveLength(0);
		await expect.element(message()).toHaveFocus();
		await userEvent.keyboard('{Enter}');
		await expect.poll(() => host.rows.length).toBe(1);
		expect(host.uploads).toBe(2);
		expect(host.acts).toHaveLength(1);
		expect(host.acts[0]?.input).toMatchObject({
			text: 'Check evidence',
			attachments: [{ id: '019f6f10-3000-7000-8000-000000000022' }]
		});
	});
});

it.each([320, 375, 390, 1100])(
	'offers both task actions together and keeps a deferred request readable at %i px',
	async (width) => {
		const touch = width < 1000;
		const zh = width === 375;
		const dark = width === 390 || width === 375;
		await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: touch });
		document.documentElement.classList.toggle('dark', dark);
		try {
			await withPanel(
				{
					status: 'running',
					multiple_models: true,
					rows: [
						{
							id: 'u1',
							seq: 1,
							role: 'user',
							text: zh ? '请核对即将续订的合同' : 'Check upcoming contract renewals',
							state: 'consumed',
							tag: null
						},
						{
							id: 's1',
							seq: 2,
							role: 'user',
							text:
								(zh ? '导出待审核的合同' : 'Export contracts for review') + ' — ' + 'A'.repeat(160),
							state: 'scheduled',
							tag: 'scheduled'
						}
					]
				},
				async (_host, { target }) => {
					await page.viewport(width, 760);
					await expect.poll(() => target.clientHeight).toBe(760);
					expect(innerWidth).toBe(width);
					expect(matchMedia('(pointer: coarse)').matches).toBe(touch);
					await page
						.getByRole('textbox', { name: zh ? '消息' : 'Message', exact: true })
						.fill(zh ? '仅包括本季度的合同' : 'Only include this quarter');
					const later = target.querySelector<HTMLElement>('[data-agent-queue-after]');
					const change = target.querySelector<HTMLElement>(
						'[data-agent-composer] button[type=submit]'
					);
					const text = target.querySelector<HTMLElement>('[data-scheduled] [title]');
					if (!later || !change || !text) throw new Error('Missing task controls');
					expect(later.innerText.trim()).toBe(zh ? '完成后发送' : 'Send after task');
					expect(change.innerText.trim()).toBe(zh ? '修改当前任务' : 'Change current task');
					expect(change.scrollWidth).toBeLessThanOrEqual(change.clientWidth);
					expect(later.scrollWidth).toBeLessThanOrEqual(later.clientWidth);
					expect(later.getBoundingClientRect().y).toBe(change.getBoundingClientRect().y);
					expect(text.getBoundingClientRect().width).toBeGreaterThan(80);
					expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
					for (const button of target.querySelectorAll<HTMLElement>(
						'[data-agent-composer] button'
					)) {
						const rect = button.getBoundingClientRect();
						if (touch) {
							expect(rect.height, button.outerHTML).toBeGreaterThanOrEqual(36);
							expect(rect.width, button.outerHTML).toBeGreaterThanOrEqual(36);
						}
						expect(rect.right).toBeLessThanOrEqual(width);
						expect(rect.left).toBeGreaterThanOrEqual(0);
						expect(rect.bottom).toBeLessThanOrEqual(innerHeight);
						expect(
							document
								.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
								?.closest('button')
						).toBe(button);
					}
				},
				{},
				{ zh }
			);
		} finally {
			document.documentElement.classList.remove('dark');
			await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
		}
	}
);

it('does not restore a cancelled message after a delayed rejection', async () => {
	const pending = Promise.withResolvers<void>();
	await withPanel(
		{ status: 'running', post_gate: pending.promise, reject_post: true },
		async (host, { target }) => {
			try {
				await type('Do not restore this request');
				await page.getByRole('button', { name: 'Send after task' }).click();
				await expect.poll(() => host.acts.length).toBe(1);
				await page.getByRole('button', { name: 'Remove', exact: true }).click();
				await expect.poll(() => list('scheduled')).toBeNull();
				await message().fill('Keep only this draft');
				pending.resolve();
				host.reject_post = false;
				await userEvent.keyboard('{Enter}');
				await expect.poll(() => host.rows[0]?.text).toBe('Keep only this draft');
				expect(host.acts).toHaveLength(2);
				expect(target.querySelector('[role=alert]')).toBeNull();
				expect(target.querySelector('[data-composer-dock]')).toBeNull();
			} finally {
				pending.resolve();
			}
		}
	);
});

it.each([320, 390])(
	'opens message actions on a phone and keeps the active draft at %i px',
	async (width) => {
		await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true });
		await cdp().send('Emulation.setEmulatedMedia', {
			features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
		});
		document.documentElement.classList.toggle('dark', width === 390);
		try {
			await withPanel(
				{
					rows: [
						{
							id: 'm1',
							seq: 1,
							role: 'user',
							at: '2026-12-13T09:22:00Z',
							text: 'Which contracts need a decision before Friday?',
							state: 'consumed',
							tag: null
						},
						{
							id: 'm2',
							seq: 2,
							role: 'assistant',
							text: '**Two renewals need review.** Both are waiting for your approval.\n\n**Atlas Supply** · Wednesday\nThe new quote is 4% higher. The notice period stays at 30 days.\n\n**North Pier** · Thursday\nThe supplier removed the price cap. The revised agreement is missing a signature.',
							state: null,
							tag: null
						}
					]
				},
				async (host, { target }) => {
					await page.viewport(width, 720);
					await expect.poll(() => target.clientHeight).toBe(720);
					expect(innerWidth).toBe(width);
					expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
					await type('Draft a reply for each one');
					const menu = target.querySelector<HTMLButtonElement>('[data-role=user] [data-row-menu]');
					if (!menu) throw new Error('No message menu');
					expect(menu.getBoundingClientRect().height).toBeGreaterThanOrEqual(36);
					menu.click();
					await expect.element(page.getByRole('menuitem', { name: 'Edit message' })).toBeVisible();
					await userEvent.keyboard('{Escape}');
					await expect
						.element(message())
						.toHaveAttribute('data-value', 'Draft a reply for each one');
					expect(host.acts).toHaveLength(0);
					await page.viewport(width, 410);
					await expect.poll(() => target.clientHeight).toBe(410);
					await message().fill('Please review\n' + 'A'.repeat(140));
					const send = target.querySelector('[data-agent-composer] button[type=submit]');
					if (!send) throw new Error('No send button');
					expect(innerHeight).toBe(410);
					expect(send.getBoundingClientRect().bottom).toBeLessThanOrEqual(innerHeight);
					expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
				}
			);
			await withPanel(
				{},
				async (_host, { target }) => {
					await page.viewport(width, 720);
					await expect.poll(() => target.clientHeight).toBe(720);
					await expect
						.element(page.getByRole('heading', { name: 'What would you like to work on?' }))
						.toBeVisible();
					expect(target.querySelector('[data-agent-empty]')?.textContent).toContain('type @');
					await expect.element(message()).toHaveAttribute('data-value', '');
				},
				{ conversation: null }
			);
		} finally {
			document.documentElement.classList.remove('dark');
			await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
			await cdp().send('Emulation.setEmulatedMedia', { features: [] });
		}
	}
);

it('includes 3D and archive inputs in the picker and recognizes files without a browser media type', async () => {
	await withPanel({}, async (host, { target }) => {
		const input = target.querySelector<HTMLInputElement>('input[type=file]');
		if (!input) throw new Error('No file input');
		const data = new DataTransfer();
		for (const ext of ['glb', 'gltf', 'zip', 'csv']) {
			expect(input.accept.split(',')).toContain('.' + ext);
			data.items.add(new File(['fixture'], 'sample.' + ext));
		}
		input.files = data.files;
		input.dispatchEvent(new Event('change', { bubbles: true }));
		await expect.poll(() => host.uploads).toBe(4);
		expect(host.acts).toHaveLength(0);
	});
});

it('keeps the draft and the caret when the network drops a send, then posts once when it is sent again', async () => {
	await withPanel({ offline: true }, async (host, { target }) => {
		await message().fill('Summarize the open renewals');
		await userEvent.keyboard('{Enter}');
		await expect
			.element(page.getByRole('alert'))
			.toHaveTextContent('The workspace could not be reached.');
		await expect.element(message()).toHaveAttribute('data-value', 'Summarize the open renewals');
		await expect.element(message()).toHaveFocus();
		expect(target.querySelector('[data-role="user"]')).toBeNull();
		expect(host.acts).toEqual([]);
		expect(host.rows).toEqual([]);
		host.offline = false;
		await userEvent.keyboard('{Enter}');
		await expect
			.poll(() => host.rows.map((row) => row.text))
			.toEqual(['Summarize the open renewals']);
		// the stored message takes the optimistic row's place
		await expect
			.poll(() => target.querySelector('[data-role="user"]')?.getAttribute('aria-busy'))
			.toBeNull();
		expect(target.querySelectorAll('[data-role="user"]')).toHaveLength(1);
		expect(target.querySelector('[role=alert]')).toBeNull();
		await expect.element(message()).toHaveAttribute('data-value', '');
		expect(host.acts).toMatchObject([
			{ callable: 'sys_message.post', input: { text: 'Summarize the open renewals' } }
		]);
	});
});

/** The live stream's transport: each connection greets once the client listens, as the host does. */
class Source implements EventSourceLike {
	#listener: EventSourceLike['onmessage'] = null;
	onerror: EventSourceLike['onerror'] = null;
	closed = false;
	readonly #name: string;
	constructor(opened: Source[]) {
		this.#name = `connection-${opened.push(this)}`;
	}
	get onmessage(): EventSourceLike['onmessage'] {
		return this.#listener;
	}
	set onmessage(listener: EventSourceLike['onmessage']) {
		this.#listener = listener;
		this.send(JSON.stringify({ t: 'hello', conn: this.#name, v: 0 }));
	}
	send(data: string) {
		this.#listener?.(new MessageEvent('message', { data }));
	}
	close() {
		this.closed = true;
	}
}

it('a reply that arrives in lumps grows a line or so at a time, and the composer never moves', async () => {
	const sources: Source[] = [];
	const said = [
		'**Three customers** owe us money past its due date, and all of it is more than a month late. ',
		'The largest is Atlas Supply with four invoices, and North Pier has promised to pay on Friday. ',
		'I checked every invoice against the payments received up to this morning.\n\n| Customer | Due |\n| --- | --- |\n',
		'| Atlas Supply | 12,400.00 |\n| North Pier | 3,150.00 |\n| Juniper | 980.00 |\n\nShall I write the three reminders?'
	].map((part, i) => (i < 2 ? part.repeat(4) : part));
	const history = Array.from({ length: 12 }, (_, i): AgentRow => ({
		id: `r${i}`,
		seq: i + 1,
		role: i % 2 === 0 ? 'user' : 'assistant',
		text: 'Which invoices are open for this customer, and since when? '.repeat(3),
		state: i % 2 === 0 ? 'consumed' : null,
		tag: i % 2 === 0 ? null : 'reply'
	}));
	await withPanel(
		{ status: 'running', rows: history, stream: (data) => sources.at(-1)?.send(data) },
		async (host, { target, refresh }) => {
			await expect.poll(() => target.querySelectorAll('[data-role]').length).toBeGreaterThan(3);
			const composer = target.querySelector('[data-agent-composer]');
			if (composer === null) throw new Error('Missing composer');
			const frames: {
				readonly at: number;
				readonly top: number;
				readonly height: number;
				readonly said: number;
			}[] = [];
			let sampling = true;
			const sample = (at: number) => {
				const reply = target.querySelector('[data-streaming]');
				frames.push({
					at,
					top: composer.getBoundingClientRect().top,
					height: reply?.getBoundingClientRect().height ?? 0,
					said: reply?.textContent.length ?? 0
				});
				if (sampling) requestAnimationFrame(sample);
			};
			let text = '';
			for (const lump of said) {
				text += lump;
				host.rows = [
					...history,
					{ id: 'reply', seq: 50, role: 'assistant', text, state: 'streaming', tag: 'reply' }
				];
				await refresh();
				if (frames.length === 0) {
					await expect.poll(() => target.querySelector('[data-streaming]')).not.toBeNull();
					sample(performance.now());
				}
				// the next piece lands some 36 frames on, as a model sends them
				const until = frames.length + 36;
				await expect.poll(() => frames.length, { interval: 16 }).toBeGreaterThan(until);
			}
			await expect.element(page.getByText('Shall I write the three reminders?')).toBeVisible();
			sampling = false;
			const grown = frames.slice(1).map((frame, i) => frame.height - (frames[i]?.height ?? 0));
			expect(new Set(frames.map((frame) => frame.top)).size, 'composer positions').toBe(1);
			// the text keeps its pace through a frame a busy machine drops: the next one shows what both were due
			const due = frames
				.slice(1)
				.map((frame, i) => Math.max(1, (frame.at - (frames[i]?.at ?? 0)) / (1000 / 60)));
			expect(
				Math.max(...grown.map((by, i) => by / (due[i] ?? 1))),
				'most a frame adds'
			).toBeLessThan(90);
			expect(Math.min(...grown), 'the reply never shrinks').toBeGreaterThan(-1);
			expect(
				new Set(frames.map((frame) => frame.said)).size,
				'steps the text grew in'
			).toBeGreaterThan(40);
		},
		{},
		{ open_stream: () => new Source(sources) }
	);
});

it('a reply cut off by a dropped stream finishes in its own row when the stream reopens, and nothing is sent twice', async () => {
	const sources: Source[] = [];
	await withPanel(
		{ stream: (data) => sources.at(-1)?.send(data) },
		async (host, { target, refresh }) => {
			// the stream is up once the transcript's view has answered on it
			await expect.poll(() => host.loads ?? 0).toBeGreaterThan(0);
			await message().fill('Which contracts renew this month?');
			await userEvent.keyboard('{Enter}');
			await expect.poll(() => host.rows[0]?.state).toBe('queued');
			await expect
				.poll(() => target.querySelector('[data-role="user"]')?.getAttribute('aria-busy'))
				.toBeNull();
			// the turn takes the message and starts its reply
			host.status = 'running';
			host.rows = host.rows.map((row) => ({
				...row,
				state: 'consumed',
				at: new Date().toISOString()
			}));
			host.rows.push({
				id: 'reply',
				seq: 200,
				role: 'assistant',
				text: 'Two contracts renew',
				state: 'streaming',
				tag: 'reply'
			});
			await refresh();
			await expect.element(page.getByText('Two contracts renew', { exact: true })).toBeVisible();
			const reply = target.querySelector('[data-role="assistant"]');
			if (reply === null) throw new Error('Missing streaming reply');
			expect(reply.hasAttribute('data-streaming')).toBe(true);
			// the connection drops, and the host finishes the reply while it is down
			sources[0]?.onerror?.(new Event('error'));
			host.status = 'idle';
			host.rows = host.rows.map((row) =>
				row.id === 'reply'
					? {
							...row,
							text: 'Two contracts renew this month: Atlas Supply and North Pier.',
							state: null
						}
					: row
			);
			// the browser reports the network back: the client reopens its stream, and its views register again
			await expect
				.poll(() => {
					window.dispatchEvent(new Event('online'));
					return sources.length;
				})
				.toBe(2);
			await expect
				.element(
					page.getByText('Two contracts renew this month: Atlas Supply and North Pier.', {
						exact: true
					})
				)
				.toBeVisible();
			expect(sources[0]?.closed).toBe(true);
			// one reply, in the element that was streaming: the finished row is the same row
			expect(target.querySelectorAll('[data-role="assistant"]')).toHaveLength(1);
			expect(target.querySelector('[data-role="assistant"]')).toBe(reply);
			expect(reply.hasAttribute('data-streaming')).toBe(false);
			expect(target.querySelectorAll('[data-role="user"]')).toHaveLength(1);
			expect(host.acts).toMatchObject([
				{ callable: 'sys_message.post', input: { text: 'Which contracts renew this month?' } }
			]);
		},
		{},
		{ open_stream: () => new Source(sources) }
	);
});

it('Resume restarts a stopped turn once and hands the caret back to the message', async () => {
	await withPanel(
		{
			status: 'stopped',
			rows: [
				{
					id: 'u1',
					seq: 1,
					role: 'user',
					text: 'Check upcoming contract renewals',
					state: 'consumed',
					tag: null
				},
				{
					id: 'a1',
					seq: 2,
					role: 'assistant',
					text: 'Two renewals so far',
					state: null,
					tag: 'cut'
				}
			]
		},
		async (host, { target }) => {
			await expect
				.poll(() => target.querySelector('[data-stopped]')?.textContent)
				.toContain('Stopped.');
			await page.getByRole('button', { name: 'Resume', exact: true }).click();
			await expect
				.poll(() => host.acts)
				.toMatchObject([{ callable: 'sys_conversation.resume', input: { conversation: ID } }]);
			// Resume is Stop once the turn runs: the caret is in the message, never left on that button
			await expect.element(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
			await expect.element(message()).toHaveFocus();
			expect(target.querySelector('[data-stopped]')).toBeNull();
			expect(host.acts).toHaveLength(1);
		}
	);
});

it('offers Retry when a conversation cannot load, reads it once more and shows its messages', async () => {
	await withPanel(
		{
			unreadable: true,
			rows: [
				{
					id: 'u1',
					seq: 1,
					role: 'user',
					text: 'Check upcoming contract renewals',
					state: 'consumed',
					tag: null
				},
				{
					id: 'a1',
					seq: 2,
					role: 'assistant',
					text: 'Two renewals need review.',
					state: null,
					tag: 'reply'
				}
			]
		},
		async (host, { target }) => {
			await expect
				.element(page.getByRole('alert'))
				.toHaveTextContent('The conversation could not load. Retry');
			expect(host.loads).toBeUndefined();
			host.unreadable = false;
			await page.getByRole('button', { name: 'Retry', exact: true }).click();
			await expect
				.element(page.getByText('Two renewals need review.', { exact: true }))
				.toBeVisible();
			await expect
				.element(page.getByText('Check upcoming contract renewals', { exact: true }))
				.toBeVisible();
			expect(target.querySelector('[role=alert]')).toBeNull();
			expect(host.loads).toBe(1);
			expect(host.acts).toEqual([]);
		}
	);
});

it('on a keyboard Shift+Enter is a new line, the Enter that confirms an IME composition sends nothing, and Enter sends once', async () => {
	await withPanel({}, async (host) => {
		await message().fill('Draft the renewal notice');
		await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
		await expect.element(message()).toHaveAttribute('data-value', 'Draft the renewal notice\n');
		// Chromium marks the confirming key as composing; Safari reports it after the composition ended, as key code 229
		for (const composing of [true, false]) {
			const confirm = new KeyboardEvent('keydown', {
				key: 'Enter',
				keyCode: 229,
				isComposing: composing,
				bubbles: true,
				cancelable: true
			});
			message().element().dispatchEvent(confirm);
			expect(confirm.defaultPrevented).toBe(false);
		}
		await expect.element(message()).toHaveAttribute('data-value', 'Draft the renewal notice\n');
		expect(host.acts).toEqual([]);
		await userEvent.keyboard('{Enter}');
		await expect
			.poll(() => host.acts)
			.toMatchObject([
				{ callable: 'sys_message.post', input: { text: 'Draft the renewal notice' } }
			]);
		await expect.element(message()).toHaveAttribute('data-value', '');
		expect(host.acts).toHaveLength(1);
	});
});

it.each([390, 1100])(
	'reaches Approve on a confirmation card from the message by keyboard and reports its status at %i px',
	async (width) => {
		await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: width < 1000 });
		try {
			await withPanel(
				{
					rows: [
						{
							id: 'held',
							seq: 1,
							role: 'tool',
							text: null,
							state: 'confirm',
							tag: 'confirm',
							call: {
								name: 'request',
								input: { to: 'desk', op: { method: 'POST', path: '/', output: { kind: 'json' } } }
							}
						}
					]
				},
				async (host, { target }) => {
					await page.viewport(width, 760);
					await expect.poll(() => target.clientHeight).toBe(760);
					expect(innerWidth).toBe(width);
					const approve = page.getByRole('button', { name: 'Approve', exact: true });
					await expect.element(approve).toBeVisible();
					expect(target.querySelector('[data-role="confirm"] [role="status"]')).toBeNull();
					// a touch screen leaves the caret out of the message until the person puts it there
					message().element().focus();
					await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
					await expect.element(approve).toHaveFocus();
					await userEvent.keyboard('{Enter}');
					await expect
						.poll(() => target.querySelector('[data-role="confirm"] [role="status"]')?.textContent)
						.toContain('Saving…');
					await expect
						.poll(() => host.acts)
						.toMatchObject([
							{ callable: 'sys_message.confirm', input: { message: 'held', approve: true } }
						]);
				}
			);
		} finally {
			await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
		}
	}
);

it('keeps the answers of a card longer than the panel in view as it scrolls', async () => {
	const card: AgentRow = {
		id: 'held',
		seq: 1,
		role: 'tool',
		text: null,
		state: 'confirm',
		tag: 'confirm',
		call: {
			name: 'request',
			input: { to: 'desk', op: { method: 'POST', path: '/', output: { kind: 'json' } } }
		}
	};
	await withPanel({ rows: [card] }, async (_, { target }) => {
		const approve = page.getByRole('button', { name: 'Approve', exact: true });
		await expect.element(approve).toBeVisible();
		const held = target.querySelector<HTMLElement>('[data-role="confirm"]');
		const port = target.querySelector<HTMLElement>('[data-agent-transcript]');
		if (held === null || port === null) throw new Error('No confirmation card');
		held.style.minHeight = '2000px';
		for (const block of ['start', 'center', 'end'] as const) {
			held.scrollIntoView({ block });
			await expect
				.poll(() => {
					const answer = approve.element().getBoundingClientRect(),
						view = port.getBoundingClientRect();
					return answer.top >= view.top && answer.bottom <= view.bottom;
				})
				.toBe(true);
		}
	});
});

it('keeps composer messages, confirmation actions and draft text at AA contrast in light and dark', async () => {
	try {
		for (const dark of [false, true]) {
			document.documentElement.classList.toggle('dark', dark);
			await withPanel(
				{
					rows: [
						{
							id: 'u1',
							seq: 1,
							role: 'user',
							text: 'Send the supplier notice',
							state: 'consumed',
							tag: null
						},
						{
							id: 'a1',
							seq: 2,
							role: 'assistant',
							text: 'Ready to send once you approve.',
							state: null,
							tag: 'reply'
						},
						{
							id: 'held',
							seq: 3,
							role: 'tool',
							text: null,
							state: 'confirm',
							tag: 'confirm',
							call: {
								name: 'request',
								input: {
									to: 'desk',
									op: { method: 'POST', path: '/notice', output: { kind: 'json' } }
								}
							}
						}
					]
				},
				async (_host, { target }) => {
					await expect
						.element(page.getByRole('button', { name: 'Approve', exact: true }))
						.toBeVisible();
					await message().fill('Confirm recipient before sending');
					for (const animation of document.getAnimations()) animation.finish();
					await tick();
					const page_color = getComputedStyle(document.documentElement).backgroundColor;
					const canvas = alpha(page_color) === 255 ? page_color : dark ? 'black' : 'white';
					const texts = [
						...target.querySelectorAll<HTMLElement>(
							'p, a, button, textarea, span, code, strong, h1, h2, h3'
						)
					].filter(
						(element) =>
							element.checkVisibility() &&
							!element.matches(':disabled, [aria-disabled="true"]') &&
							!element.closest('.sr-only') &&
							(element instanceof HTMLTextAreaElement
								? element.value !== ''
								: [...element.childNodes].some(
										(node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim() !== ''
									))
					);
					expect(texts.length).toBeGreaterThanOrEqual(5);
					for (const element of texts) {
						const style = getComputedStyle(element);
						const background = painted_background(element, canvas);
						const size = parseFloat(style.fontSize);
						const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
						expect(
							contrast(style.color, background, canvas),
							`${dark ? 'dark' : 'light'} <${element.localName}> ${element instanceof HTMLTextAreaElement ? element.value : element.textContent?.trim().slice(0, 40)} (${style.color} on ${background})`
						).toBeGreaterThanOrEqual(large ? 3 : 4.5);
					}
				}
			);
		}
	} finally {
		document.documentElement.classList.remove('dark');
	}
});
