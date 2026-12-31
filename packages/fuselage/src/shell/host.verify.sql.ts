// Statement cases of `host.sql.ts`: the shell host's own reads, described against the reference schema.
import type { EngineManifest } from '../engine/manifest.ts';
import { agentConfigSql, bootNamesSql, instanceOwnerSql, memberNameSql } from './host.sql.ts';

const ID = '0192e5b0-0000-7000-8000-000000000001';

export const cases = (_m: EngineManifest) => [
	{ name: "a member's name", statement: memberNameSql(ID) },
	{ name: "a member's name and the workspace's", statement: bootNamesSql(ID) },
	{ name: "the assistant's settings", statement: agentConfigSql() },
	{ name: "an instance's owner", statement: instanceOwnerSql(ID) }
];
