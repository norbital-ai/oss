// Statement cases of `mail.sql.ts`, described against the reference schema.
import { mailNoticesSql, mailWorkspaceSql } from './mail.sql.ts';

export const cases = () => [
	{ name: 'the notices to email', statement: mailNoticesSql(['n1']) },
	{ name: 'the workspace name', statement: mailWorkspaceSql() }
];
