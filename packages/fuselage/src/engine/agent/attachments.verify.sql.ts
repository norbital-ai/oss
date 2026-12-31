// Statement cases of `attachments.sql.ts`, described against the reference schema.
import { contentSql, mediaSql, uploadedSql } from './attachments.sql.ts';

const FILE = '0192e5b0-0000-7000-8000-000000000001';
const MEMBER = '0192e5b0-0000-7000-8000-00000000000a';

export const cases = () => [
	{ name: 'uploaded files', statement: uploadedSql([FILE], MEMBER) },
	{ name: 'one file', statement: contentSql(FILE) },
	{ name: 'media', statement: mediaSql([FILE]) }
];
