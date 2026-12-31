import { describe, expect, it } from '@effect/vitest';
import {
	cleanNoticeMarkdown,
	noticePlainText,
	parseNoticeBlocks,
	parseNoticeInline,
	stripInlineMarkup
} from '../src/protocol/notice-format.ts';
import { renderNoticeMail } from '../src/engine/runs/mail.ts';

describe('notice-format and HTML mail rendering', () => {
	it('parses headings, pipe tables, lists, and inline badges cleanly', () => {
		const body = [
			'Stock changed.',
			'',
			'### Can no longer be fulfilled (2)',
			'| Order | Tags | Amount |',
			'| --- | --- | ---: |',
			'| TR-2026-0001 | `SO` `Leo` | -15.775 MT |',
			'| TR-2026-0002 | `SO` `Anna` | -1.5 MT |',
			'',
			'- Follow up with purchasing'
		].join('\n');

		const blocks = parseNoticeBlocks(body);
		expect(blocks).toEqual([
			{ kind: 'paragraph', lines: ['Stock changed.'] },
			{ kind: 'heading', text: 'Can no longer be fulfilled (2)' },
			{
				kind: 'table',
				headers: ['Order', 'Tags', 'Amount'],
				alignments: ['left', 'left', 'right'],
				rows: [
					['TR-2026-0001', '`SO` `Leo`', '-15.775 MT'],
					['TR-2026-0002', '`SO` `Anna`', '-1.5 MT']
				]
			},
			{ kind: 'list', items: ['Follow up with purchasing'] }
		]);

		expect(parseNoticeInline('`SO` **TR-1** https://example.test/a.')).toEqual([
			{ kind: 'badge', text: 'SO' },
			{ kind: 'text', text: ' ' },
			{ kind: 'strong', text: 'TR-1' },
			{ kind: 'text', text: ' ' },
			{ kind: 'link', text: 'https://example.test/a', href: 'https://example.test/a' },
			{ kind: 'text', text: '.' }
		]);

		expect(stripInlineMarkup('Edited `SO` `Anna` · TR-1')).toBe('Edited SO Anna · TR-1');
		expect(noticePlainText(body)).not.toContain('| --- |');
		expect(noticePlainText(body)).toContain('TR-2026-0001 · SO Leo · -15.775 MT');
	});

	it('renders HTML tables and pill badges in emails while stripping markup from Subject and escaping HTML', () => {
		const mail = renderNoticeMail(
			'Norbital',
			'Edited `SO` `Leo` `Anna` · TR-2026-0001',
			[
				'What changed:',
				'',
				'| Field | Change |',
				'| --- | --- |',
				'| Qty | `1 MT` → `1.5 MT` |',
				'| Customer | <script>alert(1)</script> |'
			].join('\n'),
			'https://epg.norbital.ai/orders/1'
		);

		expect(mail.subject).toBe('[Norbital] Edited SO Leo Anna · TR-2026-0001');
		expect(mail.html).toContain('padding:12px');
		expect(mail.html).toContain('width:100%;background:#ffffff');
		expect(mail.html).not.toContain('max-width:');
		expect(mail.html).toContain('<table role="table"');
		expect(mail.html).toContain('<th align="left"');
		expect(mail.html).toContain('border-radius:9999px');
		expect(mail.html).toContain('>SO</span>');
		expect(mail.html).toContain('>1.5 MT</span>');
		expect(mail.html).not.toContain('<script>');
		expect(mail.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
		expect(mail.text).not.toContain('`');
		expect(mail.text).not.toContain('| --- |');
	});

	it('drops empty-row tables and their orphan headings from multi-section digests', () => {
		const digest = [
			'Stock changed.',
			'',
			'### Can no longer be fulfilled',
			'| Order | Detail |',
			'| --- | --- |',
			'| TR-1 | -10 MT |',
			'',
			'### Can be fulfilled again',
			'| Order | Detail |',
			'| --- | --- |',
			''
		].join('\n');
		const mail = renderNoticeMail('Norbital', 'Orders affected: 1', digest, 'https://example.test');
		expect(mail.html).toContain('Can no longer be fulfilled');
		expect(mail.html).toContain('TR-1');
		expect(mail.html).not.toContain('Can be fulfilled again');
		expect(mail.text).not.toContain('Can be fulfilled again');

		const cleaned = cleanNoticeMarkdown(digest);
		expect(cleaned).toContain('### Can no longer be fulfilled');
		expect(cleaned).toContain('| TR-1 | -10 MT |');
		expect(cleaned).not.toContain('Can be fulfilled again');
	});

	it('cleanNoticeMarkdown preserves standard Markdown constructs and fenced blocks', () => {
		const md = [
			'See [order TR-1](https://example.test/orders/1) and *notes*:',
			'',
			'1. First item',
			'2. Second item',
			'',
			'```md',
			'| Empty | InsideFence |',
			'| --- | --- |',
			'```'
		].join('\n');
		expect(cleanNoticeMarkdown(md)).toBe(md);
	});
});
