// Statement cases of `review.sql.ts`, described against the reference schema.
import { catalog_of } from '../access/pred.ts';
import type { EngineManifest } from '../manifest.ts';
import { checkpointsSql } from './review.sql.ts';

export const cases = (m: EngineManifest) => [
	{
		name: "a request's checkpoints",
		statement: checkpointsSql(catalog_of(m), 'orders', '0192e5b0-0000-7000-8000-000000000001')
	}
];
