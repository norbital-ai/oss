// The kit's default display: labels from the catalog, never a key or an id; dates,
// money and enums formatted by kind; row clicks open; empty states; the record sheet titled by its record.
import { phoneWidth } from './dom.ts';
import assert from 'node:assert/strict';
import { Schema } from 'effect';
import { it as test, afterEach, vi } from '@effect/vitest';
const k = await import('../src/kinds/kind.ts');
const messages = await import('../src/text/messages.ts');
const relations = await import('../src/relations/select.ts');
const csv = await import('../src/table/csv.ts');
const d = await import('../src/form/draft.ts');
import type { ViewFuselage } from '../src/client/contract.ts';
import type { Row, Page, Values } from '../src/model/types.ts';
import type { Fields, Value } from '@norbital-ai/store/kind';
import type { KindsHost } from '../src/kinds/context.ts';
import type { DefaultsPart } from './defaults-harness.svelte';
import { everyRow, viewFixture, type ReadOptions, type ViewScript } from './view-fixture.ts';
import { element } from './elements.ts';
const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./defaults-harness.svelte');

// ── pure ──
const catalogT = (words: Record<string, string>) => (key: string) => words[key] ?? key;

test('enumText: the catalog word, else the value in words; acronyms stay', () => {
	assert.equal(k.enum_text('not_sent'), 'Not sent');
	assert.equal(k.enum_text('PENDING_REVIEW'), 'Pending review');
	assert.equal(k.enum_text('SG_CPF'), 'SG CPF');
	assert.equal(k.enum_text('SG_64'), 'SG 64');
	assert.equal(k.enum_text('sent_to_HR'), 'Sent to HR');
	const t = catalogT({ 'models.jobs.fields.status.on_hold': 'Paused' });
	assert.equal(k.enum_text('on_hold', { t, model: 'jobs', field: 'status' }), 'Paused');
	assert.equal(k.enum_text('on_hold', { t, model: 'jobs', field: 'kind' }), 'On hold');
	// format() speaks the same words, for one and many values and for states
	assert.equal(
		k.format({ kind: 'enum', values: ['a_b', 'c'], many: true }, ['a_b', 'c']),
		'A b, C'
	);
	assert.equal(
		k.format({ kind: 'state', initial: 'draft', states: { on_hold: {} } }, 'on_hold', {
			t,
			model: 'jobs',
			field: 'status'
		}),
		'Paused'
	);
});

test('tone: whole words, and a negation is never a success', () => {
	for (const s of ['inactive', 'unpaid', 'not_sent', 'NOT_SENT', 'incomplete'])
		assert.notEqual(k.tone(s), 'success', s);
	assert.equal(k.tone('renewed'), 'info', 'no substring match on "new"');
	assert.equal(k.tone('approved'), 'success');
	assert.equal(k.tone('in_progress'), 'info');
	assert.equal(k.tone('on_hold'), 'warning');
	assert.equal(k.tone('skipped'), 'neutral', 'a message with nothing to send is not a failure');
	// delivery statuses
	assert.equal(k.tone('bounced'), 'danger');
	assert.equal(k.tone('complained'), 'danger');
	assert.equal(k.tone('deferred'), 'warning');
	assert.equal(k.tone('open'), 'neutral');
	assert.equal(k.tone('opened'), 'info');
	assert.equal(k.tone('cancelled'), 'danger');
});

test('dates: a date is a medium date; an instant a medium date and a short time, no seconds', () => {
	assert.equal(k.format({ kind: 'date' }, '2026-01-02', { locale: 'en-US' }), 'Jan 2, 2026');
	const at = '2026-01-02T03:04:05.000Z';
	const want = new Intl.DateTimeFormat('en-US', {
		dateStyle: 'medium',
		timeStyle: 'short',
		timeZone: 'UTC'
	}).format(new Date(at));
	assert.equal(k.format({ kind: 'instant' }, at, { locale: 'en-US', zone: 'UTC' }), want);
	assert.doesNotMatch(want, /:05/);
	assert.match(
		k.format(
			{ kind: 'period', of: 'instant' },
			{ start: at, end: null },
			{ locale: 'en-US', zone: 'UTC' }
		),
		new RegExp(`^${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} – …$`)
	);
	assert.equal(
		k.format_value(at, 'en-US'),
		new Date(at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })
	);
});

