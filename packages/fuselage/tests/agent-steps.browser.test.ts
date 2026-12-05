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

it('renders a Code Mode run_js step as one contiguous linear rail with collapsed loops, collapsed script disclosure, and zero overflow on hostile values', async () => {
	const hostileLong = 'SUPERLONGUNBROKENIDENTIFIER_'.repeat(20);
	const xss = '<script>window.__pwned = true</script><img src=x onerror="window.__pwned=true">';
	const trace = [
		...Array.from({ length: 30 }, (_, i) => ({
			seq: i + 1,
			tool: 'read',
			args: JSON.stringify({ request: { contacts: { limit: 2, after: `p${i}` } } }),
			ms: 4,
			ok: true,
			summary: 'contacts: 2 rows'
		})),
		{
			seq: 31,
			tool: 'read',
			args: JSON.stringify({ request: { [hostileLong]: {} } }),
			ms: 11,
			ok: false,
			summary: xss
		},
		{
			seq: 32,
			tool: 'act',
			args: JSON.stringify({ acts: { 'activities.create': [{ subject: hostileLong }] } }),
			ms: 52,
			ok: true,
			summary: 'committed (1 activities)'
		}
	];
	const step: AgentRow = {
		id: 'cm1',
		seq: 1,
		role: 'tool',
		text: '',
		state: null,
		tag: null,
		tool: {
			behavior: {},
			name: 'run_js',
			failed: false,
			ms: 183,
			args: JSON.stringify({ code: 'const r = await tools.read({ request: { contacts: {} } }); return { ok: true };' }),
			result: JSON.stringify({ answer: { ok: true, note: hostileLong } }),
			trace
		}
	};
	const host = document.body.appendChild(document.createElement('div'));
	host.style.width = '360px';
	host.style.overflow = 'hidden';
	const view = mount(Steps, {
		target: host,
		props: {
			ctx: { ui: { kinds: {} } },
			steps: [step],
			t: (key: string) => key,
			opened: new SvelteSet(['cm1'])
		}
	});
	await tick();

	const container = host.querySelector<HTMLElement>('[data-tool-view="run_js"]');
	expect(container).not.toBeNull();
	// 30 consecutive identical reads collapsed into 1 rail item + 1 failed read + 1 act = 3 linear items
	const items = host.querySelectorAll('[data-tool-trace] > li');
	expect(items.length).toBe(3);
	expect(items[0]?.getAttribute('data-trace-loop-count')).toBe('30');
	expect(items[0]?.querySelector('[data-loop-badge]')?.textContent?.trim()).toBe('×30');
	expect(items[0]?.textContent).toContain('60 rows');
	expect(items[0]?.textContent).not.toContain('contacts: 60 rows');

	// Clicking the looped rail item reveals at most 24 iterations + "+6 more"
	const loopDetails = items[0]?.querySelector<HTMLDetailsElement>('details');
	expect(loopDetails?.open).toBe(false);
	loopDetails?.querySelector('summary')?.click();
	await tick();
	expect(loopDetails?.open).toBe(true);
	expect(loopDetails?.textContent).toContain('+6 more');

	// Script disclosure starts collapsed by default
	const scriptDisclosure = host.querySelector<HTMLDetailsElement>('[data-script-disclosure]');
	expect(scriptDisclosure).not.toBeNull();
	expect(scriptDisclosure?.open).toBe(false);

	// XSS payload is rendered as text only (never injected as <script> or executed)
	expect(host.querySelector('script')).toBeNull();
	expect('__pwned' in window).toBe(false);

	// Zero horizontal overflow at narrow 360px sidebar width
	expect(container).not.toBeNull();
	if (container !== null) {
		expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth + 1);
	}

	await unmount(view);
	host.remove();
});

it('renders dynamic flat ResultView for composed { table, totals } with zero nested accordions and JSON toggle', async () => {
	const step: AgentRow = {
		id: 'cm-res',
		seq: 1,
		role: 'tool',
		text: '',
		state: null,
		tag: null,
		tool: {
			behavior: {},
			name: 'run_js',
			failed: false,
			ms: 42,
			args: JSON.stringify({ code: 'return { table: [], totals: {} };' }),
			result: JSON.stringify(
				JSON.stringify({
					table: [
						{ company: 'Client', score: 20, risk: 'high risk' },
						{ company: 'Two jobs', score: 80, risk: 'watch' }
					],
					totals: { contacts: 3, projects: 4, activities: 2 }
				})
			),
			trace: []
		}
	};
	const host = document.body.appendChild(document.createElement('div'));
	const view = mount(Steps, {
		target: host,
		props: { ctx: { ui: { kinds: {} } }, steps: [step], t: (key: string) => key, opened: new SvelteSet(['cm-res']) }
	});
	await tick();
	const resultPane = host.querySelector('[data-step-pane="data"]');
	expect(resultPane).not.toBeNull();
	if (resultPane === null) throw new Error('missing result pane');
	expect(resultPane.querySelector('[data-result-view="composed"]')).not.toBeNull();
	expect(resultPane.querySelector('[data-result-stats]')?.textContent).toContain('Contacts');
	expect(resultPane.querySelectorAll('[data-result-table] tbody tr').length).toBe(2);
	expect(resultPane.querySelectorAll('[data-result-view] details').length).toBe(0);
	resultPane.querySelector<HTMLButtonElement>('[data-result-raw-toggle]')?.click();
	await tick();
	expect(resultPane.querySelector('[data-result-json]')?.textContent).toContain('"contacts": 3');
	await unmount(view);
	host.remove();
});
