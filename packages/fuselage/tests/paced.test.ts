// A reply being written is shown as whole Markdown at every length (`readable`): nothing on screen changes its kind as
// the next characters land.
import { describe, expect, it } from '@effect/vitest';
import { readable } from '../src/shell/agent/paced.svelte.ts';

/** `text` with more of the reply to come. */
const at = (text: string) => readable(`${text}…`, text.length);

describe('a reply cut anywhere', () => {
	it('ends in a whole word, and closes what is open', () => {
		expect(at('Three invoices are sti')).toBe('Three invoices are');
		expect(at('Paid by **Acme Trad')).toBe('Paid by **Acme**');
		expect(at('Run `git log --onel')).toBe('Run `git log --`');
		expect(at('合計は三件です。残りは')).toBe('合計は三件です。残りは');
	});
	it('shows every word that arrived once it is at rest', () => {
		expect(readable('Three invoices are sti', 22)).toBe('Three invoices are sti');
		expect(readable('Paid by **', 10)).toBe('Paid by');
	});
	it('holds a link, a list marker and a heading mark until there is something to show', () => {
		expect(at('See [the invoice](/app/inv')).toBe('See');
		expect(at('See [the invoice](/app/invoices/1) and')).toBe('See [the invoice](/app/invoices/1)');
		// a lone dash under a line would turn that line into a heading
		expect(at('Two are open:\n- ')).toBe('Two are open:');
		expect(at('Two are open:\n\n## ')).toBe('Two are open:');
		expect(at('- one\n2. ')).toBe('- one');
	});
	it('shows a table from its header row on, a whole row at a time', () => {
		expect(at('Open:\n\n| Customer | Du')).toBe('Open:');
		expect(at('Open:\n\n| Customer | Due |\n')).toBe('Open:');
		expect(at('Open:\n\n| Customer | Due |\n| --- | -')).toBe('Open:');
		const table = 'Open:\n\n| Customer | Due |\n| --- | --- |';
		expect(at(`${table}\n`)).toBe(table);
		expect(at(`${table}\n| Acme | 1`)).toBe(table);
		expect(at(`${table}\n| Acme | 10 |\n`)).toBe(`${table}\n| Acme | 10 |`);
		expect(at('| a | b')).toBe('');
	});
	it('leaves a fence as it is', () => {
		expect(at('```ts\nconst a = [1, ')).toBe('```ts\nconst a = [1, ');
	});
	it('never takes back what a shorter cut showed, but for an open mark it closed', () => {
		const text =
			'**Summary** of `orders`:\n\n1. Acme owes **1,200.00** ([open](/app/x))\n2. Beta\n\n| Customer | Due |\n| --- | --- |\n| Acme | 10 |\n\nDone.';
		let before = '';
		for (let length = 0; length <= text.length; length++) {
			const shown = readable(text, length).replace(/(?:`|\*\*)$/, '');
			expect(text.startsWith(shown), JSON.stringify(shown)).toBe(true);
			expect(shown.length, JSON.stringify([before, shown])).toBeGreaterThanOrEqual(before.length);
			before = shown;
		}
	});
});