test('numbers: money is CODE 1,234.00; a decimal is trimmed; a sum of money is money', () => {
	assert.equal(
		k.format({ kind: 'money', currency: 'SGD' }, '1234.5', { locale: 'en', currency: 'SGD' }),
		'SGD 1,234.50'
	);
	assert.equal(k.format({ kind: 'money' }, '1200', { locale: 'en', currency: 'JPY' }), 'JPY 1,200');
	assert.equal(
		k.format({ kind: 'money' }, '5884.7', { locale: 'en' }),
		'5,884.70',
		'no currency: two places, never trimmed'
	);
	assert.equal(k.format({ kind: 'money' }, 42586, { locale: 'en' }), '42,586.00');
	assert.equal(k.format({ kind: 'decimal', scale: 4 }, '1234.5000', { locale: 'en' }), '1,234.5');
	assert.equal(k.format({ kind: 'decimal', scale: 2 }, '12.00', { locale: 'en' }), '12');
	// the boot marks a sum over a money child with `money` (its literal code when the child has one)
	assert.deepEqual(
		k.shownKind({ kind: 'sum', of: 'quote_lines.net', money: { currency: 'SGD' } }),
		{ kind: 'money', currency: 'SGD' }
	);
	assert.deepEqual(k.shownKind({ kind: 'sum', of: 'quote_lines.net', money: {} }), {
		kind: 'money'
	});
	assert.deepEqual(k.shownKind({ kind: 'sum', of: 'quote_lines.qty' }), {
		kind: 'sum',
		of: 'quote_lines.qty'
	});
	assert.equal(k.field_name({ kind: 'sum', of: 'quote_lines.net', money: {} }), 'money');
});

test('labels: a FK names its target, the catalog outranks a declared label, a model has a singular', () => {
	const t = catalogT({ 'models.jobs.fields.crew': 'Team', 'models.people.singular': 'Person' });
	assert.equal(messages.label({ t }, 'jobs', 'project_id'), 'Project');
	assert.equal(messages.label({ t }, 'jobs', 'nda_required'), 'Nda required');
	assert.equal(messages.label({ t }, 'jobs', 'crew', 'Crew name'), 'Team');
	assert.equal(messages.label({ t }, 'jobs', 'size', 'Job size'), 'Job size');
	assert.equal(messages.singular({ t }, 'jobs'), 'Job');
	assert.equal(messages.singular({ t }, 'categories'), 'Category');
	assert.equal(messages.singular({ t }, 'addresses'), 'Address');
	assert.equal(messages.singular({ t }, 'people'), 'Person');
	assert.equal(messages.singular({ t }, 'status'), 'Status');
});

test('a record title follows its expression and falls back to the target id', () => {
	const fields: Fields = {
		code: { kind: 'text' },
		due_on: { kind: 'date' },
		status: { kind: 'enum', values: ['on_hold'] }
	};
	assert.equal(
		k.fields_text(
			fields,
			{ code: 'Q-1', due_on: '2026-01-02', status: 'on_hold' },
			['code', 'due_on', 'status'],
			{ locale: 'en-US' }
		),
		'Q-1 · Jan 2, 2026 · On hold'
	);
	const cat: NonNullable<KindsHost['catalog']> = {
		jobs: {
			record_label: 'record.title',
			label: ['title'],
			fields: { title: { kind: 'text' } },
			relations: { account: { targets: ['accounts'] } }
		},
		accounts: { record_label: 'record.name', label: ['name'], fields: { name: { kind: 'text' } } }
	};
	const [r] = relations.unref(
		cat,
		'jobs',
		['account'],
		[{ id: 'j1', account: { id: 'a1', name: null } }]
	);
	assert.ok(r);
	const refs = Schema.decodeUnknownSync(
		Schema.Struct({ $refs: Schema.Record(Schema.String, Schema.Struct({ text: Schema.String })) })
	)(r);
	assert.equal(refs.$refs.account.text, 'a1');
});

