// The agent panel's projections: pure functions of the transcript rows.
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { rowsOf } from '../src/engine/agent/schema.ts';
import { transcriptRow } from '../src/engine/agent/transcript-row.ts';
import type { Json } from '../src/decl/values.ts';
import type { AgentRow } from '../src/protocol/wire.ts';
import { scopeWords } from '../src/shell/agent/confirm.ts';
import { captionOf, currentPreview, previewsOf } from '../src/shell/agent/preview.ts';
import {
	checkOf,
	collapseScriptTrace,
	compressTraceFlow,
	doingOf,
	failedVerbs,
	failureOf,
	reportView,
	stepArgs,
	stepView
} from '../src/shell/agent/steps.ts';
import {
	background,
	checkpointSections,
	childStatus,
	held_agents,
	contextView,
	modelDividers,
	orbState,
	revisable,
	runState
} from '../src/shell/agent/view.ts';
import type { StudioChangeSet, ToolBehavior } from '@norbital-ai/host-api';
import { NUDGE } from '../src/engine/agent/replies.ts';
import { checkRounds } from '../src/engine/agent/turn-guard.kernel.ts';

const row = (seq: number, o: Partial<AgentRow> = {}): AgentRow => ({
	id: `m${seq}`,
	seq,
	role: 'user',
	text: `t${seq}`,
	state: 'consumed',
	tag: null,
	...o
});
const reply = (seq: number, model?: string, tag = 'reply'): AgentRow =>
	row(seq, {
		role: 'assistant',
		tag,
		...(model === undefined ? {} : { usage: { input: 1, output: 1, calls: 1, model } })
	});

describe('the orb', () => {
	it('lets the caller override: a turn it just dispatched works, a send it saw fail outranks the status', () => {
		expect(orbState({ status: 'idle', rows: [reply(1)], pending: true })).toBe('working');
		expect(orbState({ status: 'running', rows: [], failed: true })).toBe('failed');
	});
});

it.effect(
	'a collected preview job retains its trusted Studio role; ordinary tool data cannot supply one',
	() =>
		Effect.gen(function* () {
			const completed = {
				job: 'j1',
				label: 'workspace_preview',
				studio: 'preview',
				result: { preview: 'https://preview.test/', commit: 'c1' }
			};
			const messages = ['wait', 'remote__read'].map((name, seq) => ({
				r: {
					id: `job-${seq}`,
					conversation: 'c',
					seq: seq + 1,
					role: 'tool',
					content: { id: `call-${seq}`, assistant: 'a1', name, result: { settled: completed } },
					text: null,
					state: null,
					mode: null,
					as: null,
					author: null,
					meta: null,
					supersedes: null,
					turn: 't'
				}
			}));
			const rows = yield* rowsOf(messages);
			const projected = rows.flatMap((row) => {
				const value = transcriptRow(row, true, false);
				return value === null ? [] : [value];
			});
			expect(previewsOf(projected)).toMatchObject([
				{ url: 'https://preview.test/', about: { commit: 'c1' } }
			]);
			expect(projected[1]?.tool?.studio).toBeUndefined();
		})
);

describe('script downloads', () => {
	const ref = { id: 'id', name: 'draft.pdf', mime: 'application/pdf' };
	const file = { ...ref, size: 123 };
	const project = (result: Json, name = 'run_js', made: Json = []) =>
		Effect.gen(function* () {
			const [message] = yield* rowsOf([
				{
					r: {
						id: 'step',
						conversation: 'c',
						seq: 1,
						role: 'tool',
						content: { id: 'call', assistant: 'a1', name, made, result: JSON.stringify(result) },
						text: null,
						state: null,
						mode: null,
						as: null,
						author: null,
						meta: null,
						supersedes: null,
						turn: 't'
					}
				}
			]);
			if (!message) throw new Error('missing tool step');
			return transcriptRow(message, true, false);
		});

	it.effect('shows an export alongside arbitrary script metadata without promoting a preview', () =>
		Effect.gen(function* () {
			const row = yield* project({ files: [file], preview: { header: ['title'], row: ['Draft'] } });
			expect(row?.files).toEqual([ref]);
			expect(row?.tool?.preview).toBeUndefined();
			expect((yield* project({ files: [file], results: 1 }))?.files).toEqual([ref]);
		})
	);
	it.effect('recognises a returned file list without treating general data rows as downloads', () =>
		Effect.gen(function* () {
			expect((yield* project([file]))?.files).toEqual([ref]);
			expect((yield* project([file, { title: 'Draft' }]))?.files).toBeUndefined();
			expect((yield* project([{ ...file, total: 3 }]))?.files).toBeUndefined();
			expect((yield* project([ref]))?.files).toBeUndefined();
			expect((yield* project([file], 'remote__read'))?.files).toBeUndefined();
		})
	);
	it.effect('tells a picture the step only looked at from one it stored for the person', () =>
		Effect.gen(function* () {
			const shot = { id: 'shot', name: 'browser-1.png', mime: 'image/png' },
				chart = { id: 'chart', name: 'chart.png', mime: 'image/png' };
			const row = yield* project(
				{ files: [{ ...shot, size: 9 }, { ...chart, size: 9 }, file] },
				'run_js',
				[{ ...chart, size: 9 }]
			);
			expect(row?.files).toEqual([chart, { ...shot, seen: true }, ref]);
			// a script that answers nothing of the picture it took still shows it
			expect(
				(yield* project({ clicked: true }, 'run_js', [{ ...shot, size: 9, seen: true }]))?.files
			).toEqual([{ ...shot, seen: true }]);
		})
	);
});

