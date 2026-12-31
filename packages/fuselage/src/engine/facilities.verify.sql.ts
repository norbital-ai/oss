// Statement cases of `facilities.sql.ts`, described against the reference schema.
import { recordFileSql, storedFileSql } from './facilities.sql.ts';
import type { EngineManifest } from './manifest.ts';

const FILE = '0192e5b0-0000-7000-8000-000000000001';

export const cases = (_m: EngineManifest) => [
	{ name: 'a stored file', statement: storedFileSql(FILE) },
	{
		name: 'a file recorded',
		statement: recordFileSql({
			id: FILE,
			name: 'note.txt',
			mime: 'text/plain',
			bytes: 4,
			key: 'blob',
			sha256: 'a'.repeat(64),
			field: 'orders.note',
			now: '2026-09-25T10:00:00.000Z',
			by: null
		})
	}
];
