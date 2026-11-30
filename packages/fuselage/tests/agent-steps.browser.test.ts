/// <reference types="@vitest/browser-playwright" />
import { expect, it } from '@effect/vitest';
import { mount, tick, unmount } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import Steps from '../src/shell/agent/Steps.svelte';
import type { AgentRow } from '../src/protocol/schema.ts';
import './support/shell.css';

it('a workspace_list_dir step shows the tree itself, with no tabs', async () => {
	const tree = '/  <- cwd\n└── src/\n    └── +workspace.ts';
	const step: AgentRow = {
		id: 'listed',
		seq: 1,
		role: 'tool',
		text: '',
		state: null,
		tag: null,
		tool: { behavior: {}, name: 'workspace_list_dir', failed: false, args: '{}', result: tree }
	};
	const host = document.body.appendChild(document.createElement('div'));
	const view = mount(Steps, {
		target: host,
		props: { ctx: { ui: { kinds: {} } }, steps: [step], t: (key: string) => key, opened: new SvelteSet(['listed']) }
	});
	await tick();
	expect(host.querySelector('[data-step-pane="tree"]')?.textContent).toBe(tree);
	expect(host.querySelector('[role="tablist"]')).toBeNull();
	expect(host.textContent).toContain('Listed the source');
	await unmount(view);
	host.remove();
});

it('a step that opened a page offers it again on its own line, without unfolding the step', async () => {
	const step: AgentRow = {
		id: 'opened',
		seq: 1,
		role: 'tool',
		text: '',
		state: null,
		tag: null,
		tool: {
			behavior: { page: true },
			name: 'page',
			failed: false,
			args: '{"path":"/app/color_matching/board"}',
			navigation: '/app/color_matching/board'
		}
	};
	const host = document.body.appendChild(document.createElement('div'));
	const went: string[] = [];
	const opened = new SvelteSet<string>();
	const view = mount(Steps, {
		target: host,
		props: { ctx: { ui: { kinds: {} } }, steps: [step], t: (key: string) => key, opened, open_page: (path: string) => went.push(path) }
	});
	await tick();
	host.querySelector<HTMLButtonElement>('[data-open-page]')?.click();
	await tick();
	expect(went).toEqual(['/app/color_matching/board']);
	expect(opened.has('opened')).toBe(false);
	await unmount(view);
	host.remove();
});
