// Statement cases of `senders.sql.ts`: each of the envoy senders' statements, described against the reference schema.
import type { EngineManifest } from '../manifest.ts';
import { membersSql, teamsSql } from './senders.sql.ts';

const INSTANCE = '0192e5b0-0000-7000-8000-000000000001';
const MEMBER = '0192e5b0-0000-7000-8000-000000000002';
const KINDS = ['email', 'phone', 'telegram', 'slack', 'discord'] as const;

export const cases = (m: EngineManifest) => [
	{ name: 'members by linked account', statement: membersSql(INSTANCE, null, ['a'], []) },
	...KINDS.map((kind) => ({
		name: `members by ${kind}`,
		statement: membersSql(INSTANCE, kind, ['a'], ['a'])
	})),
	{ name: 'teams', statement: teamsSql(m.workspace, [MEMBER], '2026-09-25T10:00:00.000Z') }
];
