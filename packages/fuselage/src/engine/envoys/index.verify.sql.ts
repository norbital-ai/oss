// Statement cases of `index.sql.ts`: each of the envoys' statements, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import { admitCommit, shipCommit, shippingSql } from './index.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const INSTANCE = '0192e5b0-0000-7000-8000-000000000002';
const MESSAGE = '0192e5b0-0000-7000-8000-000000000003';
const ASIDE = '0192e5b0-0000-7000-8000-000000000004';
const CHARGES = [{ rule: 'envoys.receive', bucket: 'a', limit: 5, windowMs: 60_000 }];
const SETTLED = [
	{ id: ASIDE, addressed: false, refused: null },
	{ id: MESSAGE, addressed: true, refused: 'rate_limited' }
];
const senderAs = (member: string | null) => ({
	envoy: { name: 'desk', instance: INSTANCE, sender: 'a', member, dm: true }
});
const committed = ({ chain, select }: Commit) => commitSql(chain, select);
const BATCH = { conversation: CONVERSATION, now: Date.parse(NOW) };

export const cases = () => [
	{
		name: 'admit nobody: an aside moved to the tail, a refused row in its place',
		statement: committed(admitCommit({ ...BATCH, charges: [], settled: SETTLED, admitted: [] }))
	},
	{
		name: 'admit a member',
		statement: committed(
			admitCommit({
				...BATCH,
				charges: [],
				settled: [],
				admitted: [{ id: MESSAGE, as: senderAs('m1') }]
			})
		)
	},
	{
		name: 'admit a visitor, charged, beside settled rows',
		statement: committed(
			admitCommit({
				...BATCH,
				charges: CHARGES,
				settled: SETTLED,
				admitted: [{ id: MESSAGE, as: senderAs(null) }]
			})
		)
	},
	{ name: 'shipping', statement: shippingSql(CONVERSATION) },
	{
		name: 'ship to a chat',
		statement: committed(shipCommit(CONVERSATION, INSTANCE, NOW, undefined))
	},
	{
		name: 'ship by email',
		statement: committed(
			shipCommit(CONVERSATION, INSTANCE, NOW, {
				to: 'a@example.com',
				subject: 'Re: Hello',
				thread: 't1'
			})
		)
	}
];
