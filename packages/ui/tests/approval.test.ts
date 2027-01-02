import { committed, single_act } from './act-envelope.ts';
// The approval panel: a scope selector over a record's requests and a two-step decision form showing exactly
// the host's decisions.
import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, it } from '@effect/vitest';
import { Effect } from 'effect';
import type { ApprovalView, Outcome } from '../src/client/contract.ts';
import { format } from '../src/kinds/kind.ts';
import { element } from './elements.ts';
import { browser, required, textOf, viewFixture, type ViewScript } from './view-fixture.ts';
import { settle } from './settle.ts';

const { mount, unmount } = await import('svelte');
const { default: Harness } = await import('./view-harness.svelte');
const { default: ApprovalPanel } = await import('../src/approval/ApprovalPanel.svelte');
const { default: Table } = await import('../src/table/Table.svelte');
const { heldRows, requestTitle } = await import('../src/approval/row.ts');
const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of mounted.splice(0).reverse()) await close();
	document.body.replaceChildren();
});
const by = (name: string) => ({ ref: `member:${name}`, name });
type Entry = ApprovalView['log'][number];
const entry = (
	move: Entry['move'],
	who: string,
	at: string,
	extra: Partial<Entry> = {}
): Entry => ({
	move,
	by: by(who),
	at,
	from: move === 'request' ? null : 'Pending',
	to: 'Pending',
	step: 0,
	reason: null,
	...extra
});
const steps = [
	{ name: 'Controllers', teams: ['field_ops_controllers'], users: [], required: 1 },
	{ name: 'Commercial', teams: ['commercial'], users: [], required: 1 }
];
const request: ApprovalView = {
	revision: 7,
	id: 'r1',
	model: 'jobs',
	record: 'j1',
	action: 'update',
	label: null,
	at: '2026-10-13T12:00:00Z',
	status: 'Pending',
	step: 0,
	steps,
	superseded_by: [],
	team_names: { field_ops_controllers: 'Controllers', commercial: 'Commercial' },
	user_names: {},
	requester: by('Bob'),
	log: [entry('request', 'Bob', '2026-10-13T12:00:00Z')],
	records: [{ model: 'jobs', id: 'j1', op: 'update' }],
	moves: [],
	mine: false,
	participant: true,
	stalled: false
};
const panel = (
	requests: readonly ApprovalView[],
	act?: (callable: string, input: unknown) => void,
	reply: ViewScript['act'] = committed
) =>
	Effect.gen(function* () {
		const outcomes: Outcome[] = [];
		const { fuselage } = yield* browser(() =>
			viewFixture({
				act: (body, key) => {
					const { callable, input } = single_act(body);
					act?.(callable, input);
					return reply(body, key);
				}
			})
		);
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, {
			target,
			props: {
				fuselage,
				catalog: {},
				part: 'approval',
				view: ApprovalPanel,
				props: { requests, on_outcome: (o: Outcome) => outcomes.push(o) }
			}
		});
		mounted.push(async () => {
			await unmount(app);
			target.remove();
		});
		yield* browser(() => settle());
		return { target, outcomes };
	});
const nodes = (target: ParentNode) => [
	...target.querySelectorAll<HTMLElement>('[data-view=approval-timeline] > li')
];
const node = (target: ParentNode, step: string) =>
	element<HTMLButtonElement>(target, `[data-step="${step}"] button`);
const popover = () => element<HTMLElement>(document, '[data-view=approval-step-log]');
const decisions = (target: ParentNode) => [
	...target.querySelectorAll<HTMLButtonElement>('[data-view=approval-controls] button')
];

it.live(
	"a node's popover holds its step's back-and-forth, opened by a tap or by keyboard focus",
	() =>
		Effect.gen(function* () {
			const { target } = yield* panel([
				{
					...request,
					status: 'Rejected',
					log: [
						...request.log,
						entry('request_changes', 'Sam', '2026-10-14T12:00:00Z', {
							to: 'ChangesRequested',
							reason: 'Add the quote'
						}),
						entry('resubmit', 'Bob', '2026-10-15T12:00:00Z', {
							from: 'ChangesRequested',
							changed: ['title', 'crew']
						}),
						entry('reject', 'Sam', '2026-10-16T12:00:00Z', {
							to: 'Rejected',
							reason: 'Too costly',
							rolled_back: [{ model: 'jobs', id: 'j1', action: 'restored' }],
							skipped: [{ model: 'jobs', id: 'j1', field: 'customer', reason: 'deleted_target' }]
						})
					]
				}
			]);
			assert.deepEqual(
				nodes(target).map((li) => li.dataset['look']),
				['done', 'rejected', 'later']
			);
			assert.match(textOf(nodes(target)[1]?.querySelector('[data-caption]')), /^Sam · /);
			node(target, 'step-0').click();
			yield* browser(() => settle());
			const log = popover();
			assert.deepEqual(
				[...log.querySelectorAll<HTMLElement>('[data-action]')].map((li) => li.dataset['action']),
				['request_changes', 'resubmit', 'reject']
			);
			assert.deepEqual([...log.querySelectorAll('[data-reason]')].map(textOf), [
				'“Add the quote”',
				'“Too costly”'
			]);
			assert.equal(textOf(element(log, '[data-note=changed]')).trim(), 'Changed: Title, Crew');
			assert.match(textOf(element(log, '[data-note=rolled-back]')), /Rolled back: Jobs restored/);
			assert.match(textOf(element(log, '[data-note=skipped]')), /The linked record was deleted/);
			// a closed request has no form
			assert.equal(target.querySelector('[data-view=approval-controls]'), null);

			// keyboard focus opens the request node's own popover in place of the step's
			const first = node(target, 'request');
			yield* browser(async () => {
				first.focus();
				await settle();
			});
			assert.deepEqual(
				[...popover().querySelectorAll<HTMLElement>('[data-action]')].map(
					(li) => li.dataset['action']
				),
				['request']
			);
		})
);