test('CSV cells: enum words, ISO dates and instants, relation labels', () => {
	const row: Row = {
		id: 'j1',
		status: 'on_hold',
		due_on: '2026-01-02',
		at: '2026-01-02T03:04:05.000Z',
		tags: ['a_b'],
		n: 3,
		$refs: { account: { of: 'accounts', text: 'Acme' } }
	};
	const words = (v: string) => k.enum_text(v);
	assert.equal(
		csv.csvCell(row, 'status', { kind: 'state', initial: 'on_hold', states: {} }, words),
		'On hold'
	);
	assert.equal(
		csv.csvCell(row, 'tags', { kind: 'enum', values: ['a_b'], many: true }, words),
		'A b'
	);
	assert.equal(csv.csvCell(row, 'due_on', { kind: 'date' }, words), '2026-01-02');
	assert.equal(csv.csvCell(row, 'at', { kind: 'instant' }, words), '2026-01-02T03:04:05.000Z');
	assert.equal(csv.csvCell(row, 'account', undefined, words), 'Acme');
	assert.equal(csv.CSV_BOM, '﻿');
});

test('search falls back to the label text fields', () => {
	const target: NonNullable<KindsHost['catalog']>[string] = {
		record_label:
			"[record.code != null ? string(record.code) : '', record.name != null ? string(record.name) : ''].filter(part, part != '').join(' · ')",
		label: ['code', 'name'],
		fields: { code: { kind: 'seq' }, name: { kind: 'text' } }
	};
	assert.deepEqual(k.likeWhere(target, ['code', 'name'], ' ac%'), {
		or: [{ name: { like: '%ac\\%%' } }]
	});
	assert.equal(k.likeWhere(target, ['code'], 'x'), undefined);
});

test('a final state has no moves: the state field is locked', () => {
	const fields: Fields = {
		status: { kind: 'state', initial: 'open', states: { open: { to: ['won'] }, won: {} } },
		note: { kind: 'text' }
	};
	assert.equal(d.locked(fields, { status: 'open' })('status'), false);
	assert.equal(d.locked(fields, { status: 'won' })('status'), true);
	assert.equal(d.locked(fields, { status: 'won' })('note'), false);
});

// ── mounted ──
async function fake(
	rows: readonly Row[],
	extra: {
		read?(model: string, options: ReadOptions): Page | Promise<Page>;
		get?(model: string, id: string): Row | null | Response | Promise<Row | null | Response>;
		aggregate?(): Values;
		sync_control?: ViewScript['sync_control'];
		catalog?: ViewScript['catalog'];
		t?: ViewFuselage['t'];
		runs?: ViewFuselage['runs'];
	} = {}
) {
	const reads: { c: string; o: ReadOptions }[] = [];
	const client = await viewFixture({
		...extra,
		catalog: extra.catalog ?? jobs,
		read: (model, options) => {
			reads.push({ c: model, o: options });
			return extra.read?.(model, options) ?? { rows, next: null };
		},
		get: (model, id) =>
			extra.get === undefined ? (rows.find((row) => row.id === id) ?? null) : extra.get(model, id),
		aggregate: () => extra.aggregate?.() ?? { count: rows.length },
		history: () => []
	});
	return { fuselage: client.fuselage, reads };
}
const settle = async () => {
	for (let i = 0; i < 5; i++) {
		flushSync();
		await tick();
		await new Promise((r) => setTimeout(r, 0));
	}
	flushSync();
};
const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
	while (mounted.length > 0) await mounted.pop()?.();
});
async function show(
	part: DefaultsPart,
	fuselage: ViewFuselage,
	catalog: NonNullable<KindsHost['catalog']> = {}
) {
	history.replaceState(null, '', '/');
	const target = document.createElement('div');
	document.body.append(target);
	const app = mount(Harness, { target, props: { fuselage, catalog, ...part } });
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	await settle();
	return target;
}
const records = () => new URL(location.href).searchParams.getAll('record');

