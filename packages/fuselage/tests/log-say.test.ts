// @vitest-environment happy-dom
// A log line as the shell says it: who made it and what happened, in words, with the line's own message as the detail.
import { expect, it } from '@effect/vitest';
import type { Json } from '../src/decl/values.ts';
import type { LogLine } from '../src/decl/workspace-client.ts';
import { say } from '../src/shell/logs/say.ts';

const COPY: { readonly [key: string]: string } = {
	'models.orders.label': 'Orders',
	'automations.tidy.label': 'Tidy up'
};
const said = (
	event: string,
	{
		by = null,
		person = null,
		automation = null,
		connection = null,
		...attributes
	}: Partial<LogLine> & { readonly [name: string]: Json },
	level: LogLine['level'] = 'info'
) =>
	say(
		{
			id: '1',
			at: '2026-12-19T08:00:00.000Z',
			level,
			event,
			by,
			person,
			automation,
			envoy: null,
			connection,
			invocation: 'i',
			run: null,
			conversation: null,
			attributes
		},
		{ t: (key) => COPY[key] ?? key, when: (at) => at.slice(11, 16) }
	);
const line = (...given: Parameters<typeof said>) => {
	const { who, text, detail } = said(...given);
	return [who, text, detail];
};
const KIS = {
	by: 'connection',
	connection: 'c1',
	connection_name: 'Accounts',
	model: 'orders'
} as const;

it('names a person, an automation with its starter, Norbius for whom it works, and a personal connection with its owner', () => {
	expect(
		said('act.settled', {
			by: 'person',
			person: 'u1',
			person_name: 'Ana',
			callable: 'orders.create'
		})
	).toMatchObject({
		who: 'Ana',
		text: 'Created Orders'
	});
	expect(
		said('run.finished', { by: 'automation', automation: 'tidy', person_name: 'Ana', ms: 1234 })
	).toMatchObject({
		who: 'Tidy up, started by Ana',
		detail: 'Took 1.2 s'
	});
	expect(
		said('console', { by: 'automation', automation: 'orders.effect.update', line: 'hi' })
	).toMatchObject({
		who: 'After saving Orders',
		text: 'hi'
	});
	expect(said('agent.turn', { by: 'assistant', person_name: 'Ana' }).who).toBe('Norbius for Ana');
	expect(
		said('connection.sent', { by: 'connection', connection_name: 'My mail', person_name: 'Ana' })
			.who
	).toBe('My mail · Ana');
	expect(said('console', { by: 'workspace', line: 'x' }).who).toBe('The workspace');
	expect(said('console', { line: 'from an older release' }).who).toBe('—');
});

it('tells what was refused from what broke on our side', () => {
	const act = { by: 'person', person_name: 'Ana', callable: 'orders.update' } as const;
	expect(line('act.refused', { ...act, code: 'forbidden' }, 'warn')).toEqual([
		'Ana',
		'Refused: Updated Orders',
		'forbidden'
	]);
	expect(line('act.refused', { ...act, code: 'internal' }, 'warn')).toEqual([
		'Ana',
		'Failed: Updated Orders',
		'The request failed.'
	]);
});

it('tells a call, a read and a page that failed, in their own words', () => {
	const failed = { by: 'person', person_name: 'Ana', message: 'TypeError: no rows' } as const;
	expect(line('call.failed', { ...failed, automation: 'tidy' }, 'error')).toEqual([
		'Ana',
		'Failed: Tidy up',
		'TypeError: no rows'
	]);
	expect(line('read.failed', { ...failed, model: 'orders' }, 'error')).toEqual([
		'Ana',
		'Failed reading Orders',
		'TypeError: no rows'
	]);
	expect(line('page.failed', { ...failed, route: '/app/orders/list' }, 'error')).toEqual([
		'Ana',
		'The page /app/orders/list failed',
		'TypeError: no rows'
	]);
});

it('says what a connection did, in counts a person reads, and what became of what failed', () => {
	expect(line('connection.read', { ...KIS, changed: 1, removed: 0 })).toEqual([
		'Accounts',
		'Brought in 1 change to Orders',
		null
	]);
	expect(line('connection.read', { ...KIS, changed: 12, removed: 3 })).toEqual([
		'Accounts',
		'Brought in 12 changes to Orders · Removed 3 from Orders',
		null
	]);
	expect(line('connection.read', { ...KIS, changed: 0, removed: 0, recovered: true })).toEqual([
		'Accounts',
		'Orders can be read again',
		null
	]);
	expect(
		line(
			'connection.read_failed',
			{ ...KIS, message: 'Timed out', retry_at: '2026-12-19T08:05:00.000Z' },
			'error'
		)
	).toEqual(['Accounts', 'Could not read Orders', 'Timed out · Tries again 08:05']);
	expect(line('connection.written', { ...KIS, op: 'create', count: 2 })).toEqual([
		'Accounts',
		'Sent 2 new records of Orders',
		null
	]);
	expect(
		said(
			'connection.write_failed',
			{ ...KIS, next: 'undone', message: 'Over the limit', record: 'o1' },
			'error'
		)
	).toMatchObject({
		text: 'A change to Orders was refused, and was undone here',
		detail: 'Over the limit',
		tone: 'error',
		record: { model: 'orders', id: 'o1' }
	});
	expect(
		line(
			'connection.notice_undelivered',
			{ ...KIS, error: "'Daily report' was not sent to Ana: this connection is paused." },
			'error'
		)
	).toEqual([
		'Accounts',
		'A notification was not delivered',
		"'Daily report' was not sent to Ana: this connection is paused."
	]);
	expect(
		line('connection.changed', {
			...KIS,
			by: 'person',
			person_name: 'Ana',
			change: 'changed',
			fields: ['write_account', 'name']
		})
	).toEqual(['Ana', 'Changed the settings', 'write account, name']);
});

it('keeps an event it does not know in its own words, and marks what only a maintainer reads', () => {
	expect(line('imports.sheet_rejected', { by: 'workspace', message: 'No header' }, 'warn')).toEqual(
		['The workspace', 'Imports sheet rejected', 'No header']
	);
	expect(said('ai.call', { by: 'assistant' }).technical).toBe(true);
	expect(
		said('connection.state', { ...KIS, to: 'error', message: 'Wrong password' }, 'error')
	).toMatchObject({
		text: 'The connection failed',
		detail: 'Wrong password',
		technical: false
	});
});
