// Statement cases of `triage.sql.ts`: each of channel triage's statements, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { WriteTrigger } from '../runs/queue.ts';
import {
	bindingsSql,
	conversationSql,
	envoyCommit,
	holdCommit,
	lastAnswerSql,
	pendingCommit,
	settleCommit,
	typingThreadSql,
	unsettledSql,
	windowSql,
	type From
} from './triage.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const INSTANCE = '0192e5b0-0000-7000-8000-000000000001';
const CONVERSATION = '0192e5b0-0000-7000-8000-000000000002';
const MESSAGE = '0192e5b0-0000-7000-8000-000000000003';
const ENVOY = '0192e5b0-0000-7000-8000-000000000004';
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

const from = (
	direction: 'inbound' | 'outbound',
	handle: From[1]['handle'],
	kind: From[1]['kind'] = 'chat'
): From => [[{ direction, sender: '6591234567', authenticated: null }], { kind, handle }, INSTANCE];
const nothing = { ignored: [], workspace: [], tells: [], continues: false };
const hears: WriteTrigger = {
	automation: 'hears',
	model: 'sys_message',
	verbs: ['create'],
	refs: ['conversation']
};
const settled = (
	plan: Partial<Parameters<typeof settleCommit>[0]>,
	listeners: readonly WriteTrigger[] = [],
	by?: From
) => committed(settleCommit({ ...nothing, ...plan }, CONVERSATION, NOW, listeners, by));

export const cases = () => [
	{ name: 'the conversation', statement: conversationSql(CONVERSATION) },
	{ name: 'its unsettled messages with files', statement: unsettledSql(CONVERSATION, 50, true) },
	{ name: 'its unsettled messages', statement: unsettledSql(CONVERSATION, 50, false) },
	{ name: 'its earlier messages', statement: windowSql(CONVERSATION) },
	{ name: 'its envoys', statement: bindingsSql(CONVERSATION) },
	{ name: "the assistant's last message", statement: lastAnswerSql(CONVERSATION) },
	{ name: 'where typing shows', statement: typingThreadSql(CONVERSATION) },
	{ name: 'its envoy', statement: committed(envoyCommit(CONVERSATION, ENVOY)) },
	{ name: 'settled for the history', statement: settled({ ignored: [MESSAGE] }) },
	{ name: 'settled for the listeners', statement: settled({ workspace: [MESSAGE] }) },
	{
		name: 'told to a listener',
		statement: settled({ tells: [MESSAGE] }, [hears], from('inbound', 'phone'))
	},
	{
		name: 'told to a batched listener',
		statement: settled({ tells: [MESSAGE] }, [{ ...hears, batch: 2000 }], from('inbound', null))
	},
	{ name: 'a full read, from nobody', statement: settled({ continues: true }) },
	{
		name: 'a full read, of what the account sent',
		statement: settled({ continues: true }, [], from('outbound', 'phone'))
	},
	{
		name: 'everything at once',
		statement: settled(
			{ ignored: [MESSAGE], workspace: [MESSAGE], tells: [MESSAGE], continues: true },
			[hears],
			from('inbound', 'email', 'email')
		)
	},
	{ name: 'being decided', statement: committed(pendingCommit(CONVERSATION, [MESSAGE])) },
	{
		name: 'a held burst',
		statement: committed(holdCommit(CONVERSATION, NOW, NOW, from('inbound', 'phone')))
	},
	{
		name: 'a held burst on a connection with no handle',
		statement: committed(holdCommit(CONVERSATION, NOW, NOW, from('inbound', null)))
	},
	{
		name: 'a held burst the account sent',
		statement: committed(holdCommit(CONVERSATION, NOW, NOW, from('outbound', 'phone')))
	}
];
