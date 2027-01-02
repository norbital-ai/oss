// @vitest-environment happy-dom
// An MCP server's settings: its address goes into the connection's configuration. Its tools are shown as they run: one
// its administrator has not approved as the server defines it now, new or changed, is off, says why, and "Use these
// tools" approves it.
import '../../fuselage-cli/src/test/dom.ts';
import { Effect, Layer, ManagedRuntime, Option, Schema } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import type { McpLinkTool, McpLinkTools } from '@norbital-ai/host-api';
import type { Value } from '@norbital-ai/store/kind';
import type { Json } from '../src/decl/values.ts';
import { SHELL_ZH } from '../src/shell/i18n-zh.ts';
import McpSettings from '../src/shell/integration/McpSettings.svelte';
import McpToolsPanel from '../src/shell/integration/McpToolsPanel.svelte';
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

function settings(configuration: { readonly [field: string]: Json }) {
	const state = reactive<{ value: { readonly [field: string]: Json } }>({ value: configuration });
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(McpSettings, {
		target,
		props: {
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
	return { el: target, state };
}

const zh = (key: string) => required(SHELL_ZH[key]);
function show(
	listing: McpLinkTools,
	tools: { readonly [tool: string]: Json },
	opened: string | null = null,
	t = (key: string) => key
) {
	const approved: (readonly string[])[] = [];
	let held = listing,
		refreshed = 0;
	const ctx = { ui: { kinds: {} } };
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(McpToolsPanel, {
		target,
		props: {
			ctx,
			page: ctx,
			connection: { id: 'docs-1', name: 'Docs' },
			configuration_value: { url: 'https://tools.example/mcp', policies: ['support'], tools },
			client: {
				tools: () => Effect.succeed(listing),
				approve_tools: (names: readonly string[]) =>
					Effect.sync(() => {
						approved.push(names);
						held = {
							...held,
							tools: held.tools.map((one) =>
								names.includes(one.name) ? { ...one, state: 'seen' as const } : one
							)
						};
						return held;
					}),
				refresh_tools: () =>
					Effect.sync(() => {
						refreshed++;
						return listing;
					})
			},
			connected: true,
			can_edit: true,
			selected_tool: opened,
			t
		}
	});
	views.push(async () => {
		await unmount(view);
		target.remove();
	});
	return { el: target, approved, refreshed: () => refreshed };
}
const checked = (el: HTMLElement) =>
	el.querySelector('[role="radio"][aria-checked="true"]')?.textContent?.trim();
const button = (el: HTMLElement, label: string) =>
	[...el.querySelectorAll('button')].find((one) => one.textContent?.trim() === label);
const rows = (el: HTMLElement) =>
	[...el.querySelectorAll<HTMLElement>('[data-mcp-tool]')].map((row) => [
		row.dataset['mcpTool'],
		row.dataset['state'],
		checked(row)
	]);

it('writes the address into the configuration', async () => {
	const { el, state } = settings({ policies: [], tools: {} });
	await settle();
	const address = required(el.querySelector<HTMLInputElement>('input[type="url"]'));
	address.value = ' https://tools.example/mcp ';
	address.dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
	expect(state.value).toEqual({
		policies: [],
		tools: {},
		url: 'https://tools.example/mcp'
	});
});

it('names the plugin a server came with, and an edit keeps it', async () => {
	const { el, state } = settings({ plugin: 'desk' });
	await settle();
	expect(el.querySelector('[data-mcp-plugin]')?.textContent).toBe('From the plugin desk');
	const address = required(el.querySelector<HTMLInputElement>('input[type="url"]'));
	address.value = 'https://tools.example/mcp';
	address.dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
	expect(state.value).toMatchObject({ plugin: 'desk', url: 'https://tools.example/mcp' });
	expect(settings({}).el.querySelector('[data-mcp-plugin]')).toBeNull();
});

it('shows each tool as it runs, and a new or changed one as off until it is approved', async () => {
	const { el, approved } = show(
		{
			listed: true,
			tools: [
				tool('find_issue', 'seen', true),
				tool('close_issue', 'seen'),
				tool('comment', 'seen'),
				tool('search', 'changed', true),
				tool('reopen', 'changed'),
				tool('archive_all', 'new', true)
			]
		},
		{ comment: 'off', reopen: 'allow' }
	);
	await settle();
	// reading runs, changing asks, the administrator's own choice stands; a changed tool and a new one have no rule yet
	expect(rows(el)).toEqual([
		['find_issue', 'seen', 'Allow'],
		['close_issue', 'seen', 'Ask first'],
		['comment', 'seen', 'Off'],
		['search', 'changed', undefined],
		['reopen', 'changed', undefined],
		['archive_all', 'new', undefined]
	]);
	expect(el.querySelector('[data-mcp-tool="archive_all"]')?.textContent).toContain('New');
	expect(el.querySelector('[data-mcp-tool="search"]')?.textContent).toContain('Changed');
	expect(el.textContent).toContain('Norbius uses no new or changed tool until it is approved.');
	// only the first line of a description is shown
	expect(el.textContent).toContain('find_issue: first line');
	expect(el.textContent).not.toContain('second line');
	required(el.querySelector<HTMLButtonElement>('[data-mcp-approve]')).click();
	await settle();
	expect(approved).toEqual([['search', 'reopen', 'archive_all']]);
	// what was chosen for a tool before it changed stands again
	expect(rows(el)).toEqual([
		['find_issue', 'seen', 'Allow'],
		['close_issue', 'seen', 'Ask first'],
		['comment', 'seen', 'Off'],
		['search', 'seen', 'Allow'],
		['reopen', 'seen', 'Allow'],
		['archive_all', 'seen', 'Allow']
	]);
	expect(el.querySelector('[data-mcp-approve]')).toBeNull();
});

it.each([
	[
		'English',
		(key: string) => key,
		'This tool changed since it was approved. Norbius does not use it until you approve it again.',
		'Use this tool'
	],
	['Chinese', zh, '此工具自批准后已发生更改。在您再次批准之前，Norbius 不会使用它。', '使用此工具']
] as const)(
	'says on a changed tool, in %s, that it is not used, and approves that one',
	async (_, t, says, use) => {
		const { el, approved } = show(
			{ listed: true, tools: [tool('search', 'changed', true), tool('archive_all', 'new')] },
			{},
			'search',
			t
		);
		await settle();
		expect(el.textContent).toContain(says);
		expect(el.textContent).toContain('second line');
		expect(el.querySelector('[role="radio"]')).toBeNull();
		required(button(el, use)).click();
		await settle();
		expect(approved).toEqual([['search']]);
		expect(el.textContent).not.toContain(says);
		expect(checked(el)).toBe(t('Allow'));
	}
);

it('lets the administrator refresh tools when none are listed yet', async () => {
	const { el, refreshed } = show({ listed: false, tools: [] }, {});
	await settle();
	expect(el.querySelector('[data-mcp-tool]')).toBeNull();
	required(button(el, 'Check for changes')).click();
	await settle();
	expect(refreshed()).toBe(1);
});
