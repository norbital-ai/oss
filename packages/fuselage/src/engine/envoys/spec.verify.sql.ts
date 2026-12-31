// Statement cases of `spec.sql.ts` and of the read `spec.ts` keeps for callers that send it with reads of their own,
// described against the reference schema.
import { envoySql, activeEnvoysSql } from './spec.sql.ts';

export const cases = () => [
	{ name: 'envoy', statement: envoySql('0192e5b0-0000-7000-8000-000000000001') },
	{ name: 'active envoys', statement: activeEnvoysSql() }
];
