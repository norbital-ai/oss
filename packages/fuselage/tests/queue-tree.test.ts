import { describe, expect, it } from 'vitest';
import type { RunView } from '../src/engine/runs/rows.ts';
import type { AgentConversation } from '../src/protocol/wire.ts';
import {
	ancestorsOf,
	buildQueueTree,
	convKey,
	flattenQueueTree,
	runKey,
	type QueueNode
} from '../src/shell/runs/queue-tree.ts';

const run = (
	over: Partial<Extract<RunView, { detail: 'brief' }>> & {
		id: string;
		automation: string;
		due_at: string;
	}
): RunView => ({
	detail: 'brief',
	cause: 'schedule',
	trigger: null,
	status: 'succeeded',
	alive_at: over.due_at,
	finished_at: null,
	progress: null,
	error: null,
	attempt_count: 1,
	...over
});

const conv = (
	over: Partial<AgentConversation> & { id: string; at: string }
): AgentConversation => ({
	title: 'Conversation',
	owner: null,
	archived: false,
	status: 'idle',
	model: 'default',
	plan: null,
	envoy: null,
	integration: null,
	kind: null,
	thread: null,
	peer: null,
	parent: null,
	run: null,
	task_run: null,
	...over
});

describe('unified Queue causation tree', () => {
	it('chains Norbius -> turns + automation -> infer + scheduled automation -> infer + filing under one root', () => {
		const conversations: AgentConversation[] = [
			conv({
				id: 'conv-root',
				title: 'check if the automation run works for statutory research',
				owner: 'u1',
				peer: 'Alex Tan',
				at: '2026-12-07T08:20:14Z'
			}),
			conv({
				id: 'conv-infer-1',
				title: 'statutory_research · SG/jurisdiction',
				run: 'run-research-1',
				at: '2026-12-07T08:19:26Z'
			}),
			conv({
				id: 'conv-infer-2',
				title: 'statutory_research · SG/statutory_contribution_catalog',
				run: 'run-research-2',
				at: '2026-12-07T08:19:57Z'
			})
		];
		const runs: RunView[] = [
			run({
				id: 'run-embed',
				automation: 'fuselage.embed',
				due_at: '2026-12-07T02:47:47Z'
			}),
			run({
				id: 'run-turn-1',
				automation: 'agent.turn',
				due_at: '2026-12-07T08:13:40Z',
				trigger: {
					kind: 'system',
					cause: 'schedule',
					key: null,
					at: '2026-12-07T08:13:40Z',
					by: { conversation: 'conv-root' }
				}
			}),
			run({
				id: 'run-research-1',
				automation: 'statutory_research',
				cause: 'start',
				due_at: '2026-12-07T08:10:40Z',
				trigger: {
					kind: 'person',
					ref: 'member:u1',
					name: 'Alex Tan',
					agent: { conversation: 'conv-root' }
				}
			}),
			run({
				id: 'run-filing-1',
				automation: 'statutory_filing',
				due_at: '2026-12-07T08:19:26Z',
				trigger: {
					kind: 'system',
					cause: 'schedule',
					key: null,
					at: '2026-12-07T08:19:26Z',
					by: { automation: 'statutory_research', run: 'run-research-1' }
				}
			}),
			run({
				id: 'run-research-2',
				automation: 'statutory_research',
				due_at: '2026-12-07T08:19:27Z',
				trigger: {
					kind: 'system',
					cause: 'schedule',
					key: null,
					at: '2026-12-07T08:19:27Z',
					by: { automation: 'statutory_filing', run: 'run-filing-1' }
				}
			}),
			run({
				id: 'run-filing-2',
				automation: 'statutory_filing',
				due_at: '2026-12-07T08:19:58Z',
				trigger: {
					kind: 'system',
					cause: 'schedule',
					key: null,
					at: '2026-12-07T08:19:58Z',
					by: { automation: 'statutory_research', run: 'run-research-2' }
				}
			})
		];

		const tree = buildQueueTree(runs, conversations);
		// Only two root rows: Alex's Norbius session (newest) and standalone fuselage.embed
		expect(tree.roots.map((r) => r.key)).toEqual([convKey('conv-root'), runKey('run-embed')]);
		const root = tree.roots[0];
		expect(root).toBeDefined();
		expect(root?.descendantCount).toBe(7);
		expect(root?.children.map((c) => c.key)).toEqual([
			runKey('run-research-1'),
			runKey('run-turn-1')
		]);

		// Collapsed by default: only root calls appear
		const collapsed = flattenQueueTree(tree.roots, new Set());
		expect(collapsed.map((row) => [row.node.key, row.depth])).toEqual([
			[convKey('conv-root'), 0],
			[runKey('run-embed'), 0]
		]);

		// Full ancestor chain from leaf filing-2 back to root Norbius conversation
		expect(ancestorsOf(tree, runKey('run-filing-2')).map((n) => n.key)).toEqual([
			convKey('conv-root'),
			runKey('run-research-1'),
			runKey('run-filing-1'),
			runKey('run-research-2')
		]);

		// Searching for a deeply nested infer transcript auto-expands its full ancestor path
		const filtered = flattenQueueTree(
			tree.roots,
			new Set(),
			(n) =>
				n.kind === 'conversation' &&
				(n.conversation.title ?? '').includes('statutory_contribution_catalog')
		);
		expect(filtered.map((row) => [row.node.key, row.depth])).toEqual([
			[convKey('conv-root'), 0],
			[runKey('run-research-1'), 1],
			[runKey('run-filing-1'), 2],
			[runKey('run-research-2'), 3],
			[convKey('conv-infer-2'), 4]
		]);
	});

	it('nests task conversations, subagents, model effects, and write triggers under their callers', () => {
		const conversations: AgentConversation[] = [
			conv({
				id: 'conv-task',
				title: 'Reconcile ledger',
				kind: 'task',
				task_run: 'run-cron',
				at: '2026-12-07T09:00:05Z'
			}),
			conv({
				id: 'conv-sub',
				title: 'Check bank rows',
				parent: 'conv-task',
				at: '2026-12-07T09:00:10Z'
			})
		];
		const runs: RunView[] = [
			run({
				id: 'run-cron',
				automation: 'nightly_sync',
				cause: 'cron',
				due_at: '2026-12-07T09:00:00Z',
				trigger: { kind: 'system', cause: 'cron', zone: 'UTC', at: '2026-12-07T09:00:00Z' }
			}),
			run({
				id: 'run-effect',
				automation: 'invoice.effect.create',
				cause: 'effect',
				due_at: '2026-12-07T09:00:12Z',
				trigger: {
					kind: 'system',
					cause: 'effect',
					model: 'invoice',
					verb: 'create',
					records: ['inv-1'],
					by: { conversation: 'conv-sub' }
				}
			}),
			run({
				id: 'run-write',
				automation: 'notify_finance',
				cause: 'write',
				due_at: '2026-12-07T09:00:15Z',
				trigger: {
					kind: 'system',
					cause: 'write',
					changes: [{ model: 'ledger_entry', verb: 'create', id: 'le-1' }],
					by: { automation: 'invoice.effect.create', run: 'run-effect' }
				}
			})
		];

		const tree = buildQueueTree(runs, conversations);
		expect(tree.roots.map((r) => r.key)).toEqual([runKey('run-cron')]);
		expect(tree.roots[0]?.descendantCount).toBe(4);
		expect(ancestorsOf(tree, runKey('run-write')).map((n) => n.key)).toEqual([
			runKey('run-cron'),
			convKey('conv-task'),
			convKey('conv-sub'),
			runKey('run-effect')
		]);
	});

	it('expands a filtered row with no matching descendants onto all its children', () => {
		const tree = buildQueueTree(
			[
				run({
					id: 'run-cron',
					automation: 'nightly_sync',
					cause: 'cron',
					due_at: '2026-12-07T09:00:00Z',
					trigger: { kind: 'system', cause: 'cron', zone: 'UTC', at: '2026-12-07T09:00:00Z' }
				})
			],
			[
				conv({
					id: 'conv-task',
					title: 'Reconcile ledger',
					kind: 'task',
					task_run: 'run-cron',
					at: '2026-12-07T09:00:05Z'
				}),
				conv({
					id: 'conv-sub',
					title: 'Check bank rows',
					parent: 'conv-task',
					at: '2026-12-07T09:00:10Z'
				})
			]
		);
		const matches = (n: QueueNode) => n.kind === 'run' && n.run.automation === 'nightly_sync';
		const rows = (expanded: readonly string[]) =>
			flattenQueueTree(tree.roots, new Set(expanded), matches).map((row) => [
				row.node.key,
				row.depth,
				row.hasChildren,
				row.expanded
			]);

		expect(rows([])).toEqual([[runKey('run-cron'), 0, true, false]]);
		expect(rows([runKey('run-cron')])).toEqual([
			[runKey('run-cron'), 0, true, true],
			[convKey('conv-task'), 1, true, false]
		]);
		expect(rows([runKey('run-cron'), convKey('conv-task')])).toEqual([
			[runKey('run-cron'), 0, true, true],
			[convKey('conv-task'), 1, true, true],
			[convKey('conv-sub'), 2, false, false]
		]);
	});

	it('promotes orphans cleanly to roots when their parent is outside the loaded window', () => {
		const tree = buildQueueTree(
			[
				run({
					id: 'run-orphan',
					automation: 'statutory_filing',
					due_at: '2026-12-07T08:19:58Z',
					trigger: {
						kind: 'system',
						cause: 'schedule',
						key: null,
						at: '2026-12-07T08:19:58Z',
						by: { automation: 'statutory_research', run: 'missing-parent' }
					}
				})
			],
			[]
		);
		expect(tree.roots.map((r) => r.key)).toEqual([runKey('run-orphan')]);
		expect(ancestorsOf(tree, runKey('run-orphan'))).toEqual([]);
	});
});
