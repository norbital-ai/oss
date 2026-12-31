// Statement cases of `file.sql.ts`: the file sync's one statement, described against the reference schema.
import type { EngineManifest } from '../manifest.ts';
import { importFileSql } from './file.sql.ts';

const FILE = '0192e5b0-0000-7000-8000-000000000001';
const MEMBER = '0192e5b0-0000-7000-8000-000000000002';

export const cases = (_m: EngineManifest) => [
	{ name: 'the uploaded file', statement: importFileSql(FILE, 'orders.$import.sheet', MEMBER) }
];
