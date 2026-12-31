// Statement cases of `preferences.sql.ts` and of the read `preferences.ts` keeps for callers that send it with reads of
// their own, described against the reference schema.
import {
	linkCodeSql,
	linkSql,
	switchOffSql,
	switchOnSql,
	unlinkOthersSql,
	useCodeSql,
	channelsRead
} from './preferences.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const MEMBER = '0192e5b0-0000-7000-8000-000000000001';
const CONNECTION = '0192e5b0-0000-7000-8000-000000000002';
const CODE = 'ABCDEFGHJKLM';

export const cases = () => [
	{ name: 'channels', statement: channelsRead(MEMBER) },
	{ name: 'switch on', statement: switchOnSql(MEMBER, 'email') },
	{ name: 'switch off', statement: switchOffSql(MEMBER, 'email') },
	{ name: 'link code', statement: linkCodeSql(CODE, MEMBER, CONNECTION, NOW) },
	{ name: 'use a code', statement: useCodeSql(CODE, CONNECTION, NOW) },
	{ name: 'unlink others', statement: unlinkOthersSql(CONNECTION, 'a', MEMBER) },
	{ name: 'link', statement: linkSql(MEMBER, CONNECTION, 'a', NOW) }
];