it.live(
	'the form shows exactly the host decisions; reject and request changes ask for a reason',
	() =>
		Effect.gen(function* () {
			const sent: { callable: string; input: unknown }[] = [];
			const { target, outcomes } = yield* panel(
				[
					{
						...request,
						moves: [
							{ decision: 'request_changes', reason: 'required' },
							{ decision: 'approve', reason: 'optional' },
							{ decision: 'reject', reason: 'required' }
						]
					}
				],
				(callable, input) => sent.push({ callable, input })
			);
			assert.deepEqual(
				decisions(target).map((b) => textOf(b).trim()),
				['Approve', 'Reject', 'Request changes']
			);
			required(decisions(target).find((b) => b.dataset['decision'] === 'request_changes')).click();
			yield* browser(() => settle());
			const form = element<HTMLFormElement>(target, '[data-view=approval-controls] form');
			const reason = element<HTMLTextAreaElement>(form, 'textarea');
			assert.equal(element<HTMLLabelElement>(form, 'label').htmlFor, reason.id);
			assert.equal(textOf(element(form, 'label')).trim(), 'Request changes · reason (required)');
			const confirm = element<HTMLButtonElement>(form, '[data-confirm]');
			assert.equal(textOf(confirm).trim(), 'Request changes', 'the confirm repeats the action');
			assert.equal(confirm.disabled, true);
			// Back returns to the three decisions
			element<HTMLButtonElement>(form, '[data-back]').click();
			yield* browser(() => settle());
			assert.equal(decisions(target).length, 3);
			required(decisions(target).find((b) => b.dataset['decision'] === 'request_changes')).click();
			yield* browser(() => settle());
			const note = element<HTMLTextAreaElement>(target, '[data-view=approval-controls] textarea');
			note.value = 'Add the quote';
			note.dispatchEvent(new Event('input', { bubbles: true }));
			yield* browser(() => settle());
			const send = element<HTMLButtonElement>(target, '[data-confirm]');
			assert.equal(send.disabled, false);
			send.click();
			yield* browser(() => settle());
			assert.deepEqual(sent, [
				{
					callable: 'approvals.decide',
					input: {
						request_id: 'r1',
						revision: 7,
						decision: 'request_changes',
						reason: 'Add the quote'
					}
				}
			]);
			assert.equal(outcomes.length, 1);
			assert.equal(target.querySelector('[data-view=approval-controls] form'), null);
		})
);

it.live('approve takes an optional reason; a superseder sees the same three decisions', () =>
	Effect.gen(function* () {
		const sent: unknown[] = [];
		const { target } = yield* panel(
			[
				{
					...request,
					moves: [
						{ decision: 'approve', reason: 'optional' },
						{ decision: 'reject', reason: 'required' },
						{ decision: 'request_changes', reason: 'required' }
					]
				}
			],
			(_callable, input) => sent.push(input)
		);
		required(decisions(target)[0]).click();
		yield* browser(() => settle());
		const form = element<HTMLFormElement>(target, '[data-view=approval-controls] form');
		assert.equal(textOf(element(form, 'label')).trim(), 'Approve · reason (optional)');
		const confirm = element<HTMLButtonElement>(form, '[data-confirm]');
		assert.equal(confirm.disabled, false);
		confirm.click();
		yield* browser(() => settle());
		assert.deepEqual(sent, [{ request_id: 'r1', revision: 7, decision: 'approve' }]);

		// a superseder: the host requires the reason for their approve
		const superseder = yield* panel([
			{
				...request,
				moves: [
					{ decision: 'approve', reason: 'required' },
					{ decision: 'reject', reason: 'required' },
					{ decision: 'request_changes', reason: 'required' }
				]
			}
		]);
		assert.deepEqual(
			decisions(superseder.target).map((b) => textOf(b).trim()),
			['Approve', 'Reject', 'Request changes']
		);
		required(decisions(superseder.target)[0]).click();
		yield* browser(() => settle());
		assert.equal(
			element<HTMLButtonElement>(superseder.target, '[data-confirm]').disabled,
			true,
			'a superseding approve waits for its reason'
		);
	})
);

