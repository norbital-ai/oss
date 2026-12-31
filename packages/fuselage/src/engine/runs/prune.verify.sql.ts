// Statement cases of `prune.sql.ts`, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { continuePruneCommit, pruneCommit } from './prune.sql.ts';
import { RETENTION_DEFAULTS } from './retention.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (m: EngineManifest) => [
	{
		name: 'a retention pass',
		statement: committed(pruneCommit(m, NOW, RETENTION_DEFAULTS, '2026-09-25'))
	},
	{ name: 'the pass that goes on', statement: committed(continuePruneCommit(NOW)) }
];
