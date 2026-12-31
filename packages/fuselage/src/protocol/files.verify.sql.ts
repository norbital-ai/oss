// Statement cases of `files.sql.ts`: the file route's one statement, described against the reference schema.
import type { EngineManifest } from '../engine/manifest.ts';
import { fileSql } from './files.sql.ts';

export const cases = (_m: EngineManifest) => [
	{ name: 'a stored file', statement: fileSql('0192e5b0-0000-7000-8000-000000000001') }
];