it.live(
	'the requester withdraws with an optional reason; a withdrawn request never reads as rejected',
	() =>
		Effect.gen(function* () {
			const sent: unknown[] = [];
			const { target } = yield* panel(
				[{ ...request, mine: true, moves: [{ decision: 'withdraw', reason: 'optional' }] }],
				(_callable, input) => sent.push(input)
			);
			assert.deepEqual(
				decisions(target).map((b) => textOf(b).trim()),
				['Withdraw']
			);
			required(decisions(target)[0]).click();
			yield* browser(() => settle());
			const confirm = element<HTMLButtonElement>(target, '[data-confirm]');
			assert.equal(confirm.disabled, false);
			confirm.click();
			yield* browser(() => settle());
			assert.deepEqual(sent, [{ request_id: 'r1', revision: 7, decision: 'withdraw' }]);

			const closed = yield* panel([
				{
					...request,
					status: 'Withdrawn',
					mine: true,
					log: [
						...request.log,
						entry('withdraw', 'Bob', '2026-10-14T12:00:00Z', { to: 'Withdrawn' })
					]
				}
			]);
			assert.equal(element(closed.target, '[data-view=approval]').dataset['status'], 'Withdrawn');
			assert.equal(nodes(closed.target)[1]?.dataset['look'], 'withdrawn');
			assert.equal(closed.target.querySelector('[data-view=approval-controls]'), null);
		})
);

it.live('the requester of a request that asks for changes is told that saving resubmits', () =>
	Effect.gen(function* () {
		const { target } = yield* panel([
			{
				...request,
				status: 'ChangesRequested',
				mine: true,
				log: [
					...request.log,
					entry('request_changes', 'Sam', '2026-10-14T12:00:00Z', {
						to: 'ChangesRequested',
						reason: 'Add the quote'
					})
				]
			}
		]);
		assert.equal(
			textOf(element(target, '[data-view=approval-resubmit]')).trim(),
			'Saving resubmits for approval'
		);
		assert.equal(nodes(target)[1]?.dataset['look'], 'changes');
		assert.equal(target.querySelector('[data-view=approval-controls]'), null, 'no Resubmit button');
	})
);

it.live('a pending step nobody can decide says so', () =>
	Effect.gen(function* () {
		const { target } = yield* panel([{ ...request, stalled: true }]);
		assert.match(
			textOf(element(target, '[data-view=approval-stalled]')),
			/Nobody can decide this step/
		);
		const settled = yield* panel([request]);
		assert.equal(settled.target.querySelector('[data-view=approval-stalled]'), null);
	})
);

