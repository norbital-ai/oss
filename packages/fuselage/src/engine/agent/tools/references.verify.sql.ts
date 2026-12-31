// Statement cases of `references.sql.ts`: the statement of a repository reference, described against the reference schema.
import { referenceIndexSql } from './references.sql.ts';

const FILE = '0192e5b0-0000-7000-8000-000000000001';
const MEMBER = '0192e5b0-0000-7000-8000-000000000002';

export const cases = () => [
	{ name: 'a snapshot by its file id', statement: referenceIndexSql('id', FILE, MEMBER) },
	{ name: 'snapshots by name', statement: referenceIndexSql('name', 'org/repo@main', MEMBER) }
];
