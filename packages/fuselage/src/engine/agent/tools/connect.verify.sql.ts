// Statement cases of `connect.sql.ts`: each statement of `connect`, described against the reference schema.
import { connectionSql, envoyChannelSql, sharedConnectionNameSql } from './connect.sql.ts';

const CONNECTION = '0192e5b0-0000-7000-8000-000000000001';
const MEMBER = '0192e5b0-0000-7000-8000-000000000002';
const ENVOY = '0192e5b0-0000-7000-8000-000000000003';

export const cases = () => [
	{
		name: 'a connection a member reaches',
		statement: connectionSql(CONNECTION, MEMBER, true, 'whatsapp')
	},
	{ name: "a shared connection's name", statement: sharedConnectionNameSql(CONNECTION) },
	{ name: "an envoy's channel", statement: envoyChannelSql(ENVOY, 'whatsapp') }
];