it.live('several requests: the selector defaults to the open one and switches the timeline', () =>
	Effect.gen(function* () {
		const old: ApprovalView = {
			...request,
			id: 'r0',
			at: '2026-09-01T12:00:00Z',
			status: 'Rejected',
			log: [
				entry('request', 'Bob', '2026-09-01T12:00:00Z'),
				entry('reject', 'Sam', '2026-09-02T12:00:00Z', { to: 'Rejected', reason: 'No' })
			]
		};
		const { target } = yield* panel([old, request]);
		const scope = element<HTMLSelectElement>(target, '[data-view=approval-scope]');
		assert.equal(scope.value, 'r1');
		assert.equal(
			element<HTMLLabelElement>(target, `label[for="${scope.id}"]`).textContent,
			'Request'
		);
		assert.deepEqual(
			[...scope.options].map((o) => [o.value, /^#\d · \w[\w ]* · /.test(textOf(o))]),
			[
				['r1', true],
				['r0', true]
			]
		);
		assert.match(textOf(required(scope.options[0])), /^#2 · Pending · /);
		assert.match(textOf(required(scope.options[1])), /^#1 · Rejected · /);
		assert.equal(nodes(target)[1]?.dataset['look'], 'active');
		scope.value = 'r0';
		scope.dispatchEvent(new Event('change', { bubbles: true }));
		yield* browser(() => settle());
		assert.equal(element(target, '[data-view=approval]').dataset['status'], 'Rejected');
		assert.equal(nodes(target)[1]?.dataset['look'], 'rejected');
	})
);
it.live(
	'a decided request reads as the last entry of its history, its reason once, no closing repeat',
	() =>
		Effect.gen(function* () {
			const asked: ApprovalView = {
				...request,
				status: 'ChangesRequested',
				mine: true,
				log: [
					entry('request', 'Bob', '2026-10-13T12:00:00Z'),
					entry('request_changes', 'Sam', '2026-10-14T12:00:00Z', {
						to: 'ChangesRequested',
						reason: 'Attach the receipt'
					})
				]
			};
			const changes = yield* panel([asked]);
			const history = element<HTMLElement>(changes.target, '[data-view=approval-history]');
			const last = required([...history.querySelectorAll<HTMLElement>('[data-action]')].at(-1));
			assert.equal(last.dataset['action'], 'request_changes');
			assert.match(textOf(element(last, '[data-line]')), /^Requested changes · Sam · /);
			assert.deepEqual([...changes.target.querySelectorAll('[data-reason]')].map(textOf), [
				'“Attach the receipt”'
			]);
			assert.equal(changes.target.querySelector('[data-view=approval-outcome]'), null);
			assert.doesNotMatch(textOf(changes.target), /Changes requested · Sam/);
			const withdrawn = yield* panel([
				{
					...request,
					id: 'r2',
					status: 'Withdrawn',
					log: [
						entry('request', 'Bob', '2026-10-13T12:00:00Z'),
						entry('withdraw', 'Bob', '2026-10-14T12:00:00Z', { to: 'Withdrawn' })
					]
				}
			]);
			assert.match(
				textOf(
					element<HTMLElement>(
						withdrawn.target,
						'[data-view=approval-history] [data-action=withdraw] [data-line]'
					)
				),
				/^Withdrew · Bob · /
			);
			// the withdrawn step is not shown as done by the requester
			assert.match(
				textOf(nodes(withdrawn.target)[1]?.querySelector('[data-caption]')),
				/^Withdrawn by Bob · /
			);
			const pending = yield* panel([request]);
			assert.equal(pending.target.querySelector('[data-view=approval-outcome]'), null);
		})
);
it('a row approval decodes once; a malformed `$approval` never reads as free', async () => {
	const { approvalOf, resubmits } = await import('../src/approval/row.ts');
	const $approval = {
		revision: 7,
		request_id: 'r1',
		status: 'ChangesRequested',
		step: 0,
		steps: [{ name: 'Review', teams: ['ops'], users: [], required: 1 }],
		requester: 'ada'
	};
	assert.deepEqual(approvalOf({ id: 'x', $approval }), $approval);
	assert.equal(resubmits({ $approval }), true);
	assert.throws(() => approvalOf({ $approval: { ...$approval, status: 'Approved' } }));
	assert.throws(() => approvalOf({ $approval: { ...$approval, steps: [{ name: 'Review' }] } }));
	assert.equal(approvalOf(null), null);
});
it('a waiting request lets nobody change its row; one sent back, its requester alone', async () => {
	const { frozen, lockText } = await import('../src/approval/row.ts');
	const row = (status: 'Pending' | 'ChangesRequested', extra = {}) => ({
		$approval: {
			revision: 1,
			request_id: 'r1',
			status,
			step: 1,
			steps: [
				{ name: 'Review', teams: ['ops'], users: [], required: 1 },
				{ name: 'Finance', teams: ['fin'], users: [], required: 1 }
			],
			requester: 'Ada',
			...extra
		}
	});
	assert.equal(frozen({ id: 'x' }), false);
	assert.equal(frozen(row('Pending')), true);
	assert.equal(frozen(row('ChangesRequested')), false);
	assert.equal(frozen(row('ChangesRequested', { pending_delete: true })), true);
	const words = { t: (key: string) => key };
	assert.equal(
		lockText(words, row('Pending').$approval),
		'Under approval: nobody may change it while it waits for Finance.'
	);
	assert.equal(
		lockText(words, row('ChangesRequested').$approval),
		'Under approval: Ada may change it'
	);
});

it.live('a failed decision says why in the pane and leaves the request decidable', () =>
	Effect.gen(function* () {
		const busy = 'This workspace is busy. Please try again shortly.';
		const sent: unknown[] = [];
		const { target, outcomes } = yield* panel(
			[{ ...request, moves: [{ decision: 'reject', reason: 'required' }] }],
			(_callable, input) => sent.push(input),
			() => ({ kind: 'refused', code: 'rate_limited', message: busy })
		);
		required(decisions(target)[0]).click();
		yield* browser(() => settle());
		const dialog = element<HTMLElement>(document.body, '[data-view=approval-reject-dialog]');
		const note = element<HTMLTextAreaElement>(dialog, 'textarea');
		note.value = 'Too costly';
		note.dispatchEvent(new Event('input', { bubbles: true }));
		yield* browser(() => settle());
		element<HTMLButtonElement>(dialog, '[data-confirm]').click();
		yield* browser(() => settle());
		assert.equal(sent.length, 1);
		assert.equal(outcomes[0]?.kind, 'refused');
		const notice = element<HTMLElement>(dialog, '[data-view=approval-notice]');
		assert.equal(notice.getAttribute('role'), 'alert');
		assert.equal(textOf(notice).trim(), busy);
		// the form, its reason and its confirm stay in the rejection modal: trying again is one click
		const form = element<HTMLFormElement>(dialog, 'form[data-decision=reject]');
		assert.equal(element<HTMLTextAreaElement>(form, 'textarea').value, 'Too costly');
		assert.equal(element<HTMLButtonElement>(dialog, '[data-confirm]').disabled, false);
	})
);

it.live(
	'a resubmitted request keeps its earlier rounds in the pane: changes asked and why, then resubmitted',
	() =>
		Effect.gen(function* () {
			const { target } = yield* panel([
				{
					...request,
					log: [
						...request.log,
						entry('request_changes', 'Sam', '2026-10-14T12:00:00Z', {
							to: 'ChangesRequested',
							reason: 'Add the quote'
						}),
						entry('resubmit', 'Bob', '2026-10-15T12:00:00Z', {
							from: 'ChangesRequested',
							changed: ['title']
						})
					]
				}
			]);
			const history = element<HTMLElement>(target, '[data-view=approval-history]');
			assert.deepEqual(
				[...history.querySelectorAll<HTMLElement>('[data-action]')].map(
					(li) => li.dataset['action']
				),
				['request', 'request_changes', 'resubmit']
			);
			assert.match(
				textOf(history),
				/Requested changes · Sam.*“Add the quote”.*Resubmitted · Bob.*Changed: Title/s
			);
		})
);

const shifts = {
	shifts: {
		record_label: 'record.code',
		label: ['code'],
		fields: {
			code: { kind: 'text' },
			hours: { kind: 'int' },
			shift_definition_id: { kind: 'ref', to: 'shift_definitions' }
		},
		relations: { shift_definition_id: { targets: ['shift_definitions'] } }
	},
	shift_definitions: {
		record_label: 'record.code',
		label: ['code'],
		fields: { code: { kind: 'text' } }
	}
} as const;
const bulk: ApprovalView = {
	...request,
	id: 'r2',
	model: 'shifts',
	record: 's1',
	action: 'import',
	moves: [
		{ decision: 'approve', reason: 'optional' },
		{ decision: 'reject', reason: 'required' }
	],
	records: [
		{
			model: 'shifts',
			id: 's1',
			op: 'update',
			changes: [{ field: 'shift_definition_id', before: 'd-morn', after: 'd-rest' }]
		},
		{
			model: 'shifts',
			id: 's2',
			op: 'update',
			changes: [{ field: 'hours', before: 8, after: 10 }]
		},
		{ model: 'shifts', id: 's3', op: 'create' }
	]
};
const heldPanel = (requests: readonly ApprovalView[], gone = false) =>
	Effect.gen(function* () {
		const { fuselage } = yield* browser(() =>
			viewFixture({
				catalog: shifts,
				read: (model) =>
					gone && model === 'shifts'
						? { rows: [], next: null, total: 0 }
						: model === 'shift_definitions'
							? {
									rows: [
										{ id: 'd-morn', revision: 1, code: 'MORN' },
										{ id: 'd-rest', revision: 1, code: 'REST' }
									],
									next: null,
									total: 2
								}
							: {
									rows: [
										{
											id: 's1',
											revision: 2,
											code: 'D-01',
											hours: 8,
											shift_definition_id: 'd-rest'
										},
										{
											id: 's2',
											revision: 2,
											code: 'D-02',
											hours: 10,
											shift_definition_id: 'd-morn'
										},
										{ id: 's3', revision: 1, code: 'D-03', hours: 6, shift_definition_id: 'd-morn' }
									],
									next: null,
									total: 3
								}
			})
		);
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, {
			target,
			props: {
				fuselage,
				catalog: shifts,
				part: 'approval',
				view: ApprovalPanel,
				props: { requests }
			}
		});
		mounted.push(async () => {
			await unmount(app);
			target.remove();
		});
		yield* browser(async () => {
			for (let i = 0; i < 4; i++) await settle();
		});
		return { target, fuselage };
	});

it.live(
	'a request holding many rows lists each, a changed cell with both its values, and is decided whole',
	() =>
		Effect.gen(function* () {
			const { target, fuselage } = yield* heldPanel([bulk]);
			assert.equal(
				requestTitle(fuselage, bulk.model, bulk.action, heldRows(bulk).length),
				'Import · 3 Shifts'
			);
			const rows = element<HTMLElement>(target, '[data-view=approval-rows]');
			assert.equal(rows.querySelectorAll('tbody tr').length, 3);
			// each cell the request changed holds both values; a row it adds is marked as new where it stands
			assert.deepEqual(
				[...rows.querySelectorAll<HTMLElement>('tbody tr')].map((row) =>
					[...row.querySelectorAll<HTMLElement>('[data-column-cell]')].flatMap((cell) => {
						const was = cell.querySelector<HTMLElement>('[data-before]');
						return was === null
							? []
							: [
									[
										cell.dataset['columnCell'],
										textOf(was).trim(),
										textOf(element(cell, '[data-after]')).trim()
									]
								];
					})
				),
				[[['shift_definition_id', 'MORN', 'REST']], [['hours', '8', '10']], []]
			);
			assert.deepEqual(
				[...rows.querySelectorAll<HTMLElement>('[data-row-change-badge]')].map((mark) =>
					textOf(mark).trim()
				),
				['New']
			);
			assert.equal(
				textOf(element(target, '[data-view=approval-applies-all]')).trim(),
				'Approving applies all 3 Shifts; rejecting rolls all 3 back.'
			);
			assert.deepEqual(
				decisions(target).map((b) => textOf(b).trim()),
				['Approve', 'Reject']
			);
		})
);

it.live(
	'a closed request tells what it changed beside its rows, and that they are gone once they are',
	() =>
		Effect.gen(function* () {
			const closed: ApprovalView = { ...bulk, status: 'Rejected', moves: [] };
			const told = (target: HTMLElement) =>
				[...target.querySelectorAll<HTMLElement>('[data-view=approval-kept] [data-changed]')].map(
					(change) => [
						change.dataset['changed'],
						textOf(element(change, '[data-before]')).trim(),
						textOf(element(change, '[data-after]')).trim()
					]
				);
			const changes = [
				['shift_definition_id', 'MORN', 'REST'],
				['hours', '8', '10']
			];
			// its rows as they are now are not what it asked for: no cell of them is struck through as if they were
			const there = yield* heldPanel([closed]);
			const rows = element<HTMLElement>(there.target, '[data-view=approval-rows]');
			assert.equal(rows.querySelectorAll('tbody tr').length, 3);
			assert.equal(rows.querySelector('[data-before]'), null);
			assert.deepEqual(told(there.target), changes);

			const { target } = yield* heldPanel([closed], true);
			assert.equal(
				textOf(element(target, '[data-view=approval-rows] [data-rows-gone]')).trim(),
				'This request held 3 Shifts. They no longer exist, or you may not read them.'
			);
			assert.deepEqual(told(target), changes);
			// an open one marks its changes in the rows themselves
			const open = yield* heldPanel([bulk]);
			assert.equal(open.target.querySelector('[data-view=approval-kept]'), null);
		})
);

it.live(
	'a request sent back to someone who cannot answer says that it is decided as it stands',
	() =>
		Effect.gen(function* () {
			const sent: ApprovalView = {
				...request,
				status: 'ChangesRequested',
				moves: [{ decision: 'reject', reason: 'required' }]
			};
			const waiting = yield* panel([sent]);
			assert.equal(waiting.target.querySelector('[data-view=approval-unanswerable]'), null);
			const { target } = yield* panel([
				{ ...sent, moves: [{ decision: 'approve', reason: 'optional' }, ...sent.moves] }
			]);
			assert.equal(
				textOf(element(target, '[data-view=approval-unanswerable]')).trim(),
				'Whoever asked can no longer make the changes. Decide the request as it stands.'
			);
			assert.deepEqual(
				decisions(target).map((b) => textOf(b).trim()),
				['Approve', 'Reject']
			);
		})
);

it.live('a one-row request shows no held rows and no whole-request line', () =>
	Effect.gen(function* () {
		const { target, fuselage } = yield* heldPanel([
			{ ...bulk, action: 'update', records: [{ model: 'shifts', id: 's1', op: 'update' }] }
		]);
		assert.equal(requestTitle(fuselage, 'shifts', 'update', 1), null);
		assert.equal(target.querySelector('[data-view=approval-rows]'), null);
		assert.equal(target.querySelector('[data-view=approval-applies-all]'), null);
		assert.deepEqual(
			decisions(target).map((b) => textOf(b).trim()),
			['Approve', 'Reject']
		);
	})
);

it.live("a request's history and the list of requests date it alike, in the workspace's zone", () =>
	Effect.gen(function* () {
		// near midnight UTC; the two zones are 25 hours apart, so one of them dates it differently from this machine
		const at = '2026-12-08T23:59:00Z';
		const day = (zone?: string) =>
			format({ kind: 'instant', precision: 'day' }, at, {
				locale: 'en',
				...(zone === undefined ? {} : { zone })
			});
		const zone = day('Pacific/Kiritimati') === day() ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati';
		const { fuselage } = yield* browser(() => viewFixture());
		const target = document.body.appendChild(document.createElement('div'));
		const base = { fuselage, catalog: {}, zone };
		const apps = [
			mount(Harness, {
				target,
				props: {
					...base,
					part: 'approval',
					view: ApprovalPanel,
					props: {
						requests: [
							{
								...request,
								status: 'Approved',
								at,
								log: [entry('request', 'Bob', at), entry('approve', 'Sam', at, { to: 'Approved' })]
							}
						]
					}
				}
			}),
			// the approvals list's column of the same instant
			mount(Harness, {
				target,
				props: {
					...base,
					part: 'table',
					view: Table,
					props: { of: [{ id: 'r1', at }], columns: [{ field: 'at', kind: { kind: 'instant' } }] }
				}
			})
		];
		mounted.push(async () => {
			for (const app of apps) await unmount(app);
			target.remove();
		});
		yield* browser(() => settle());
		const stamp = format({ kind: 'instant' }, at, { locale: 'en', zone });
		assert.notEqual(day(zone), day());
		assert.ok(stamp.startsWith(day(zone)));
		assert.ok(textOf(element(target, '[data-view=approval-history]')).includes(stamp));
		assert.ok(
			textOf(element(target, '[data-table-wide] tbody tr:not([aria-hidden])')).includes(stamp)
		);
	})
);

it.live(
	'a bulk approval panel includes relation columns even when the catalog lists refs only under relations',
	() =>
		Effect.gen(function* () {
			const rosterCatalog = {
				roster_entry: {
					record_label:
						"(has(record.employment_id.employee_number) ? record.employment_id.employee_number + ' · ' : '') + string(record.work_date)",
					label: ['employment_id', 'work_date'],
					label_paths: ['employment_id.employee_number', 'work_date'],
					fields: { work_date: { kind: 'date' } },
					relations: { employment_id: { targets: ['employment'] } },
					layers: ['employment_id', 'employment_id.employee_id']
				},
				employment: {
					record_label:
						"(has(record.employee_id.name) ? record.employee_id.name + ' · ' : '') + record.employee_number",
					label: ['employee_id', 'employee_number'],
					label_paths: ['employee_id.name', 'employee_number'],
					fields: { employee_number: { kind: 'text' } },
					relations: { employee_id: { targets: ['employee_profile'] } },
					layers: ['employee_id']
				},
				employee_profile: {
					record_label: 'record.name',
					label: ['name'],
					label_paths: ['name'],
					fields: { name: { kind: 'text' } }
				}
			} as const;
			const rosterBulk: ApprovalView = {
				...bulk,
				id: 'r-roster',
				model: 'roster_entry',
				record: 're1',
				records: [
					{ model: 'roster_entry', id: 're1', op: 'create' },
					{ model: 'roster_entry', id: 're2', op: 'create' }
				]
			};
			const { fuselage } = yield* browser(() =>
				viewFixture({
					catalog: rosterCatalog,
					read: () => ({
						rows: [
							{
								id: 're1',
								revision: 1,
								work_date: '2026-12-12',
								employment_id: {
									id: 'e1',
									employee_number: 'EMP-001',
									employee_id: { id: 'p1', name: 'Ahmad' }
								}
							},
							{
								id: 're2',
								revision: 1,
								work_date: '2026-12-13',
								employment_id: {
									id: 'e2',
									employee_number: 'EMP-002',
									employee_id: { id: 'p2', name: 'Siti' }
								}
							}
						],
						next: null,
						total: 2
					})
				})
			);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog: rosterCatalog,
					part: 'approval',
					view: ApprovalPanel,
					props: { requests: [rosterBulk] }
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* browser(async () => {
				for (let i = 0; i < 4; i++) await settle();
			});
			const rowsText = textOf(element(target, '[data-view=approval-rows]'));
			assert.ok(
				rowsText.includes('Ahmad · EMP-001'),
				`expected employee name in held rows, got: ${rowsText}`
			);
			assert.ok(
				rowsText.includes('Siti · EMP-002'),
				`expected second employee name in held rows, got: ${rowsText}`
			);
		})
);

it.live('translates approval step names from message keys in panel nodes and row summaries', () =>
	Effect.gen(function* () {
		const { approvalText, lockText } = yield* browser(() => import('../src/approval/row.ts'));
		const { fuselage: base } = yield* browser(() => viewFixture({}));
		const dict: Readonly<Record<string, string>> = {
			'approvals.manager_review': 'Commercial manager review'
		};
		const fuselage = { ...base, t: (key: string) => dict[key] ?? base.t(key) };
		const keyedStep = {
			name: 'approvals.manager_review',
			teams: ['commercial_managers'],
			users: [],
			required: 1
		};
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, {
			target,
			props: {
				fuselage,
				catalog: {},
				part: 'approval',
				view: ApprovalPanel,
				props: { requests: [{ ...request, steps: [keyedStep] }] }
			}
		});
		mounted.push(async () => {
			await unmount(app);
			target.remove();
		});
		yield* browser(() => settle());
		assert.equal(
			textOf(element(target, '[data-step="step-0"] [data-label]')).trim(),
			'Commercial manager review'
		);
		const rowApproval = {
			request_id: 'r1',
			revision: 1,
			status: 'Pending' as const,
			step: 0,
			steps: [keyedStep],
			requester: 'Ada'
		};
		assert.match(approvalText(fuselage, rowApproval), /Commercial manager review/);
		assert.doesNotMatch(approvalText(fuselage, rowApproval), /approvals\.manager_review/);
		assert.match(lockText(fuselage, rowApproval), /Commercial manager review/);
	})
);

it.live(
	'formats money fields in approval diffs using the row currency instead of workspace default',
	() =>
		Effect.gen(function* () {
			const creditCatalog = {
				credit_releases: {
					label: ['bill_number'],
					fields: {
						bill_number: { kind: 'text' },
						currency: { kind: 'currency' },
						proposed_limit: { kind: 'money', currency: 'currency', optional: true }
					},
					relations: {},
					many: [],
					write_only: []
				}
			} as const;
			const creditRequest: ApprovalView = {
				...request,
				model: 'credit_releases',
				record: 'cr1',
				records: [
					{
						model: 'credit_releases',
						id: 'cr1',
						op: 'update',
						changes: [{ field: 'proposed_limit', before: '200000.00', after: '250000.00' }]
					},
					{
						model: 'credit_releases',
						id: 'cr2',
						op: 'update',
						changes: [
							{ field: 'currency', before: 'USD', after: 'EUR' },
							{ field: 'proposed_limit', before: '1000.00', after: '1200.00' }
						]
					}
				]
			};
			const { fuselage } = yield* browser(() =>
				viewFixture({
					catalog: creditCatalog,
					read: () => ({
						rows: [
							{
								id: 'cr1',
								revision: 2,
								bill_number: 'XOUT0001',
								currency: 'CNY',
								proposed_limit: '250000.00'
							},
							{
								id: 'cr2',
								revision: 2,
								bill_number: 'XOUT0002',
								currency: 'EUR',
								proposed_limit: '1200.00'
							}
						],
						next: null,
						total: 2
					})
				})
			);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog: creditCatalog,
					currency: 'SGD',
					part: 'approval',
					view: ApprovalPanel,
					props: { requests: [creditRequest] }
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* browser(async () => {
				for (let i = 0; i < 4; i++) await settle();
			});
			const rowsText = textOf(element(target, '[data-view=approval-rows]'));
			assert.ok(
				rowsText.includes('CNY') && rowsText.includes('250,000.00'),
				`expected CNY amount, got: ${rowsText}`
			);
			assert.ok(
				!rowsText.includes('SGD'),
				`did not expect workspace default SGD, got: ${rowsText}`
			);
			assert.ok(
				rowsText.includes('USD') && rowsText.includes('EUR'),
				`expected old USD and new EUR, got: ${rowsText}`
			);
		})
);

it('resolveApprovalCheckpoint picks resubmitted revisions, ignores rollbacks and later edits, and resolves pre-delete checkpoints', async () => {
	const { checkpoints, resolveApprovalCheckpoint, resolveCheckpointDiff } =
		await import('../src/record/history.ts');
	const history = checkpoints([
		{
			revision: 1,
			at: '2026-09-01T00:00:00Z',
			actor: { kind: 'member', id: 'ada' },
			cause: 'direct',
			restored_from: null,
			approval: null,
			changed: { title: 'Order 1', total: 100, note: 'orig' },
			schema_version: 'v1',
			incompatible: [],
			valid: true
		},
		{
			revision: 2,
			at: '2026-09-02T00:00:00Z',
			actor: { kind: 'member', id: 'ada' },
			cause: 'direct',
			restored_from: null,
			approval: { request: 'req-upd', status: 'Approved' },
			changed: { total: 200, note: 'draft' },
			schema_version: 'v1',
			incompatible: [],
			valid: true
		},
		{
			revision: 3,
			at: '2026-09-02T01:00:00Z',
			actor: { kind: 'member', id: 'ada' },
			cause: 'direct',
			restored_from: null,
			approval: { request: 'req-upd', status: 'Approved' },
			changed: { total: 180, note: 'orig' },
			schema_version: 'v1',
			incompatible: [],
			valid: true
		},
		{
			revision: 4,
			at: '2026-09-03T00:00:00Z',
			actor: { kind: 'member', id: 'ada' },
			cause: 'direct',
			restored_from: null,
			approval: null,
			changed: { total: 999 },
			schema_version: 'v1',
			incompatible: [],
			valid: true
		},
		{
			revision: 5,
			at: '2026-09-04T00:00:00Z',
			actor: { kind: 'member', id: 'ada' },
			cause: 'direct',
			restored_from: null,
			approval: { request: 'req-rej', status: 'Rejected' },
			changed: { total: 500 },
			schema_version: 'v1',
			incompatible: [],
			valid: true
		},
		{
			revision: 6,
			at: '2026-09-04T01:00:00Z',
			actor: { kind: 'member', id: 'sam' },
			cause: 'restored',
			restored_from: 4,
			approval: { request: 'req-rej', status: 'Rejected' },
			changed: { total: 999 },
			schema_version: 'v1',
			incompatible: [],
			valid: true
		},
		{
			revision: 7,
			at: '2026-09-05T00:00:00Z',
			actor: { kind: 'member', id: 'sam' },
			cause: 'direct',
			restored_from: null,
			approval: { request: 'req-del', status: 'Approved' },
			changed: {},
			schema_version: 'v1',
			incompatible: [],
			valid: true
		}
	]);

	// Resubmitted approved update: picks revision 3 (not later rev 4) and nets out reverted `note`.
	const upd = resolveApprovalCheckpoint(
		{
			...request,
			id: 'req-upd',
			model: 'orders',
			record: 'o1',
			action: 'update',
			status: 'Approved',
			records: [{ model: 'orders', id: 'o1', op: 'update' }]
		},
		history
	);
	assert.deepEqual(upd, {
		revision: 3,
		op: 'update',
		changes: [{ field: 'total', before: 100, after: 180 }]
	});

	// Rejected update: picks revision 5 (ignoring rollback revision 6) with diff from rev 4.
	const rej = resolveApprovalCheckpoint(
		{
			...request,
			id: 'req-rej',
			model: 'orders',
			record: 'o1',
			action: 'update',
			status: 'Rejected',
			records: [{ model: 'orders', id: 'o1', op: 'update' }]
		},
		history
	);
	assert.deepEqual(rej, {
		revision: 5,
		op: 'update',
		changes: [{ field: 'total', before: 999, after: 500 }]
	});

	// Approved delete: picks revision 6 (immediately before empty delete revision 7).
	const del = resolveApprovalCheckpoint(
		{
			...request,
			id: 'req-del',
			model: 'orders',
			record: 'o1',
			action: 'delete',
			status: 'Approved',
			records: [{ model: 'orders', id: 'o1', op: 'delete' }]
		},
		history
	);
	assert.deepEqual(del, { revision: 6, op: 'delete', changes: [] });

	// Single checkpoint diff excludes creation rev 1 and unchanged values.
	assert.deepEqual(resolveCheckpointDiff(1, history[0]?.changes ?? []), []);
	assert.deepEqual(resolveCheckpointDiff(4, history[3]?.changes ?? []), [
		{ field: 'total', before: 180, after: 999 }
	]);
});
