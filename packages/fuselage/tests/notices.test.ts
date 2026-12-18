import { syncNoticeReader } from '../src/engine/notifications/rows.ts';
import { renderNoticeForLocale } from '../src/engine/notifications/i18n.ts';
import { describe, expect, it } from 'vitest';
import { groupNotices, hasNoticeUrl, noticeAge, noticeSegments } from '../src/shell/notices.ts';
import { SHELL_ZH } from '../src/shell/i18n-zh.ts';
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

describe('the bell’s lines', () => {
	it('recovers only known old sync messages, preserving references and authored text', () => {
		const messages = { 'sync.refusal.missing': '{record}: No match.' };
		const read = syncNoticeReader(messages);
		const old = notice('sync:1:member', { title: 'Your change was refused', body: 'A-17: No match.' });
		const updated = read(old);
		expect(renderNoticeForLocale({
			workspace: { locale: 'en' }, messages,
			locales: { zh: { 'sync.refusal.missing': '{record}：没有匹配项。' } }
		}, 'zh-CN', updated, updated.i18n)).toEqual({ title: '您的修改被拒绝', body: 'A-17：没有匹配项。' });
		expect(read(updated)).toBe(updated);
		const ordinary = { ...old, id: 'app:2' };
		expect(read(ordinary)).toBe(ordinary);
		expect(read({ ...old, body: 'A-17: Unknown.' }).i18n?.body).toBeUndefined();
		expect(read({ ...old, i18n: { body: { key: 'authored' } } }).i18n?.body?.key).toBe('authored');
	});
	it('keep the order they came in, each naming who speaks, the platform or the workspace’s apps', () => {
		const groups = groupNotices([
			notice('merged', { source: 'workspace', link: order }),
			notice('event:assigned', { link: order })
		]);
		expect(groups.map((group) => [group.key, group.source])).toEqual([
			['workspace:orders/1', 'workspace'],
			['app:orders/1', 'app']
		]);
	});
	it('read every notice about one record as one line, newest on top, in place of its newest', () => {
		const groups = groupNotices([
			notice('newer', { link: order }),
			notice('other'),
			notice('older', { link: order, read: true })
		]);
		expect(groups.map((group) => group.key)).toEqual(['app:orders/1', 'app:other']);
		expect(groups[0]?.rows.map((row) => row.id)).toEqual(['newer', 'older']);
		expect(groups[0]?.unread).toEqual(['newer']);
	});
	it('never merge notices that name no record', () => {
		expect(groupNotices([notice('a'), notice('b')])).toHaveLength(2);
	});
	it('group notices that share a workspace path or external url', () => {
		const groups = groupNotices([
			notice('p2', { link: { path: '/?agent=c1', label: 'Open conversation' } }),
			notice('p1', { link: { path: '/?agent=c1' } }),
			notice('u1', { link: { url: 'https://example.org/docs', label: 'Docs' } })
		]);
		expect(groups.map((g) => g.key)).toEqual([
			'app:path:/?agent=c1',
			'app:url:https://example.org/docs'
		]);
		expect(groups[0]?.rows.map((r) => r.id)).toEqual(['p2', 'p1']);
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
	const zh = (key: string) => SHELL_ZH[key] ?? key;
	it.each([
		['2026-11-05T11:59:30.000Z', '刚刚'],
		['2026-11-05T11:55:00.000Z', '5 分钟前'],
		['2026-11-05T09:00:00.000Z', '3 小时前'],
		['2026-11-03T12:00:00.000Z', '2 天前'],
		['2026-10-15T12:00:00.000Z', '3 周前']
	])('%s reads %s in zh', (at, age) => expect(noticeAge(at, now, zh)).toBe(age));
});
