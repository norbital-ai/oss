// Statement cases of `sms.sql.ts`, described against the reference schema.
import { smsNoticesSql, smsWorkspaceSql } from './sms.sql.ts';

export const cases = () => [
	{ name: 'the notices to text', statement: smsNoticesSql(['n1']) },
	{ name: 'the workspace name', statement: smsWorkspaceSql() }
];
