// Statement cases of `translate.sql.ts`: each of the translator's statements, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import {
	clearCommit,
	continueCommit,
	marksSql,
	saveMarksSql,
	storeCommit,
	waitingSql
} from './translate.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const ID = '0192e5b0-0000-7000-8000-000000000001';
const MODEL = 'orders';
const FIELDS = ['title'];
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (m: EngineManifest) => [
	{ name: 'marks', statement: marksSql() },
	{ name: 'save marks', statement: saveMarksSql({ orders: 'title en,zh' }) },
	{ name: 'clear', statement: committed(clearCommit(m, MODEL)) },
	{ name: 'waiting, first page', statement: waitingSql(m, MODEL, FIELDS, '', 20) },
	{ name: 'waiting, next page', statement: waitingSql(m, MODEL, FIELDS, ID, 20) },
	{
		name: 'store',
		statement: committed(
			storeCommit(m, MODEL, FIELDS, [
				{ id: ID, texts: { title: 'Desk' }, entries: { title: { of: 'en', zh: '桌子' } } }
			])
		)
	},
	{ name: 'continue', statement: committed(continueCommit(NOW)) }
];