describe('source edits on the panel', () => {
	const edited = (
		name: string,
		args: Json,
		result: Json,
		behavior: ToolBehavior = { source_edit: true }
	) =>
		Effect.gen(function* () {
			const rows = yield* rowsOf([
				{
					r: {
						id: 'edit',
						conversation: 'c',
						seq: 1,
						role: 'tool',
						content: {
							id: 'call',
							assistant: 'a1',
							name,
							args: JSON.stringify(args),
							result,
							behavior
						},
						text: null,
						state: null,
						mode: null,
						as: null,
						author: null,
						meta: null,
						supersedes: null,
						turn: 't'
					}
				}
			]);
			const [one] = rows;
			return one === undefined ? null : transcriptRow(one, true, false);
		});
	it.effect("an edit's diff comes off its call, so its answer stays a path and diagnostics", () =>
		Effect.gen(function* () {
			const edit = yield* edited(
				'workspace_edit',
				{ path: 'src/a.ts', oldString: 'one\ntwo', newString: 'three' },
				'Edited src/a.ts (1 replacement)'
			);
			expect(edit?.tool?.changes).toEqual([{ path: 'src/a.ts', diff: '-one\n-two\n+three' }]);
			const write = yield* edited(
				'workspace_write',
				{ path: 'src/b.ts', content: 'a\nb' },
				'Created file successfully: src/b.ts'
			);
			expect(write?.tool?.changes).toEqual([{ path: 'src/b.ts', diff: '+a\n+b' }]);
		})
	);
	it.effect("a patch's files and hunks come off its call; its answer names the files only", () =>
		Effect.gen(function* () {
			const patch = yield* edited(
				'workspace_patch',
				{
					patchText: [
						'*** Begin Patch',
						'*** Add File: src/data/model/po/+model.ts',
						'+export {};',
						'*** Update File: src/a.ts',
						'*** Move to: src/b.ts',
						'@@ const a = 1;',
						' const a = 1;',
						'-const b = 2;',
						'+const b = 3;',
						'*** Delete File: src/c.ts',
						'*** End Patch'
					].join('\n')
				},
				'Success. Updated the following files:\nA src/data/model/po/+model.ts\nM src/b.ts\nD src/c.ts'
			);
			expect(patch?.tool?.changes).toEqual([
				{ path: 'src/data/model/po/+model.ts', diff: '+export {};', change: 'added' },
				{
					path: 'src/a.ts → src/b.ts',
					diff: '@@ const a = 1;\n const a = 1;\n-const b = 2;\n+const b = 3;',
					change: 'modified'
				},
				{ path: 'src/c.ts', diff: '', change: 'deleted' }
			]);
		})
	);
	it.effect(
		'a step whose tool declares no source edit shows no diff, whatever its name or input',
		() =>
			Effect.gen(function* () {
				const undeclared = yield* edited(
					'workspace_write',
					{ path: 'src/b.ts', content: 'a\nb' },
					'Created file successfully: src/b.ts',
					{}
				);
				expect(undeclared?.tool?.changes).toBeUndefined();
				const declared = yield* edited('anything', { path: 'src/b.ts', content: 'a' }, 'ok');
				expect(declared?.tool?.changes).toEqual([{ path: 'src/b.ts', diff: '+a' }]);
			})
	);
	it("names each source tool in the person's words", () => {
		expect(stepView('workspace_read', { path: 'a.ts', offset: 10, limit: 50 })).toMatchObject({
			verb: 'Read source',
			target: 'a.ts:10-59'
		});
		expect(stepView('workspace_grep', { pattern: 'fuselage', path: 'src' })).toMatchObject({
			verb: 'Searched the source',
			target: 'fuselage in src'
		});
		expect(stepView('workspace_glob', { pattern: '**/*.ts' })).toMatchObject({
			verb: 'Found source files',
			target: '**/*.ts'
		});
	});
	it('names what a memory lookup looked for: its question, else its dates', () => {
		expect(
			stepView('request', { to: 'notes', op: { tool: 'archive_note', input: { id: 1 } } })
		).toMatchObject({ verb: 'Archive note' });
		expect(
			stepView('request', { to: 'erp', op: { method: 'POST', path: '/orders' } })
		).toMatchObject({ verb: 'Sent a request', target: '/orders' });
		expect(stepView('memory', { search: 'payment terms' })).toMatchObject({
			verb: 'Looked in memory for',
			target: 'payment terms'
		});
		expect(stepView('memory', { updated: { from: '2026-12-01', to: '2026-12-07' } })).toMatchObject(
			{
				target: '2026-12-01 – 2026-12-07'
			}
		);
		expect(stepView('memory', { created: { from: '2026-12-01' } })).toMatchObject({
			target: '2026-12-01'
		});
	});
	it("reads a host tool's step by the view it declared, never by its name", () => {
		const view = {
			icon: 'lucide:git-commit-horizontal',
			verb: 'Committed',
			target: 'Add notes',
			doing: 'Committing…'
		};
		expect(stepView('workspace_commit', { message: 'Add notes' }, view)).toEqual({
			icon: 'lucide:git-commit-horizontal',
			verb: 'Committed',
			target: 'Add notes'
		});
		// undeclared, a host tool reads as its own name, whatever it is called
		expect(stepView('workspace_commit', { message: 'Add notes' })).toMatchObject({
			icon: 'lucide:wrench',
			target: ''
		});
		expect(stepView('workspace_commit', { message: 'Add notes' }).verb).not.toBe('Committed');
		// a host cannot restyle a native tool
		expect(stepView('workspace_read', { path: 'a.ts' }, view).verb).toBe('Read source');
		const running = (tool: NonNullable<AgentRow['tool']>) => row(1, { role: 'tool', tool });
		const same = (key: string) => key;
		expect(
			doingOf(
				[running({ name: 'workspace_commit', behavior: {}, failed: false, running: true, view })],
				same
			)
		).toBe('Committing…');
		// between calls, a folded group still says what it did last, never only that it is working
		expect(
			doingOf(
				[running({ name: 'workspace_read', behavior: {}, failed: false, args: '{"path":"a.ts"}' })],
				same
			)
		).toBe('Read source a.ts');
		expect(doingOf([row(1, { role: 'assistant', reasoning: 'thinking' })], same)).toBe('Working…');
	});
	it('names each agent tool by its own name and input', () => {
		expect(stepView('read_file', { id: 'f1', image: 1 })).toMatchObject({
			verb: 'Viewed an image',
			target: ''
		});
		expect(stepView('read_output', { call: 'c1' }).verb).toBe('Read the full result');
		expect(stepView('task', { description: 'Review all', prompt: 'Review\nall' })).toMatchObject({
			verb: 'Started a subagent',
			target: 'Review all'
		});
		expect(stepView('task', { description: 'Go on', prompt: 'Go on', task_id: 'c' })).toMatchObject(
			{
				verb: 'Sent a message to a subagent',
				target: 'Go on'
			}
		);
		expect(stepView('task', { action: 'read', task_id: 'c' }).verb).toBe('Checked a subagent');
		expect(stepView('task', { action: 'stop', task_id: 'c' }).verb).toBe('Stopped a subagent');
		expect(
			stepView('query', { model: 'sys_user', read: { name: 'default', limit: 5 } }).target
		).toBe('sys user');
	});
});