const jobs: NonNullable<KindsHost['catalog']> = {
	jobs: {
		record_label: 'record.title',
		label: ['title'],
		fields: {
			title: { kind: 'text' },
			kind: { kind: 'enum', values: ['on_site', 'remote'] },
			due_on: { kind: 'date', optional: true },
			status: { kind: 'state', initial: 'open', states: { open: { to: ['won'] }, won: {} } },
			notes: { kind: 'text', format: 'markdown', optional: true }
		},
		relations: { account_id: { targets: ['accounts'], optional: true } },
		update: { columns: ['title', 'status'] }
	},
	accounts: { record_label: 'record.name', label: ['name'], fields: { name: { kind: 'text' } } }
};
const ROW = {
	id: 'j1',
	revision: 1,
	title: 'Paint',
	kind: 'on_site',
	due_on: '2026-01-02',
	status: 'open',
	notes: '**bold**',
	account_id: null
};

test('Table: default browse-first opens on row click; opt-in inline_edit selects cells and opens via Open pill or Space; links do not', async () => {
	const { fuselage } = await fake([ROW]);
	const browse = await show(
		{ part: 'table', props: { of: 'jobs', columns: ['title', 'kind'] } },
		fuselage,
		jobs
	);
	const browseRow = element(browse, '[data-table-wide] tbody tr:not([aria-hidden])');
	assert.equal(browseRow.querySelectorAll('[data-row-open]').length, 0);
	const link = document.createElement('a');
	element(browseRow, 'td div').append(link);
	link.click();
	assert.deepEqual(records(), []);
	element(browseRow, 'td').click();
	assert.deepEqual(records(), ['jobs/j1'], 'default browse-first table opens record on row click');
	history.replaceState(null, '', '/');

	const sheet = await show(
		{ part: 'table', props: { of: 'jobs', columns: ['title', 'kind'], inline_edit: true } },
		fuselage,
		jobs
	);
	const tr = element(sheet, '[data-table-wide] tbody tr:not([aria-hidden])');
	element(tr, 'td').click();
	assert.deepEqual(records(), [], 'inline_edit table selects a cell without opening the sheet');
	element<HTMLButtonElement>(tr, '[data-row-open]').click();
	assert.deepEqual(records(), ['jobs/j1']);
	history.replaceState(null, '', '/');
	element(sheet, '[data-table-wide]').dispatchEvent(
		new KeyboardEvent('keydown', { key: ' ', bubbles: true })
	);
	assert.deepEqual(records(), ['jobs/j1']);
	assert.equal(tr.tabIndex, 0);
});

test('Table (inline_edit): a row exposes an explicit Open pill and no cell expand', async () => {
	const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth');
	Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
		configurable: true,
		get: () => 500
	});
	try {
		const { fuselage } = await fake([ROW]);
		const t = await show(
			{ part: 'table', props: { of: 'jobs', columns: ['title', 'kind'], inline_edit: true } },
			fuselage,
			jobs
		);
		const tr = element(t, '[data-table-wide] tbody tr:not([aria-hidden])');
		assert.equal(tr.querySelectorAll('[data-row-open]').length, 1);
		assert.equal(tr.querySelectorAll('[data-cell-expand]').length, 0);
	} finally {
		if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', scroll);
	}
});

test('Table inside a sheet: the row and the phone card still open their record (the sheet is no control of the row)', async () => {
	const { fuselage } = await fake([ROW]);
	const t = await show(
		{ part: 'table', props: { of: 'jobs', columns: ['title', 'kind'] } },
		fuselage,
		jobs
	);
	t.setAttribute('role', 'dialog'); // a project's RecordShell sheet around its Trials table
	element(t, '[data-table-wide] tbody tr:not([aria-hidden]) td').click();
	assert.deepEqual(records(), ['jobs/j1']);
	history.replaceState(null, '', '/');
	phoneWidth();
	const phone = await show(
		{ part: 'table', props: { of: 'jobs', columns: ['title', 'kind'] } },
		fuselage,
		jobs
	);
	phone.setAttribute('role', 'dialog');
	element(phone, '[data-row-card]').click();
	assert.deepEqual(records(), ['jobs/j1']);
});

