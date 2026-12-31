// Statement cases of `read.sql.ts`: the artifact reader's one statement, described against the reference schema.
import type { EngineManifest } from '../manifest.ts';
import { seededFilesSql } from './read.sql.ts';

export const cases = (_m: EngineManifest) => [
	{
		name: 'seeded files',
		statement: seededFilesSql(
			[
				{
					id: '0192e5b0-0000-5000-8000-000000000001',
					name: 'a.pdf',
					mime: 'application/pdf',
					size: 10,
					key: 'key',
					sha256: 'sha256',
					field: 'orders.file'
				}
			],
			'2026-09-25T10:00:00.000Z'
		)
	}
];