describe('the context view', () => {
	it('puts summarized rows outside, but not the rows the checkpoint kept, input still waiting or anything after it', () => {
		const rows = [
			row(1),
			reply(2),
			row(3, { state: 'queued' }),
			row(4),
			row(5, {
				role: 'system',
				tag: 'compact',
				compact: { cutoff: 4, keep: ['m4'], origin: 'requested' }
			}),
			row(6)
		];
		const view = contextView(rows, null);
		expect([...view.outside]).toEqual(['m1', 'm2']);
	});
	it('marks superseded user messages outside context and superseded', () => {
		const rows = [row(1), reply(2), row(3, { supersedes: 'm1' })];
		const view = contextView(rows, null);
		expect([...view.superseded]).toEqual(['m1']);
		expect([...view.outside]).toEqual(['m1']);
	});
	it('a draft plan moves nothing; an executed one puts the discussion before it outside', () => {
		const rows = [row(1), reply(2), row(3), reply(4)];
		expect(
			contextView(rows, { revision: 1, body: 'p', status: 'draft', checkpoint: 0 }).outside.size
		).toBe(0);
		expect([
			...contextView(rows, { revision: 2, body: 'p', status: 'active', checkpoint: 2 }).outside
		]).toEqual(['m1', 'm2']);
	});
	it('shows a checkpoint table as headed sections, and other text as it came', () => {
		expect(
			checkpointSections(
				"| Row | Summary |\n|---|---|\n| Goal | Pay run |\n| What's left | Approve |"
			)
		).toBe("#### Goal\n\nPay run\n\n#### What's left\n\nApprove");
		expect(checkpointSections('plain text')).toBe('plain text');
	});
	it('keeps escaped checkpoint cells and leaves a lone table row in its original form', () => {
		const table =
			'| Row | Summary |\n|---|---|\n| Goal | One \\| two |\n| Invalid | Three | Cells |';
		expect(checkpointSections(table)).toBe('#### Goal\n\nOne | two');
		const lone = '| Goal | One \\| two |';
		expect(checkpointSections(lone)).toBe(lone);
	});
	it('revises posted user messages including their stored attachments', () => {
		expect(revisable(row(1))).toBe(true);
		expect(revisable(row(1, { files: [{ name: 'a.pdf', mime: 'application/pdf' }] }))).toBe(true);
		expect(revisable(reply(1))).toBe(false);
	});
});

