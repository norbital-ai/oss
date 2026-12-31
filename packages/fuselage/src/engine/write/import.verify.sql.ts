// Statement cases of `import.sql.ts`: an import's own statement, described against the reference schema.
import { catalog_of } from '../access/pred.ts';
import type { EngineManifest } from '../manifest.ts';
import { keyedSql } from './import.sql.ts';

export const cases = (m: EngineManifest) => [
	{
		name: 'rows by one key field',
		statement: keyedSql(catalog_of(m), 'orders', ['title'], [{ title: 'A' }])
	},
	{
		name: 'rows by two key fields',
		statement: keyedSql(
			catalog_of(m),
			'lines',
			['label', 'amount'],
			[{ label: 'A', amount: '12.50' }]
		)
	}
];
