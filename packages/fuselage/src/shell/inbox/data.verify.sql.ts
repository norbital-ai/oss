// Statement cases of `data.sql.ts`: the inbox's own reads, described against the reference schema.
import type { EngineManifest } from '../../engine/manifest.ts';
import { noticesSql, unreadSql } from './data.sql.ts';

const MEMBER = '0192e5b0-0000-7000-8000-000000000001';

export const cases = (_m: EngineManifest) => [
	{ name: 'latest notices', statement: noticesSql(MEMBER) },
	{ name: 'unread notices', statement: unreadSql(MEMBER) }
];