test("Table: search falls back to the label fields; the empty text keeps the label's case", async () => {
	const cat: NonNullable<KindsHost['catalog']> = {
		sow_documents: {
			record_label: 'record.title',
			label: ['title'],
			fields: { title: { kind: 'text' } }
		}
	};
	const { fuselage, reads } = await fake([], {
		catalog: cat,
		t: (key) => (key === 'models.sow_documents.label' ? 'SOW documents' : key)
	});
	const t = await show(
		{ part: 'table', props: { of: 'sow_documents', columns: ['title'] } },
		fuselage,
		cat
	);
	assert.match(t.textContent ?? '', /No SOW documents yet/);
	element(t, '[data-search-toggle]').click();
	await settle();
	const box = document.querySelector<HTMLInputElement>('[data-search]');
	assert.ok(box, 'a search box');
	assert.match(box.placeholder, /Title/);
	assert.equal(document.querySelector('[data-search-fields]'), null, 'no duplicate fields row when <= 3 fields');
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	box.value = 'acme';
	box.dispatchEvent(new Event('input', { bubbles: true }));
	await vi.advanceTimersByTimeAsync(350);
	vi.useRealTimers();
	await settle();
	const last = reads.filter((r) => r.c === 'sow_documents').at(-1);
	assert.ok(last);
	assert.equal(last.o.search, undefined);
	assert.deepEqual(last.o.where, { or: [{ title: { like: '%acme%' } }] });
});

test('record sheet: an explicit title and subtitle still win', async () => {
	const { fuselage } = await fake([ROW]);
	await show(
		{ part: 'record', props: { of: 'jobs', id: 'j1', title: 'Custom', subtitle: 'Line' } },
		fuselage,
		jobs
	);
	const head = element(document, '[role=dialog] [data-record-head]');
	assert.equal(element(head, 'h2').textContent?.trim(), 'Custom');
	assert.match(head.textContent ?? '', /Line/);
});

test('a record in a final state: its state is read-only and there is no Save', async () => {
	const { fuselage } = await fake([]);
	const won = { ...ROW, status: 'won' };
	const cat = { jobs: { ...jobs.jobs, update: { columns: ['status'] } } };
	const t = await show(
		{ part: 'form', props: { of: 'jobs', mode: 'update', id: 'j1', record: won } },
		fuselage,
		cat
	);
	assert.ok(t.querySelector('[data-field=status][data-readonly]'));
	assert.equal(t.querySelectorAll('button[type=submit]').length, 0);
});

test('select-all: the card list selects its page, then every matching row', async () => {
	// a phone renders the card list alone
	phoneWidth();
	const all = Array.from({ length: 30 }, (_, i) => ({ ...ROW, id: `j${i}`, title: `Job ${i}` }));
	const reads: ReadOptions[] = [];
	const { fuselage } = await fake(all.slice(0, 25), {
		read: (_c, o) => {
			reads.push(o);
			const rows = everyRow(o) ? all.map((r) => ({ id: r.id })) : all.slice(0, 25);
			// a root page counts every row it matches
			return { rows, next: everyRow(o) ? null : 'c1', total: all.length };
		}
	});
	const t = await show(
		{ part: 'table', props: { of: 'jobs', columns: ['title'], toolbar: { select: true } } },
		fuselage,
		jobs
	);
	const card = element(t, '[data-table-card]');
	const before = [...card.children];
	// a card shows no checkbox: Select turns selecting on, then offers the page
	assert.equal(t.querySelector('[data-select-page]'), null);
	element(t, '[data-select-mode]').click();
	await settle();
	element(t, '[data-select-page]').click();
	await settle();
	assert.equal(element(t, '[data-selected-count]').textContent, '25 selected');
	// the selection sits in the footer in place of the range: nothing is inserted above the rows
	assert.ok(element(t, '[data-table-footer] [data-selected-count]'));
	assert.equal(t.querySelector('[data-table-footer] [data-range]'), null);
	assert.deepEqual([...card.children], before);
	assert.equal(t.querySelectorAll('[data-table-list] input[type=checkbox]:checked').length, 25);
	assert.equal(t.querySelector('[data-table-wide]'), null, 'one layout renders');
	const more = element(t, '[data-select-matching]');
	assert.match(more.textContent ?? '', /Select all 30 matching/);
	more.click();
	await settle();
	assert.equal(element(t, '[data-selected-count]').textContent, '30 selected');
	const last = reads.at(-1);
	assert.ok(last);
	assert.deepEqual(last.fields, []);
	assert.equal(t.querySelector('[data-select-matching]'), null);
	element(t, '[data-select-clear]').click();
	await settle();
	assert.equal(t.querySelector('[data-selected-count]'), null);
	assert.ok(
		element(t, '[data-table-footer] [data-range]'),
		'the range returns once nothing is selected'
	);
});