describe('the model-change divider', () => {
	it('uses decoded reply usage and ignores usage carried by a user row', () => {
		expect([
			...modelDividers([
				reply(1, 'fast'),
				row(2, { usage: { input: 1, output: 1, calls: 1, model: 'strong' } }),
				reply(3),
				reply(4, 'fast'),
				reply(5, 'strong')
			])
		]).toEqual([['m5', 'strong']]);
	});
	it('marks every change, a switch back too, and nothing between replies of one model; a reply with no model is skipped', () => {
		const rows = [
			row(1),
			reply(2, 'fast'),
			row(3),
			reply(4, 'strong'),
			reply(5),
			reply(6, 'strong'),
			reply(7, 'fast')
		];
		expect([...modelDividers(rows)]).toEqual([
			['m4', 'strong'],
			['m7', 'fast']
		]);
		expect([...modelDividers(rows)]).toEqual([...modelDividers(rows.map((r) => ({ ...r })))]);
	});
});

describe('subagent messages', () => {
	const conversation = '620df511-790d-4570-9d1e-1fddf492ba86';
	const report = (state: string, summary: string, body: string, id = conversation) =>
		`<task id="${id}" state="${state}">\n<summary>${summary}: Review "invoices"\nCheck totals</summary>\n<task_${state === 'error' ? 'error' : 'result'}>\n${body}\n</task_${state === 'error' ? 'error' : 'result'}>\n</task>`;
	it('requires report metadata even when the text resembles a report', () => {
		expect(
			reportView(row(1, { text: report('completed', 'Background task completed', 'Done') }))
		).toBeNull();
	});
	it('reads the task description and keeps the entire body, including quotes and newlines', () => {
		const message = 'Checked "October" invoices.\nTotals match.\n\nReady for review.';
		for (const [state, summary] of [
			['completed', 'Background task completed'],
			['error', 'Background task failed'],
			['cancelled', 'Background task cancelled']
		] as const)
			expect(
				reportView(row(1, { report: { conversation }, text: report(state, summary, message) }))
			).toEqual({
				icon: 'lucide:inbox',
				verb: 'Received a message',
				target: 'Review "invoices"',
				message
			});
	});
	it('identifies a question from its metadata', () => {
		const message = 'Which month should I use?\nThe draft has September and October.';
		expect(
			reportView(
				row(1, {
					report: { conversation, asked: true },
					text: report('question', 'Background task asks you', message)
				})
			)
		).toEqual({
			icon: 'lucide:message-circle-question',
			verb: 'Received a question',
			target: 'Review "invoices"',
			message
		});
	});
	it('preserves unexpected text or a mismatched conversation without inventing a task title', () => {
		for (const text of [
			'A report in another format.\nKeep every line.',
			report('completed', 'Background task completed', 'Done', 'another-conversation'),
			null
		])
			expect(reportView(row(1, { report: { conversation }, text }))).toEqual({
				icon: 'lucide:inbox',
				verb: 'Received a message',
				target: '',
				message: text ?? ''
			});
	});
});

