// The command menu's text model and the event calendar's grid arithmetic (the restored editors and calendar).
import assert from 'node:assert/strict';
import { it as test, vi } from '@effect/vitest';
import { CalendarDate } from '@internationalized/date';
import { Effect } from 'effect';
import { mount, unmount } from 'svelte';
import {
	applyItem,
	filterItems,
	findTrigger,
	type CommandTrigger
} from '../src/editors/command-menu.ts';
import { parseMarkdownMentions } from '../src/editors/rich-composer.ts';
import { lanes, monthGrid, step } from '../src/event-calendar/calendar.ts';
import { markdown_blocks } from '../src/editors/markdown.ts';
import ReadonlyMarkdown from '../src/editors/readonly-markdown.svelte';

const slash: CommandTrigger = { char: '/', start: 'line', items: () => Effect.succeed([]) };
const agent: CommandTrigger = { char: '/', start: 'text', items: () => Effect.succeed([]) };
const at: CommandTrigger = { char: '@', start: 'word', items: () => Effect.succeed([]) };

test('a trigger owns the caret only where it counts', () => {
	assert.deepEqual(findTrigger('intro\n/he', 9, [slash]), {
		trigger: slash,
		start: 6,
		query: 'he'
	});
	assert.equal(findTrigger('a /he', 5, [slash]), null, 'a mid-line slash is prose');
	assert.equal(
		findTrigger('x /plan', 7, [agent]),
		null,
		'an agent command is only the first character'
	);
	assert.equal(findTrigger('mail a@b.co', 11, [at]), null, 'an email is not a mention');
	assert.equal(findTrigger('hi @ali tan', 11, [at]), null, 'whitespace ends the query');
	assert.deepEqual(findTrigger('see @employees/al', 17, [slash, at]), {
		trigger: at,
		start: 4,
		query: 'employees/al'
	});
});

test('picking rewrites the trigger and its query, keeping the text after the caret', () => {
	const found = findTrigger('/pl rest', 3, [agent]);
	assert.ok(found);
	assert.deepEqual(applyItem('/pl rest', found, 3, { id: 'plan', label: 'plan', run() {} }), {
		text: ' rest',
		caret: 0
	});
	const m = findTrigger('hi @ac', 6, [at]);
	assert.ok(m);
	assert.deepEqual(applyItem('hi @ac', m, 6, { id: 'a', label: 'Acme' }), {
		text: 'hi @Acme ',
		caret: 9
	});
	assert.deepEqual(
		filterItems(
			[
				{ id: 'a', label: 'Heading 1' },
				{ id: 'b', label: 'Quote' }
			],
			'head'
		).map((i) => i.id),
		['a']
	);
});

test('scoped searches keep spaces, stop at newlines and use the nearest mention', () => {
	const search = { ...at, spaces: true };
	const text = 'Compare @customers Acme & Sons';
	assert.deepEqual(findTrigger(text, text.length, [search]), {
		trigger: search,
		start: 8,
		query: 'customers Acme & Sons'
	});
	const command = { ...agent, spaces: true };
	assert.deepEqual(findTrigger('/customers Acme & Sons', 22, [command]), {
		trigger: command,
		start: 0,
		query: 'customers Acme & Sons'
	});
	assert.equal(findTrigger('@customers Acme\nnext', 20, [search]), null);
	const nearest = '@customers Acme and @sales';
	assert.equal(findTrigger(nearest, nearest.length, [search])?.query, 'sales');
	assert.equal(findTrigger('name@example.com', 16, [search]), null);
	assert.equal(
		findTrigger('open the page / with', 20, [{ ...search, char: '/' }]),
		null,
		'a character with a space after it is prose'
	);
	const scopedSlash: CommandTrigger = {
		char: '/',
		start: 'word',
		spaces: (q) => q.startsWith('customers '),
		items: () => Effect.succeed([])
	};
	assert.deepEqual(findTrigger('/customers Acme & Sons', 22, [scopedSlash]), {
		trigger: scopedSlash,
		start: 0,
		query: 'customers Acme & Sons'
	});
	assert.equal(findTrigger('/hello world', 12, [scopedSlash]), null);
});

test('parseMarkdownMentions reconstructs workspace reference chips and ignores external URLs', () => {
	assert.deepEqual(
		parseMarkdownMentions(
			'Check [@Acme](customers/c1) and [@Sales](/app/sales) vs [@ext](https://example.com)'
		),
		[
			'Check ',
			{ kind: 'ref', label: '@Acme', text: '[@Acme](customers/c1)' },
			' and ',
			{ kind: 'ref', label: '@Sales', text: '[@Sales](/app/sales)' },
			' vs [@ext](https://example.com)'
		]
	);
});

test('overlapping events share lanes by cluster; a month is whole Monday-first weeks', () => {
	const e = (id: string, h0: number, h1: number) => ({
		id,
		title: id,
		start: new Date(2026, 0, 5, h0),
		end: new Date(2026, 0, 5, h1)
	});
	const l = lanes([e('a', 9, 11), e('b', 10, 12), e('c', 13, 14)]);
	assert.deepEqual(
		[l.get('a'), l.get('b'), l.get('c')],
		[
			{ lane: 0, of: 2 },
			{ lane: 1, of: 2 },
			{ lane: 0, of: 1 }
		]
	);
	const grid = monthGrid(new CalendarDate(2026, 2, 10));
	assert.equal(grid.length % 7, 0);
	assert.equal(grid[0]?.toString(), '2026-01-26');
	assert.equal(
		step('month', new CalendarDate(2026, 1, 31), 1).month,
		2,
		'Jan 31 + a month is February, not March'
	);
});

test('Markdown loads only same-origin images; a remote one is a link, never fetched on render', async () => {
	// the Markdown parser loads with the first text asked for
	const remote = await vi.waitFor(() => {
		const html = markdown_blocks(
			'![x](https://evil.example/p?d=secret) ![y](//evil.example/q)'
		)?.join('');
		assert.ok(html !== undefined);
		return html;
	});
	assert.doesNotMatch(remote, /<img/);
	assert.match(
		remote,
		/<a href="https:\/\/evil\.example\/p\?d=secret" rel="noopener noreferrer nofollow"/
	);
	assert.match(
		markdown_blocks('![chart](/files/chart.png)')?.join('') ?? '',
		/<img src="\/files\/chart\.png"/
	);
	assert.match(
		markdown_blocks('Ask [@Sales](/app/sales)')?.join('') ?? '',
		/<a href="\/app\/sales" data-mention-link>@Sales<\/a>/
	);
});

test('ReadonlyMarkdown shows Markdown once its parser has loaded, and is busy no longer', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(ReadonlyMarkdown, { target, props: { value: '**bold** <b>raw</b>' } });
	await vi.waitFor(() => assert.equal(target.querySelector('strong')?.textContent, 'bold'));
	assert.equal(target.querySelector('b'), null, 'raw HTML stays text');
	assert.equal(target.querySelector('[aria-busy]'), null, 'a print waits no longer');
	await unmount(view);
});
