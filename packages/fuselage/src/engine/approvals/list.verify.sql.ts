// Statement cases of `list.sql.ts`: each statement that lists approval requests, described against the reference schema.
import { catalog_of } from '../access/pred.ts';
import type { EngineManifest } from '../manifest.ts';
import {
	heldChangesSql,
	namesSql,
	recordedChangesSql,
	requestsSql,
	stalledSql
} from './list.sql.ts';

const REQUEST = '0192e5b0-0000-7000-8000-000000000001';

export const cases = (m: EngineManifest) => {
	const cat = catalog_of(m);
	const fields = (model: string) =>
		[model, [...(cat.models.get(model)?.fields.values() ?? [])]] as const;
	return [
		{ name: 'a page of requests', statement: requestsSql({}, null, 200) },
		{
			name: 'what a held model changed',
			statement: heldChangesSql(cat, [REQUEST], new Map([fields('orders')]))
		},
		{
			name: 'what two held models changed',
			statement: heldChangesSql(cat, [REQUEST], new Map([fields('orders'), fields('lines')]))
		},
		{
			name: 'what a closed request changed, as it keeps it',
			statement: recordedChangesSql(
				[{ id: REQUEST, until: '2026-09-25T10:00:00.000Z' }],
				new Map([fields('orders'), fields('lines')])
			)
		},
		{ name: 'requests nobody may decide', statement: stalledSql(m.workspace, [REQUEST], null) },
		{ name: 'names', statement: namesSql(['u1']) }
	];
};