describe('a sub-agent chip', () => {
	it('reads stopped from its conversation even when the stop left a settled, untagged step or no step at all', () => {
		const step = row(2, { role: 'assistant', tag: null, state: null, text: '' });
		expect(childStatus([row(1)], 'stopped')).toBe('stopped');
		expect(childStatus([row(1), step], 'stopped')).toBe('stopped');
		// the same rows while it works are working, not stopped
		expect(childStatus([row(1), step], 'running')).toBe('running');
		expect(childStatus([row(1), reply(2)], 'idle')).toBe('done');
		expect(
			childStatus([row(1), row(2, { role: 'assistant', tag: 'reply', asked: true })], 'idle')
		).toBe('asking');
		expect(childStatus([row(1), reply(2, undefined, 'failed')], 'idle')).toBe('failed');
		expect(childStatus([row(1), step, row(3, { role: 'tool', state: 'confirm' })], 'idle')).toBe(
			'waiting'
		);
	});
	it('brings its card to the person while its latest report says it waits for them', () => {
		const report = (seq: number, conversation: string, held?: true) =>
			row(seq, { report: { conversation, ...(held && { held }) } });
		expect(held_agents([report(1, 'a', true), report(2, 'b', true), report(3, 'c')])).toEqual([
			'a',
			'b'
		]);
		expect(held_agents([report(1, 'a', true), report(2, 'a')])).toEqual([]);
	});
});

describe('background work in the session rail', () => {
	it('lists each sub-agent and automation run once, in the order they started', () => {
		const tool = (seq: number, t: Partial<NonNullable<AgentRow['tool']>>) =>
			row(seq, { role: 'tool', tool: { behavior: {}, name: 'act', failed: false, ...t } });
		expect(
			background([
				row(1),
				tool(2, { name: 'task', child: 'c1' }),
				tool(3, { runs: ['r1', 'r2'] }),
				tool(4, { runs: ['r2'] }),
				tool(5, { name: 'task', child: 'c1' })
			])
		).toEqual([
			{ kind: 'agent', id: 'c1' },
			{ kind: 'run', id: 'r1' },
			{ kind: 'run', id: 'r2' }
		]);
	});
	it('reads a queued run as running and a skipped one as done', () => {
		expect(
			['queued', 'running', 'succeeded', 'skipped', 'failed', 'stopped'].map(runState)
		).toEqual(['running', 'running', 'done', 'done', 'failed', 'stopped']);
	});
});

