// Statement cases of `notify.sql.ts`: each of the notices' statements, described against the reference schema.
import { attachmentsSql, convertedSql, deliveriesSql } from './notify.sql.ts';

const NOTICE = '0192e5b0-0000-7000-8000-000000000001:0';

export const cases = () => [
	{ name: 'attachments', statement: attachmentsSql([NOTICE]) },
	{ name: 'converted', statement: convertedSql([{ id: NOTICE, attachments: [], before: [] }]) },
	{ name: 'deliveries', statement: deliveriesSql([NOTICE]) }
];
