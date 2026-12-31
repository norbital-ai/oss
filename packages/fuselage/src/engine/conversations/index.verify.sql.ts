// Statement cases of `index.sql.ts`: each of the conversations' statements, described against the reference schema.
import { Effect } from 'effect';
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { boot_triggers } from '../runs/queue.ts';
import type { Inbound } from './inbound.ts';
import type { Instance } from './index.ts';
import {
	clearCommit,
	importFenceSql,
	instanceSql,
	linkedThreadSql,
	messageCommit,
	ownSendSql,
	recentThreadsSql,
	revokeCommit,
	seenThreadSql,
	sendCommit,
	sourceAtSql,
	storedThreadSql,
	typingCommit,
	versionSql
} from './index.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const INSTANCE = '0192e5b0-0000-7000-8000-000000000001';
const MESSAGE = '0192e5b0-0000-7000-8000-000000000002';
const FILE = '0192e5b0-0000-7000-8000-000000000003';
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

const chat: Instance = {
	id: INSTANCE,
	name: 'WhatsApp',
	integration: 'whatsapp',
	owner: null,
	kind: 'chat',
	handle: 'phone',
	import_start: { kind: 'all' },
	importStartRaw: { kind: 'all' },
	listen: null,
	classifier: null
};
const mailbox: Instance = {
	...chat,
	name: 'Email',
	integration: 'email',
	kind: 'email',
	handle: 'email'
};
const text: Inbound = {
	id: 'p1',
	thread: '6591234567',
	sent_at: NOW,
	source_at: null,
	sender: '6591234567',
	sender_name: 'A',
	text: 'Hello',
	reply_to: null,
	group: false,
	direction: 'inbound',
	invocation: 'direct',
	version: NOW,
	deleted: false,
	history: false,
	attachments: [],
	mentions: [],
	title: null,
	email: null,
	references: []
};
const mail: Inbound = {
	...text,
	thread: 'thread\u001fa@example.com',
	sender: 'a@example.com',
	email: { subject: 'Re: Order', authenticated: true, headers: {} },
	references: ['<sent@example.com>']
};
const seen = { thread: '6591234567', kind: 'dm', title: 'A' } as const;

type Verb = 'create' | 'update' | 'delete';
/** `m` with what listens to messages: an automation on `verbs`, and a sync that reads and writes over the instance. */
const listening = (m: EngineManifest, verbs: readonly [Verb, ...Verb[]]) => {
	const variant: EngineManifest = {
		...m,
		automations: {
			hears: { description: 'Hears', policies: ['p'], on: [{ model: 'sys_message', verbs }] }
		},
		exposures: {
			...m.exposures,
			tags: {
				queries: { default: { tags: { fields: 'all' } } },
				syncs: { chats: { with: 'whatsapp', read: true, write: true } }
			}
		}
	};
	Effect.runSync(boot_triggers(variant));
	return variant;
};

export const cases = (m: EngineManifest) => {
	const creates = listening(m, ['create']),
		edits = listening(m, ['update', 'delete']);
	const message = (
		over: Partial<Inbound> = {},
		inst: Instance = chat,
		manifest: EngineManifest = m
	) =>
		committed(
			messageCommit(
				manifest,
				inst,
				{ ...text, ...over },
				{ id: MESSAGE, seen, files: [], refs: [], now: NOW }
			)
		);
	const revoke = { ...text, thread: '', deleted: true };
	return [
		{ name: 'an instance', statement: instanceSql(INSTANCE) },
		{ name: 'an own send', statement: ownSendSql(INSTANCE, 'p1') },
		{
			name: 'the thread a mail refers to',
			statement: linkedThreadSql(INSTANCE, ['<sent@example.com>'], ['a@example.com'], 'inbound')
		},
		{ name: 'a thread kept out', statement: seenThreadSql(INSTANCE, seen, text) },
		{ name: 'when a message was sent', statement: sourceAtSql(MESSAGE, INSTANCE) },
		{ name: 'the stored version', statement: versionSql(MESSAGE) },
		{ name: 'the import fence', statement: importFenceSql(INSTANCE, { kind: 'all' }) },
		{ name: 'a bare revoke', statement: committed(revokeCommit(m, chat, revoke, MESSAGE, NOW)) },
		{
			name: 'a bare revoke with listeners and a sync',
			statement: committed(revokeCommit(edits, chat, revoke, MESSAGE, NOW))
		},
		{ name: 'a message', statement: message() },
		{
			name: 'a message on a connection with no handle',
			statement: message({}, { ...chat, handle: null })
		},
		{ name: 'a message sent by the account', statement: message({ direction: 'outbound' }) },
		{ name: 'a message from history', statement: message({ history: true }) },
		{
			name: 'a message of a personal connection',
			statement: message({}, { ...chat, owner: 'u1' })
		},
		{
			name: 'a message stored without triage',
			statement: message({}, { ...chat, classifier: { enabled: false } })
		},
		{ name: 'a message without a thread', statement: message({ thread: '' }) },
		{ name: 'a deleted message', statement: message({ deleted: true }) },
		{
			name: 'a message with files',
			statement: committed(
				messageCommit(m, chat, text, {
					id: MESSAGE,
					seen,
					files: [
						{
							position: 1,
							id: FILE,
							name: 'a.pdf',
							mime: 'application/pdf',
							size: 1,
							key: 'k',
							sha256: 's'
						}
					],
					refs: [{ id: FILE, name: 'a.pdf', mime: 'application/pdf', bytes: 1 }],
					now: NOW
				})
			)
		},
		{ name: 'a reply', statement: message({ reply_to: 'p0' }) },
		{ name: 'a mail that answers one', statement: message(mail, mailbox) },
		{
			name: 'a message a create listener hears',
			statement: message({ reply_to: 'p0' }, chat, creates)
		},
		{
			name: 'an account message a create listener hears',
			statement: message({ direction: 'outbound' }, chat, creates)
		},
		{ name: 'a message an edit listener hears', statement: message({}, chat, edits) },
		{
			name: 'a deletion an edit listener hears',
			statement: message({ deleted: true }, chat, edits)
		},
		{ name: 'a cleared chat', statement: committed(clearCommit(m, chat, '6591234567', NOW, NOW)) },
		{
			name: 'a cleared chat with a sync',
			statement: committed(clearCommit(edits, chat, '6591234567', NOW, NOW))
		},
		{ name: 'typing', statement: committed(typingCommit(INSTANCE, '6591234567', NOW)) },
		{ name: 'recent threads', statement: recentThreadsSql(INSTANCE, NOW) },
		{
			name: 'the stored messages of a thread',
			statement: storedThreadSql(INSTANCE, '6591234567', NOW, NOW, NOW)
		},
		{
			name: 'a send',
			statement: committed(
				sendCommit(
					{ id: MESSAGE, instance: INSTANCE, thread: 't', message: { to: 't', text: 'Hi' } },
					NOW
				)
			)
		},
		{
			name: "a sync's send",
			statement: committed(
				sendCommit(
					{ id: MESSAGE, instance: INSTANCE, thread: 't', message: { text: 'Hi' }, syncWrite: 'k' },
					NOW
				)
			)
		}
	];
};
