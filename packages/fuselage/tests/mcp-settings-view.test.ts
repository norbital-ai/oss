// @vitest-environment happy-dom
// An MCP server's settings: its address goes into the connection's configuration, its tools are shown as the
// administrator has seen them, a new tool cannot be chosen before it is looked at, and "Use these tools" says they were.
import '../../fuselage-cli/src/test/dom.ts';
import { Effect, Layer, ManagedRuntime, Option, Schema } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import type { McpLinkTool, McpLinkTools } from '@norbital-ai/host-api';
import type { Value } from '@norbital-ai/store/kind';
import type { Json } from '../src/decl/values.ts';
import McpSettings from '../src/shell/integration/McpSettings.svelte';
import { reactive } from './support/reactive.svelte.ts';
import { required } from './support/required.ts';

const views: (() => Promise<void>)[] = [];
let dispose: (() => Promise<void>) | undefined;
beforeEach(() => {
	dispose = mount_edge(ManagedRuntime.make(Layer.empty));
});
afterEach(async () => {
	for (const close of views.splice(0)) await close();
	await dispose?.();
});
const settle = async () => {
	for (let turn = 0; turn < 5; turn++) {
		await tick();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		flushSync();
	}
};
const tool = (name: string, state: McpLinkTool['state'], read_only = false): McpLinkTool => ({
	name,
	description: `${name}: first line\nsecond line`,
	input: { type: 'object' },
	read_only,
	state
});

function show(listing: McpLinkTools | null, configuration: { readonly [field: string]: Json }) {
	const state = reactive<{ value: { readonly [field: string]: Json } }>({ value: configuration });
	const approved: (readonly string[])[] = [];
	let refreshed = 0;
	const seen = (given: McpLinkTools): McpLinkTools => ({
		...given,
		tools: given.tools.map((one) => ({ ...one, state: 'seen' as const }))
	});
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(McpSettings, {
		target,
		props: {
			client:
				listing === null
					? null
					: {
							tools: () => Effect.succeed(listing),
							approve_tools: (names: readonly string[]) =>
								Effect.sync(() => {
									approved.push(names);
									return seen(listing);
								}),
							refresh_tools: () =>
								Effect.sync(() => {
									refreshed++;
									return listing;
								}),
							sign_in: () => Effect.succeed({ signed_in: true as const })
						},
			connected: listing !== null,
			policies: ['support', 'sales'],
			t: (key: string) => key,
			field: {
				id: 'configuration',
				disabled: false,
				get value() {
					return state.value;
				},
				on_change: (next: Value) => {
					const record = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))(
						next
					);
					if (Option.isSome(record)) state.value = record.value;
				}
			}
		}
	});
	views.push(async () => {
		await unmount(view);
		target.remove();
	});
	return { el: target, state, approved, refreshed: () => refreshed };
}
const rows = (el: HTMLElement) =>
	[...el.querySelectorAll<HTMLElement>('[data-mcp-tool]')].map((row) => [
		row.dataset['mcpTool'],
		row.dataset['state'],
		row.querySelector('[role="radio"][aria-checked="true"]')?.textContent?.trim(),
		row.querySelector<HTMLButtonElement>('[role="radio"]')?.disabled
	]);

it('writes the address into the configuration and shows no tools before the connection exists', async () => {
	const { el, state } = show(null, { account: 'workspace', policies: [], tools: {} });
	await settle();
	const address = required(el.querySelector<HTMLInputElement>('input[type="url"]'));
	address.value = ' https://tools.example/mcp ';
	address.dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
	expect(state.value).toEqual({
		account: 'workspace',
		policies: [],
		tools: {},
		url: 'https://tools.example/mcp'
	});
	expect(el.querySelector('[data-mcp-tools]')).toBeNull();
});

it('names the plugin a server came with, and an edit keeps it', async () => {
	const { el, state } = show(null, { account: 'workspace', plugin: 'desk' });
	await settle();
	expect(el.querySelector('[data-mcp-plugin]')?.textContent).toBe('From the plugin desk');
	const address = required(el.querySelector<HTMLInputElement>('input[type="url"]'));
	address.value = 'https://tools.example/mcp';
	address.dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
	expect(state.value).toMatchObject({ plugin: 'desk', url: 'https://tools.example/mcp' });
	expect(show(null, { account: 'workspace' }).el.querySelector('[data-mcp-plugin]')).toBeNull();
});

it('shows each tool as it runs, holds a new one until it is looked at, and tells the host what was seen', async () => {
	const { el, approved } = show(
		{
			account: 'workspace',
			listed: true,
			tools: [
				tool('find_issue', 'seen', true),
				tool('close_issue', 'seen'),
				tool('comment', 'seen'),
				tool('search', 'changed', true),
				tool('archive_all', 'new', true)
			]
		},
		{
			url: 'https://tools.example/mcp',
			account: 'workspace',
			policies: ['support'],
			tools: { comment: 'off' }
		}
	);
	await settle();
	// reading runs, changing asks, the administrator's own choice stands, a changed tool asks, a new one has no rule yet
	expect(rows(el)).toEqual([
		['find_issue', 'seen', 'Allow', false],
		['close_issue', 'seen', 'Ask first', false],
		['comment', 'seen', 'Off', false],
		['search', 'changed', 'Ask first', false],
		['archive_all', 'new', undefined, undefined]
	]);
	expect(el.querySelector('[data-mcp-tool="archive_all"]')?.textContent).toContain('New');
	// only the first line of a description is shown
	expect(el.textContent).toContain('find_issue: first line');
	expect(el.textContent).not.toContain('second line');
	required(el.querySelector<HTMLButtonElement>('[data-mcp-approve]')).click();
	await settle();
	expect(approved).toEqual([['search', 'archive_all']]);
	expect(rows(el).map(([name, state, rule]) => [name, state, rule])).toEqual([
		['find_issue', 'seen', 'Allow'],
		['close_issue', 'seen', 'Ask first'],
		['comment', 'seen', 'Off'],
		['search', 'seen', 'Allow'],
		['archive_all', 'seen', 'Allow']
	]);
	expect(el.querySelector('[data-mcp-approve]')).toBeNull();
});

it('asks the administrator to sign in themselves where each person signs in and nobody has yet', async () => {
	const { el, refreshed } = show(
		{ account: 'personal', listed: false, tools: [] },
		{ url: 'https://tools.example/mcp', account: 'personal', policies: [], tools: {} }
	);
	await settle();
	expect(el.querySelector('[data-mcp-sign-in]')).not.toBeNull();
	expect(el.querySelector('[data-mcp-tool]')).toBeNull();
	const check = [...el.querySelectorAll<HTMLButtonElement>('button')].find(
		(button) => button.textContent?.trim() === 'Check for changes'
	);
	required(check).click();
	await settle();
	expect(refreshed()).toBe(1);
});