test('select-all discards a matching result from before the search changed', async () => {
	const requested = Promise.withResolvers<void>();
	const oldSelection = Promise.withResolvers<Page>();
	const result = { ...ROW, id: 'filtered', title: 'Filtered' };
	const { fuselage } = await fake([ROW], {
		read: (_model, options) => {
			if (everyRow(options)) {
				requested.resolve();
				return oldSelection.promise;
			}
			return options.search === 'Filtered'
				? { rows: [result], next: null, total: 1 }
				: { rows: [ROW], next: 'next', total: 2 };
		}
	});
	const target = await show(
		{ part: 'table', props: { of: 'jobs', columns: ['title'], toolbar: { select: true } } },
		fuselage,
		{ ...jobs, jobs: { ...jobs.jobs, search: ['title'] } }
	);
	element<HTMLInputElement>(target, '[data-select-page]').click();
	await settle();
	element(target, '[data-select-matching]').click();
	await requested.promise;
	element(target, '[data-search-toggle]').click();
	await settle();
	const input = element<HTMLInputElement>(document, '[data-search]');
	input.value = 'Filtered';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	await vi.waitFor(async () => {
		await settle();
		assert.match(element(target, 'tbody tr').textContent ?? '', /Filtered/);
	});
	oldSelection.resolve({ rows: [ROW, { ...ROW, id: 'late' }], next: null });
	await settle();
	assert.equal(target.querySelector('[data-selected-count]'), null);
});

test("CustomView with `model`: the menu offers that model's file sync, and the search stays on the view's own rows", async () => {
	const synced: { model: string; sync: string; input: Value }[] = [];
	const { fuselage } = await fake([], {
		sync_control: ({ model, sync, input }) => {
			synced.push({ model, sync, input });
			return { kind: 'committed', output: null, records: [] };
		}
	});
	const cat = {
		jobs: {
			...jobs.jobs,
			search: ['title'],
			syncs: { sheet: { kind: 'file' as const, export: ['xlsx'] } }
		}
	};
	const props: Extract<DefaultsPart, { part: 'custom' }>['props'] = {
		of: [{ id: 'a', name: 'Ada' }],
		fields: [{ field: 'name', label: 'Person' }],
		key: 'roster',
		toolbar: { title: 'Roster', context: { site: 's1' } }
	};
	const t = await show({ part: 'custom', props: { ...props, model: 'jobs' } }, fuselage, cat);
	element(t, '[data-view-actions]').click();
	await settle();
	const row = document.querySelector('[data-view-menu] [data-menu-item="export:sheet:xlsx"]');
	assert.ok(row, 'the file sync export is in the menu');
	element(row, 'button').click();
	await settle();
	assert.deepEqual(synced, [
		{
			model: 'jobs', sync: 'sheet',
			input: { mode: 'export', to: 'xlsx', context: { site: 's1' } }
		}
	]);
	element(t, '[data-search-toggle]').click();
	await settle();
	assert.match(
		element<HTMLInputElement>(document, '[data-search]').placeholder,
		/Person/,
		"it searches the roster's columns, not jobs' fields"
	);
	assert.equal(document.querySelector('[data-search-commands]'), null);
	const plain = await show({ part: 'custom', props }, fuselage, cat);
	assert.equal(
		plain.querySelector('[data-view-actions]'),
		null,
		'without `model` the view offers no file sync'
	);
});