describe('Studio outcomes outside the folded steps', () => {
	// a host's Studio tools by the roles they declare
	const ROLE = {
		workspace_preview: 'preview',
		browser: 'view',
		workspace_logs: 'logs',
		workspace_publish: 'merge',
		workspace_rollback: 'rollback'
	} as const;
	const tool = (name: string, result?: string, o: Partial<NonNullable<AgentRow['tool']>> = {}) => ({
		name,
		behavior: {},
		failed: false,
		...Object.fromEntries(
			Object.entries(ROLE)
				.filter(([n]) => n === name)
				.map(([, studio]) => ['studio', studio])
		),
		...(result === undefined ? {} : { result }),
		...o
	});
	it('a failed step says why, and the run names what failed', () => {
		const failed = (name: string, args: string, result: string) =>
			row(1, { role: 'tool', tool: { ...tool(name, result), failed: true, args } });
		expect(failureOf(tool('read', '{"error":"No month field"}', { failed: true }))).toBe(
			'No month field'
		);
		// a clipped result does not parse: shown as it came
		expect(failureOf(tool('read', '{"error":"No mon', { failed: true }))).toBe('{"error":"No mon');
		expect(failureOf(tool('read', '{"error":"x"}'))).toBe('');
		expect(
			failedVerbs([
				row(1, { role: 'tool', tool: tool('read', '{}') }),
				failed(
					'browser',
					'{"member":"browser.download","args":["https://a.test/x"]}',
					'{"error":"404"}'
				)
			])
		).toEqual(['Downloaded']);
		// a failed call that succeeded on retry in the same group stays quiet
		expect(
			failedVerbs([
				failed('run', '{"automation":"automation.daily"}', '{"error":"denied"}'),
				row(2, { role: 'tool', tool: tool('run', '{"automation":"daily"}') }),
				failed(
					'browser',
					'{"member":"browser.download","args":["https://a.test/x"]}',
					'{"error":"404"}'
				)
			])
		).toEqual(['Downloaded']);
	});
	it('a check that ran reports what it found, not a failure; one that could not run is a failed step', () => {
		const check = tool('workspace_diagnose', '{"failing":2,"types":{"total":2,"diagnostics":[]}}', {
			behavior: { diagnostics: true }
		});
		expect(checkOf(check)).toEqual({ typeErrors: 2, testsFailed: false });
		expect(failureOf(check)).toBe('');
		expect(failedVerbs([row(1, { role: 'tool', tool: check })])).toEqual([]);
		const broke = tool('workspace_diagnose', '{"error":"no graph in the package store"}', {
			failed: true
		});
		expect(checkOf(broke)).toBeNull();
		expect(failureOf(broke)).toBe('no graph in the package store');
		expect(checkRounds({ failing: 7, rounds: 2, types: {} })).toBe(2);
		expect(checkRounds({ types: { total: 0 } })).toBe(0);
		expect(checkRounds({ error: 'The build did not start.' })).toBeUndefined();
		// a red answer that does not say for how long counts as one that could not run
		expect(checkRounds({ failing: 3 })).toBeUndefined();
	});
	it('a resumed turn quotes its open request, and names one without words instead of quoting ""', () => {
		expect(NUDGE.resumed(' Fix the roster \n')).toContain('still open: "Fix the roster".');
		expect(NUDGE.resumed('')).not.toContain('""');
		expect(NUDGE.resumed('  ')).toContain('their last message above');
	});
	it('the previewer shows built previews, never arbitrary pages', () => {
		const step = (seq: number, name: string, o: Partial<NonNullable<AgentRow['tool']>>) =>
			row(seq, { role: 'tool', tool: tool(name, '{}', o) });
		const about = { environment: 'Preview', commit: 'abc1234def', message: 'Rename title' };
		expect(
			previewsOf([
				step(1, 'page', { preview: 'https://a.test/early' }),
				step(2, 'workspace_preview', { preview: 'https://a.test/', about }),
				step(3, 'workspace_preview', { preview: 'https://b.test/', failed: true }),
				step(4, 'page', { preview: 'https://evil.test/' }),
				step(5, 'page', { preview: 'https://a.test/page' }),
				step(6, 'browser', { about: { ...about, url: 'https://c.test/' } })
			]).map((p) => p.url)
		).toEqual(['https://a.test/', 'https://c.test/']);
		// a bundle is its release when the step names one, else the step: the same bundle never reloads the frame
		expect(
			previewsOf([
				step(1, 'workspace_preview', { preview: 'https://a.test/', about: { release: 'r1' } }),
				step(2, 'workspace_preview', { preview: 'https://a.test/' })
			]).map((p) => p.key)
		).toEqual(['r1', expect.any(String)]);
		expect(
			captionOf(
				{
					...about,
					branch: 'draft u/dion',
					viewport: '390×844',
					capturedAt: '2026-10-21T15:05:00Z'
				},
				'Asia/Singapore'
			)
		).toBe('Preview · Rename title · 390×844 · 23:05');
	});
	it('resolves a merged change to its published workspace without redirecting an unrelated preview', () => {
		const preview = { url: 'https://preview.test/', key: 'p1', about: { commit: 'c1' } };
		const change: StudioChangeSet = {
			id: '1',
			title: 'Build portal',
			state: 'merged',
			opened_by: 'u',
			contributors: [],
			branch: 'change-1',
			base: 'c0',
			head: 'c1',
			commits: [],
			behind: 0,
			preview: null,
			log: [],
			created_at: '',
			updated_at: ''
		};
		const state = {
			change_sets: [change],
			environments: [{ name: 'live', release: 'r1', url: 'https://live.test/' }],
			releases: [
				{
					commit: 'c1',
					at: '',
					message: 'Build portal',
					current: true,
					origin: { kind: 'release' as const },
					restore: { state: 'unavailable' as const }
				}
			]
		};
		expect(currentPreview(preview, state)).toMatchObject({
			url: 'https://live.test/',
			key: 'r1',
			about: { environment: 'live' }
		});
		expect(currentPreview(preview, { ...state, change_sets: [{ ...change, state: 'open' }] })).toBe(
			preview
		);
		expect(currentPreview({ ...preview, about: { commit: 'unrelated' } }, state).url).toBe(
			preview.url
		);
	});
	it.effect('a step whose answer is a held request names it in full, for the card to decide', () =>
		Effect.gen(function* () {
			const message = (seq: number, result: Json) => ({
				r: {
					id: `m${seq}`,
					conversation: 'c',
					seq,
					role: 'tool',
					content: {
						id: `k${seq}`,
						assistant: 'a1',
						name: 'workspace_merge',
						studio: 'merge',
						result
					},
					text: null,
					state: null,
					mode: null,
					as: null,
					author: null,
					meta: null,
					supersedes: null,
					turn: 't'
				}
			});
			const [held, refused] = yield* rowsOf([
				message(1, { approval: { id: 'r1', op: { op: 'publish' }, note: 'x'.repeat(700) } }),
				message(2, { error: 'Your draft is at c2, not c1; nothing was published.' })
			]);
			expect(held && transcriptRow(held, true, false)?.tool).toMatchObject({
				studio: 'merge',
				approval: 'r1'
			});
			expect(refused && transcriptRow(refused, true, false)?.tool?.approval).toBeUndefined();
			expect(refused && transcriptRow(refused, true, false)?.tool?.failed).toBe(true);
			// a run read in detail carries the run's own `error: null`: the step did not fail
			const [run] = yield* rowsOf([message(3, { id: 'r1', status: 'succeeded', error: null })]);
			expect(run && transcriptRow(run, true, false)?.tool?.failed).toBe(false);
		})
	);
});

