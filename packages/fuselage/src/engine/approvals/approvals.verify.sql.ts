// Statement cases of `approvals.sql.ts`: each of the approvals' own reads, described against the reference schema.
import { catalog_of } from '../access/pred.ts';
import type { EngineManifest } from '../manifest.ts';
import { requestSql, zonesSql } from './approvals.sql.ts';

const REQUEST = '0192e5b0-0000-7000-8000-000000000001';
const RECORD = '0192e5b0-0000-7000-8000-000000000002';

export const cases = (m: EngineManifest) => {
	const orders = { dc: { model: 'orders', column: 'note' }, ids: [RECORD] },
		tags = { dc: { model: 'tags', column: 'name' }, ids: [RECORD] };
	return [
		{ name: 'a request', statement: requestSql(REQUEST) },
		{ name: "the zones of one cron's records", statement: zonesSql(catalog_of(m), [orders]) },
		{ name: "the zones of two crons' records", statement: zonesSql(catalog_of(m), [orders, tags]) }
	];
};