test('form reads keep the current draft when an older row resolves last', async () => {
	const { reactive } = await import('./kinds-state.svelte.ts');
	const pending = new Map<string, (row: Row) => void>();
	const calls: string[] = [];
	const { fuselage } = await fake([], {
		get: (_c, id) => {
			calls.push(id);
			return new Promise<Row>((resolve) => {
				pending.set(id, resolve);
			});
		}
	});
	const state = reactive({
		fuselage,
		catalog: jobs,
		part: 'form' as const,
		props: { of: 'jobs', id: 'a', fields: ['title'] }
	});
	const target = document.createElement('div');
	document.body.append(target);
	const app = mount(Harness, { target, props: state });
	try {
		await settle();
		state.props = { of: 'jobs', id: 'b', fields: ['title'] };
		await settle();
		const current = pending.get('b');
		assert.ok(current);
		current({ ...ROW, id: 'b', title: 'Current' });
		await settle();
		const input = target.querySelector('input');
		assert.ok(input);
		assert.equal(input.value, 'Current');
		input.value = 'Edited';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		await settle();
		const old = pending.get('a');
		assert.ok(old);
		old({ ...ROW, id: 'a', title: 'Old' });
		await settle();
		assert.deepEqual(calls, ['a', 'b']);
		assert.equal(target.querySelector('input')?.value, 'Edited');
		state.props = { of: 'jobs', id: 'c', fields: ['title'] };
		await settle();
		await unmount(app);
		const stopped = pending.get('c');
		assert.ok(stopped);
		stopped({ id: 'c', title: 'Unmounted' });
		await settle();
		assert.equal(target.childNodes.length, 0);
	} finally {
		await unmount(app);
		target.remove();
	}
});

test('form one-shot reads retain missing/error feedback and supplied rows avoid a read', async () => {
	const calls: string[] = [];
	const { fuselage } = await fake([], {
		get: (_c, id) => {
			calls.push(id);
			return id === 'missing'
				? null
				: Response.json(
						{ error: { code: 'unavailable', message: 'unavailable' } },
						{ status: 503 }
					);
		}
	});
	const errored = await show(
		{ part: 'form', props: { of: 'jobs', id: 'broken', fields: ['title'] } },
		fuselage,
		jobs
	);
	assert.ok(errored.querySelector('[data-read="error"]'));
	assert.match(errored.textContent ?? '', /unavailable/);
	await settle();
	const missing = await show(
		{ part: 'form', props: { of: 'jobs', id: 'missing', fields: ['title'] } },
		fuselage,
		jobs
	);
	assert.match(missing.textContent ?? '', /Not found|notFound/);
	await settle();
	assert.deepEqual(calls, ['broken', 'missing']);
	const supplied = await show(
		{
			part: 'form',
			props: {
				of: 'jobs',
				id: 'given',
				record: { id: 'given', title: 'Provided' },
				fields: ['title']
			}
		},
		fuselage,
		jobs
	);
	assert.equal(supplied.querySelector('input')?.value, 'Provided');
	assert.deepEqual(calls, ['broken', 'missing']);
});

test('period labels retain month/year precision, including lists and open ends', () => {
	const month = { kind: 'period', of: 'date', precision: 'month' } as const;
	assert.equal(
		k.format(month, { from: '2026-10-01', to: '2026-10-31' }, { locale: 'en-US' }),
		'October 2026'
	);
	assert.equal(
		k.format(month, { from: '2026-10-01', to: '2026-11-30' }, { locale: 'en-US' }),
		'October 2026 – November 2026'
	);
	assert.equal(
		k.format(month, { from: '2026-10-01', to: null }, { locale: 'en-US' }),
		'October 2026 – …'
	);
	assert.equal(
		k.format(
			{ kind: 'json', shape: month, many: true },
			[{ from: '2026-10-01', to: '2026-10-31' }],
			{
				locale: 'en-US'
			}
		),
		'October 2026'
	);
	assert.equal(
		k.format(
			{ kind: 'period', of: 'date', precision: 'year' },
			{ from: '2026-01-01', to: '2027-12-31' },
			{ locale: 'en-US' }
		),
		'2026 – 2027'
	);
});
