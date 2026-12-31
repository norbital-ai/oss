// Statement cases of `log-read.sql.ts`, described against the reference schema.
import { connectionsSql, namesSql } from './log-read.sql.ts';
import type { EngineManifest } from './manifest.ts';

export const cases = (_m: EngineManifest) => [
	{ name: 'names by id', statement: namesSql(['0192e5b0-0000-7000-8000-000000000001']) },
	{ name: 'connections asked for', statement: connectionsSql('Mail') }
];
