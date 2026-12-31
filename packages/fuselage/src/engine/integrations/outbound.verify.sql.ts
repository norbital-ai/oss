// Statement cases of `outbound.sql.ts`: each of outbound delivery's statements, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import type { ClaimToken } from '../queue.ts';
import {
	activateSql,
	attachmentsSql,
	claimCommit,
	cleanupCommit,
	drainCommit,
	epochSql,
	failedCommit,
	nextSql,
	parkedCommit,
	quietSql,
	recordCommit,
	referenceCommit,
	referencesSql,
	renewSql,
	resumeCommit,
	sentCommit
} from './outbound.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const MESSAGE = '0192e5b0-0000-7000-8000-000000000001';
const CONVERSATION = '0192e5b0-0000-7000-8000-000000000002';
const INSTANCE = '0192e5b0-0000-7000-8000-000000000003';
const TOKEN: ClaimToken = { id: MESSAGE, attempts: 1, claimed_at: NOW };
const DEFERRED = { kind: 'deferred', at: NOW, provider: 'fuselage', reason: 'busy' } as const;
const FAILURE = { status: 'queued', error: 'busy', next: NOW } as const;
const committed = ({ chain, select }: Commit) => commitSql(chain, select);
/** `m` with a sync on every model that reads and writes: a delivery report reaches its inbox. */
const synced = (m: EngineManifest): EngineManifest => ({
	...m,
	exposures: Object.fromEntries(
		Object.entries(m.exposures).map(
			([model, exposure]): [string, EngineManifest['exposures'][string]] => [
				model,
				{ ...exposure, syncs: { mirror: { with: 'mirror', read: true, write: true } } }
			]
		)
	)
});

export const cases = (m: EngineManifest) => [
	{ name: 'attachments', statement: attachmentsSql([MESSAGE]) },
	{ name: 'references', statement: referencesSql(CONVERSATION, MESSAGE) },
	{ name: 'renew a claim', statement: renewSql(TOKEN, NOW) },
	{ name: 'sent', statement: committed(sentCommit(m, TOKEN, MESSAGE, 'p1', NOW, null)) },
	{
		name: 'sent, told to a sync',
		statement: committed(sentCommit(synced(m), TOKEN, MESSAGE, 'p1', NOW, NOW))
	},
	{ name: 'parked', statement: committed(parkedCommit(TOKEN, MESSAGE, NOW, 'not connected')) },
	{
		name: 'failed, reported to nobody',
		statement: committed(
			failedCommit(m, TOKEN, MESSAGE, { ...FAILURE, noted: null, reported: undefined })
		)
	},
	{
		name: 'failed, reported',
		statement: committed(
			failedCommit(m, TOKEN, MESSAGE, { ...FAILURE, noted: DEFERRED, reported: DEFERRED })
		)
	},
	{
		name: 'failed, told to a sync',
		statement: committed(
			failedCommit(synced(m), TOKEN, MESSAGE, { ...FAILURE, noted: DEFERRED, reported: DEFERRED })
		)
	},
	{ name: 'cleanup', statement: committed(cleanupCommit('epoch')) },
	{ name: 'claim', statement: committed(claimCommit(NOW)) },
	{ name: 'quiet', statement: quietSql(NOW) },
	{ name: 'next', statement: nextSql(NOW) },
	{ name: 'the next delivery run', statement: committed(drainCommit(NOW)) },
	{
		name: 'recorded on each',
		statement: committed(
			recordCommit(
				m,
				{ ids: [MESSAGE] },
				{ kind: 'delivered', at: NOW, provider: 'fuselage', presumed: true }
			)
		)
	},
	{
		name: 'recorded by provider id',
		statement: committed(
			recordCommit(
				m,
				{ instance: INSTANCE, provider_id: 'p1' },
				{ kind: 'read', at: NOW, provider: 'mail' }
			)
		)
	},
	{
		name: 'recorded, told to a sync',
		statement: committed(
			recordCommit(
				synced(m),
				{ instance: INSTANCE, provider_id: 'p1' },
				{ kind: 'read', at: NOW, provider: 'mail' }
			)
		)
	},
	{ name: 'reference', statement: committed(referenceCommit(INSTANCE, MESSAGE, 'p1')) },
	{ name: 'resume', statement: committed(resumeCommit(INSTANCE, NOW)) },
	{ name: 'epoch', statement: epochSql() },
	{ name: 'activate', statement: activateSql('epoch') }
];
