// Statement cases of `http.sql.ts`: the data routes' own statements, described against the reference schema.
import type { EngineManifest } from '../engine/manifest.ts';
import { markReadSql, tailSql } from './http.sql.ts';

const ID = '0192e5b0-0000-7000-8000-000000000001';

export const cases = (_m: EngineManifest) => [
	{
		name: 'mark notices read',
		statement: markReadSql(ID, false, [ID], '2026-09-25T10:00:00.000Z')
	},
	{ name: 'where a tail starts', statement: tailSql(ID, 50) }
];
