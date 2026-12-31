// Statement cases of `inbox.sql.ts`, described against the reference schema.
import { inboxPageSql } from './inbox.sql.ts';

export const cases = () => [
	{ name: 'a page of the inbox', statement: inboxPageSql('member:u1', null, 200) }
];
