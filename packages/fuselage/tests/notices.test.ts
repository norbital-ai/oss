import { describe, expect, it } from 'vitest';
import { hasNoticeUrl, noticeAge, noticeSegments, sortNotices } from '../src/shell/notices.ts';
import { notice_path, notice_target, notice_url } from '../src/protocol/wire.ts';
import type { NoticeRow } from '../src/protocol/schema.ts';

const notice = (id: string, fields: Partial<NoticeRow> = {}): NoticeRow => ({
	id,
	source: 'app',
	title: id,
	body: null,
	link: null,
	at: '2026-11-05T00:00:00.000Z',
	read: false,
	...fields
});
const order = { model: 'orders', id: '1' };

describe('the bell’s sorting', () => {
	it('keeps what the platform says apart from what the workspace’s apps do, by who speaks and not by its id', () => {
		const { forYou, workspace } = sortNotices([
			notice('merged', { source: 'workspace' }),
			notice('event:assigned')
		]);
		expect(forYou.map((group) => group.key)).toEqual(['event:assigned']);
		expect(workspace.map((group) => group.key)).toEqual(['merged']);
	});
	it('reads every notice about one record as one line, newest on top, in place of its newest', () => {
		const { forYou } = sortNotices([
			notice('newer', { link: order }),
			notice('other'),
			notice('older', { link: order, read: true })
		]);
		expect(forYou.map((group) => group.key)).toEqual(['orders/1', 'other']);
		expect(forYou[0]?.rows.map((row) => row.id)).toEqual(['newer', 'older']);
		expect(forYou[0]?.unread).toEqual(['newer']);
	});
	it('never merges notices that name no record', () => {
		expect(sortNotices([notice('a'), notice('b')]).forYou).toHaveLength(2);
	});
	it('groups notices that share a workspace path or external url', () => {
		const { forYou } = sortNotices([
			notice('p2', { link: { path: '/?agent=c1', label: 'Open conversation' } }),
			notice('p1', { link: { path: '/?agent=c1' } }),
			notice('u1', { link: { url: 'https://example.org/docs', label: 'Docs' } })
		]);
		expect(forYou.map((g) => g.key)).toEqual(['path:/?agent=c1', 'url:https://example.org/docs']);
		expect(forYou[0]?.rows.map((r) => r.id)).toEqual(['p2', 'p1']);
	});
});
describe('notice links and inline URL parsing', () => {
	it('resolves record, path, and external url links safely', () => {
		expect(notice_path({ model: 'orders', id: '1' })).toBe('/inbox?record=orders/1');
		expect(notice_path({ path: '/?agent=conv-1', label: 'Open' })).toBe('/?agent=conv-1');
		expect(notice_path({ path: '//evil.com' })).toBe('/inbox');
		expect(notice_url('https://app.norbital.ai/acme', { path: '/?agent=conv-1' })).toBe(
			'https://app.norbital.ai/acme/?agent=conv-1'
		);
		expect(notice_url('https://app.norbital.ai/acme', { url: 'https://status.norbital.ai/1' })).toBe(
			'https://status.norbital.ai/1'
		);
		expect(notice_target({ url: 'javascript:alert(1)' })).toBeNull();
		expect(notice_target({ path: '/command-center/alerts', label: 'View alerts' })).toEqual({
			kind: 'path',
			href: '/command-center/alerts',
			label: 'View alerts'
		});
	});
	it('extracts inline http(s) URLs without trailing punctuation', () => {
		const text = 'Check https://app.norbital.ai/orders/42, then see https://docs.norbital.ai/help.';
		expect(hasNoticeUrl(text)).toBe(true);
		expect(noticeSegments(text)).toEqual([
			{ kind: 'text', text: 'Check ' },
			{ kind: 'link', text: 'https://app.norbital.ai/orders/42', href: 'https://app.norbital.ai/orders/42' },
			{ kind: 'text', text: ', then see ' },
			{ kind: 'link', text: 'https://docs.norbital.ai/help', href: 'https://docs.norbital.ai/help' },
			{ kind: 'text', text: '.' }
		]);
	});
});
describe('a notice’s age', () => {
	const now = Date.parse('2026-11-05T12:00:00.000Z');
	it.each([
		['2026-11-05T11:59:30.000Z', 'now'],
		['2026-11-05T11:55:00.000Z', '5m'],
		['2026-11-05T09:00:00.000Z', '3h'],
		['2026-11-03T12:00:00.000Z', '2d'],
		['2026-10-15T12:00:00.000Z', '3w']
	])('%s reads %s', (at, age) => expect(noticeAge(at, now)).toBe(age));
});
