// Statement cases of `push.sql.ts`, described against the reference schema.
import { pushNoticesSql, subscribeSql, unsubscribeSql } from './push.sql.ts';

const USER = '0199a000-0000-7000-8000-00000000000a';
const ENDPOINT = 'https://push.example/device';

export const cases = () => [
	{ name: 'a device forgotten', statement: unsubscribeSql(USER, ENDPOINT) },
	{
		name: 'a device stored',
		statement: subscribeSql('0192e5b0-0000-7000-8000-000000000001', USER, {
			endpoint: ENDPOINT,
			keys: { p256dh: 'k', auth: 'a' }
		})
	},
	{ name: 'the notices to push', statement: pushNoticesSql(['n1']) }
];
