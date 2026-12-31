// Statement cases of `bulletin.sql.ts`: each of the workspace Bulletin's statements, described against the reference schema.
import {
	conversationSql,
	createdSql,
	eventsSql,
	groupedSql,
	linkedSql,
	linkTargetSql,
	participantsSql,
	pendingApprovalSql,
	staffSql,
	taskEndedSql,
	ticketSql,
	ticketsSql,
	transitionSql,
	undoneSql
} from './bulletin.sql.ts';
import type { EngineManifest } from './manifest.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const TICKET = '0192e5b0-0000-7000-8000-000000000001';
const MEMBER = '0192e5b0-0000-7000-8000-000000000002';
const RUN = 'bulletin/run';

export const cases = (_m: EngineManifest) => [
	{ name: 'every ticket', statement: ticketsSql() },
	{ name: 'one ticket', statement: ticketSql(TICKET) },
	{ name: 'staff', statement: staffSql() },
	{ name: 'a task ended', statement: taskEndedSql(RUN, 'blocked', 'conversation', NOW, []) },
	{ name: 'a report grouped', statement: groupedSql(TICKET, 'open', 'Text', {}, [], NOW) },
	{
		name: 'a ticket created',
		statement: createdSql({
			id: TICKET,
			member: MEMBER,
			reporter: 'mei@example.com',
			kind: 'feedback',
			title: 'Text',
			body: 'Text',
			route: null,
			files: [],
			at: NOW,
			participants: {},
			events: [],
			links: []
		})
	},
	{ name: 'events added', statement: eventsSql(TICKET, []) },
	{ name: 'participants', statement: participantsSql(TICKET, {}) },
	{ name: 'a ticket linked', statement: linkedSql(TICKET, 'done', [], [], NOW) },
	{ name: 'a ticket linked to', statement: linkTargetSql(TICKET, {}, [], NOW) },
	{ name: 'a pending approval', statement: pendingApprovalSql('conversation') },
	{
		name: 'a ticket moved on',
		statement: transitionSql(
			TICKET,
			{
				status: 'working',
				title: 'Text',
				run: RUN,
				at: NOW,
				conversation: null,
				events: [],
				participants: {},
				links: []
			},
			{ status: 'open', updated_at: NOW, events: 0 }
		)
	},
	{
		name: 'a move undone',
		statement: undoneSql(TICKET, { status: 'open', run: null, conversation: null }, 0, RUN, 'entry')
	},
	{ name: 'a run’s conversation', statement: conversationSql(RUN, 'conversation') }
];