it('names every operation in a shared approval without internal model prefixes', () => {
	expect(
		stepView('act', {
			acts: { 'sys_envoy.create': [], 'sys_envoy_channel.create': [], 'jobs.update': [] }
		}).verb
	).toBe('Create envoy, Create envoy channel, Update jobs');
});

it('a clipped atomic act still names its first write', () => {
	const clipped = '{"acts":{"trials.create":[{"project_id":"p1","sample_label":"8A","compo';
	expect(stepView('act', stepArgs(clipped)).verb).toBe('Create trials');
	expect(stepView('act', stepArgs('{"acts":{"projects.update":[]}}')).verb).toBe('Update projects');
});

describe('code-mode linear trace rail, loop collapsing, scope labels, and hostile values', () => {
	it('run-length collapses consecutive identical looped reads while preserving linear order across distinct operations', () => {
		const trace = [
			...Array.from({ length: 12 }, (_, i) => ({
				seq: i + 1,
				tool: 'query',
				args: JSON.stringify({
					model: 'contacts',
					read: { name: 'default', limit: 4, after: `c${i}` }
				}),
				ms: 5,
				ok: true,
				summary: 'contacts: 4 rows'
			})),
			{
				seq: 13,
				tool: 'act',
				args: JSON.stringify({ acts: { 'activities.create': [{ subject: 'Hi' }] } }),
				ms: 42,
				ok: true,
				summary: 'committed (1 activities)'
			},
			{
				seq: 14,
				tool: 'query',
				args: JSON.stringify({ model: 'contacts', read: { name: 'default', limit: 1 } }),
				ms: 4,
				ok: true,
				summary: 'contacts: 1 row'
			}
		];
		const rail = collapseScriptTrace(trace);
		expect(rail).toHaveLength(3);
		expect(rail[0]).toMatchObject({
			tool: 'query',
			verb: 'Read records',
			target: 'contacts',
			count: 12,
			ms: 60,
			ok: true,
			summary: 'contacts: 48 rows'
		});
		expect(rail[1]).toMatchObject({
			tool: 'act',
			verb: 'Create activities',
			count: 1,
			ms: 42,
			ok: true,
			summary: 'committed (1 activities)'
		});
		expect(rail[2]).toMatchObject({
			tool: 'query',
			verb: 'Read records',
			target: 'contacts',
			count: 1,
			ms: 4,
			summary: 'contacts: 1 row'
		});

		const heading = stepView('run_js', { code: 'return { trace: "fake" };' }, undefined, trace);
		expect(heading.verb).toBe('Ran action');
		expect(heading.icon).toBe('lucide:zap');
		expect(heading.target).toContain('contacts');
		expect(heading.target).toContain('Create activities');
		expect(heading.target).toContain('×14');
	});

	it('detects interleaved multi-tool loops (A, B, A, B, A, B) losslessly in compressTraceFlow', () => {
		const interleaved = [
			{
				seq: 1,
				tool: 'query',
				args: '{"model":"companies","read":{"name":"default"}}',
				ms: 5,
				ok: true,
				summary: 'companies: 3 rows'
			},
			{
				seq: 2,
				tool: 'query',
				args: '{"model":"contacts","read":{"name":"default","where":{"company":"c1"}}}',
				ms: 3,
				ok: true,
				summary: 'contacts: 1 row'
			},
			{
				seq: 3,
				tool: 'query',
				args: '{"model":"projects","read":{"name":"default","where":{"company":"c1"}}}',
				ms: 4,
				ok: true,
				summary: 'projects: 2 rows'
			},
			{
				seq: 4,
				tool: 'query',
				args: '{"model":"contacts","read":{"name":"default","where":{"company":"c2"}}}',
				ms: 3,
				ok: true,
				summary: 'contacts: 2 rows'
			},
			{
				seq: 5,
				tool: 'query',
				args: '{"model":"projects","read":{"name":"default","where":{"company":"c2"}}}',
				ms: 4,
				ok: true,
				summary: 'projects: 1 row'
			},
			{
				seq: 6,
				tool: 'query',
				args: '{"model":"contacts","read":{"name":"default","where":{"company":"c3"}}}',
				ms: 2,
				ok: false,
				summary: 'timeout'
			},
			{
				seq: 7,
				tool: 'query',
				args: '{"model":"projects","read":{"name":"default","where":{"company":"c3"}}}',
				ms: 3,
				ok: true,
				summary: 'projects: 0 rows'
			}
		];
		const flow = compressTraceFlow(interleaved);
		expect(flow).toHaveLength(2);
		expect(flow[0]?.kind).toBe('step');
		expect(flow[1]?.kind).toBe('cycle');
		if (flow[1]?.kind === 'cycle') {
			expect(flow[1].count).toBe(3);
			expect(flow[1].ok).toBe(false);
			expect(flow[1].failedCount).toBe(1);
			expect(flow[1].ms).toBe(19);
			expect(flow[1].steps.map((s) => s.target)).toEqual(['contacts', 'projects']);
			// Flattening recovers exact original entries
			const flat = flow.flatMap((n) => (n.kind === 'step' ? n.entries : n.iterations.flat()));
			expect(flat).toEqual(interleaved);
		}
	});

	it('surfaces partial failures inside collapsed loops and survives hostile/oversized trace values', () => {
		const [longA, xss, bidi, brokenJson] = [
			'A'.repeat(600),
			'<script>alert(1)</script><img src=x onerror=alert(1)>',
			'\u202ereversed\u202c 中文 🚀',
			'{"broken json'
		] as const;
		const loopedWithFailure = [
			{
				seq: 1,
				tool: 'query',
				args: '{"model":"items","read":{"name":"default"}}',
				ms: 10,
				ok: true,
				summary: 'items: 2 rows'
			},
			{
				seq: 2,
				tool: 'query',
				args: '{"model":"items","read":{"name":"default"}}',
				ms: 12,
				ok: false,
				summary: longA
			},
			{
				seq: 3,
				tool: 'query',
				args: '{"model":"items","read":{"name":"default"}}',
				ms: 8,
				ok: true,
				summary: 'items: 3 rows'
			},
			{ seq: 4, tool: 'query', args: brokenJson, ms: 3, ok: false, summary: xss },
			{ seq: 5, tool: 'http', args: JSON.stringify({ url: bidi }), ms: 9, ok: true, summary: bidi }
		];
		const rail = collapseScriptTrace(loopedWithFailure);
		expect(rail[0]).toMatchObject({
			count: 3,
			ok: false,
			failedCount: 1,
			summary: '2 ok, 1 failed'
		});
		expect(rail.length).toBe(3);
		expect(() => stepView('run_js', { code: longA }, undefined, loopedWithFailure)).not.toThrow();
	});

	it('formats permission scopes into plain English and localized Chinese', () => {
		expect(scopeWords('act:activities.create')).toBe('Create activities');
		expect(scopeWords('task:act:activities.create')).toBe('Create activities');
		expect(scopeWords('act:sales_order.create,order_line.create')).toBe(
			'Create sales order, Create order line'
		);
		expect(scopeWords('run:recalculate_totals')).toBe('Run recalculate totals');
		expect(scopeWords('tool:request')).toBe('Send a request');
		// an MCP call asks by the tool it names
		expect(scopeWords('mcp:google-docs.update_doc')).toBe('update doc');
		expect(scopeWords('settings:set_agent')).toBe('Change Assistant settings');
		expect(scopeWords('browser:my_portal.test')).toBe('Change my_portal.test');
		expect(scopeWords(undefined)).toBe('');

		const zh = (key: string) =>
			({
				Create: '创建',
				'Run {name}': '运行 {name}',
				'Send a request': '发送请求',
				'Change Assistant settings': '更改助手设置'
			})[key] ?? key;
		expect(scopeWords('act:activities.create', zh)).toBe('创建 activities');
		expect(scopeWords('run:recalculate_totals', zh)).toBe('运行 recalculate totals');
		expect(scopeWords('tool:request', zh)).toBe('发送请求');
		expect(scopeWords('settings:set_agent', zh)).toBe('更改助手设置');
	});
});
