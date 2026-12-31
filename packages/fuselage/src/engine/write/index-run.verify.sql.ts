// Statement cases of `index-run.sql.ts`: each of the index run's statements, described against the reference schema.
import { index_column } from '@norbital-ai/store';
import { commitSql } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { continueCommit, pendingSql, vectorsSql } from './index-run.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const ORDER = '0192e5b0-0000-7000-8000-000000000001';
const COLUMN = index_column('meaning');

export const cases = (_m: EngineManifest) => {
	const next = continueCommit(
		'fuselage.index',
		{ model: 'orders', index: 'meaning', after: ORDER },
		NOW
	);
	return [
		{ name: 'the run that goes on', statement: commitSql(next.chain, next.select) },
		{ name: 'the first page', statement: pendingSql('orders', COLUMN, 'uuid', '') },
		{ name: 'a later page', statement: pendingSql('orders', COLUMN, 'uuid', ORDER) },
		{
			name: 'vectors',
			statement: vectorsSql('orders', COLUMN, 'uuid', [{ id: ORDER, revision: 1, v: '[0.1,0.2]' }])
		}
	];
};
