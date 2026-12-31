// Statement case of `ingest-view.sql.ts`: the statement of an ingest's view, described against the reference schema.
import { storedFilesSql } from './ingest-view.sql.ts';

export const cases = () => [
	{
		name: "an ingest's stored files",
		statement: storedFilesSql(['0192e5b0-0000-7000-8000-000000000001'])
	}
];
