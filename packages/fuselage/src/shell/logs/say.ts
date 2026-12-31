// A log line in a person's words: who made it, what happened, and what went wrong. The line itself stays data (its
// event and attributes), so the same one reads in each viewer's language; an event the shell does not know keeps its
// own words, and a workspace's `console` line is what it printed.
import { label } from '@norbital-ai/ui';
import { Predicate } from 'effect';
import type { Json } from '../../decl/values.ts';
import type { LogLine } from '../../decl/workspace-client.ts';
import { automation_name, phrase, words } from './phrase.ts';

type T = (key: string) => string;
export type Said = {
	/** Who or what made the line, and the icon of its kind. */
	readonly who: string;
	readonly icon: string;
	readonly text: string;
	/** What it said of itself: an error's own words, a figure. */
	readonly detail: string | null;
	readonly tone: 'plain' | 'good' | 'warn' | 'error';
	/** For whoever works on the workspace, not who works in it. */
	readonly technical: boolean;
	/** The one record it is about. */
	readonly record: { readonly model: string; readonly id: string } | null;
};

export const ICONS = {
	person: 'lucide:user',
	visitor: 'lucide:user-round-search',
	api_key: 'lucide:key-round',
	assistant: 'lucide:sparkles',
	envoy: 'lucide:bot-message-square',
	automation: 'lucide:workflow',
	connection: 'lucide:plug',
	workspace: 'lucide:building-2'
} as const;
export const TECHNICAL_EVENTS = [
	'ai.request',
	'ai.request.finished',
	'ai.call',
	'decision.made',
	'console.dropped',
	'prune.no_progress'
] as const;
const TECHNICAL = new Set<string>(TECHNICAL_EVENTS);

export function say(
	row: LogLine,
	{ t, when }: { readonly t: T; readonly when: (at: string) => string }
): Said {
	const a = row.attributes;
	const text = (name: string): string => {
		const value: Json | undefined = a[name];
		return Predicate.isString(value) ? value : typeof value === 'number' ? String(value) : '';
	};
	const number = (name: string): number => (typeof a[name] === 'number' ? a[name] : 0);
	const named = (model: string) => label({ t }, model);
	const fill = (key: string, values: { readonly [name: string]: string | number } = {}) =>
		Object.entries(values).reduce(
			(s, [name, value]) => s.replace(`{${name}}`, String(value)),
			t(key)
		);
	const counted = (
		one: string,
		many: string,
		count: number,
		values: { readonly [name: string]: string }
	) => fill(count === 1 ? one : many, { ...values, count });

	const person = text('person_name'),
		automation = row.automation ?? '',
		kind = Object.entries(ICONS).find(([by]) => by === row.by);
	const maker = (): string => {
		switch (row.by) {
			case 'person':
				return person || t('Someone');
			case 'visitor':
				return t('A visitor');
			case 'api_key':
				return t('An API key');
			case 'assistant':
				return person === '' ? 'Norbius' : fill('Norbius for {name}', { name: person });
			case 'envoy':
				return text('envoy_name') || t('An envoy');
			case 'automation':
				return person === ''
					? automation_name(t, automation)
					: fill('{name}, started by {person}', { name: automation_name(t, automation), person });
			case 'connection': {
				const name = text('connection_name') || named(text('integration'));
				return person === '' ? name : `${name} · ${person}`;
			}
			case 'workspace':
				return t('The workspace');
			// written before lines named their maker
			default:
				return '—';
		}
	};
	const message = text('message') || text('error');
	const model = named(text('model'));
	const retry =
		text('retry_at') === '' ? null : fill('Tries again {when}', { when: when(text('retry_at')) });
	const because =
		[message, retry].filter((part) => part !== null && part !== '').join(' · ') || null;

	const event = (): {
		readonly text: string;
		readonly detail?: string | null;
		readonly good?: true;
	} => {
		switch (row.event) {
			case 'connection.read': {
				if (a['recovered'] === true && number('changed') + number('removed') === 0)
					return { text: fill('{model} can be read again', { model }), good: true };
				const changed = number('changed'),
					removed = number('removed');
				const brought = counted(
					'Brought in 1 change to {model}',
					'Brought in {count} changes to {model}',
					changed,
					{ model }
				);
				const took = counted('Removed 1 from {model}', 'Removed {count} from {model}', removed, {
					model
				});
				return { text: removed === 0 ? brought : changed === 0 ? took : `${brought} · ${took}` };
			}
			case 'connection.read_failed':
				return { text: fill('Could not read {model}', { model }), detail: because };
			case 'connection.written':
				return {
					text: counted(
						a['op'] === 'create'
							? 'Sent 1 new record of {model}'
							: a['op'] === 'delete'
								? 'Sent 1 deletion from {model}'
								: 'Sent 1 change to {model}',
						a['op'] === 'create'
							? 'Sent {count} new records of {model}'
							: a['op'] === 'delete'
								? 'Sent {count} deletions from {model}'
								: 'Sent {count} changes to {model}',
						number('count'),
						{ model }
					),
					good: true
				};
			case 'connection.write_failed':
				return {
					text: fill(
						a['next'] === 'retry'
							? 'A change to {model} did not go through yet'
							: a['next'] === 'undone'
								? 'A change to {model} was refused, and was undone here'
								: 'A change to {model} was not sent',
						{ model }
					),
					detail: because
				};
			case 'connection.sent':
				return { text: t('Sent a message') };
			case 'connection.send_failed':
				return {
					text: t(
						a['next'] === 'retry'
							? 'A message did not go through yet'
							: a['next'] === 'uncertain'
								? 'A message may not have been sent'
								: 'A message was not sent'
					),
					detail: text('error') || null
				};
			case 'connection.notice_undelivered':
				return { text: t('A notification was not delivered'), detail: text('error') || null };
			case 'connection.webhook':
				return { text: t('The other side sent an update') };
			case 'connection.webhook_failed':
				return { text: t('An update from the other side could not be taken in'), detail: because };
			case 'connection.state':
				return a['to'] === 'connected'
					? { text: t('Connected'), good: true }
					: {
							text: t(
								a['to'] === 'error'
									? 'The connection failed'
									: a['to'] === 'unpaired'
										? 'Disconnected'
										: 'Connecting again'
							),
							detail: because
						};
			case 'connection.changed': {
				const fields = Array.isArray(a['fields']) ? a['fields'].filter(Predicate.isString) : [];
				return a['change'] === 'created'
					? { text: t('Added this connection') }
					: a['change'] === 'removed'
						? { text: t('Removed this connection') }
						: {
								text: t('Changed the settings'),
								detail: fields.map((field) => words(field)).join(', ') || null
							};
			}
			case 'act.settled':
				return { text: phrase(t, text('callable')) };
			case 'act.refused': {
				const what = phrase(t, text('callable'));
				// nobody refused it: something broke on our side
				return text('code') === 'internal'
					? { text: fill('Failed: {what}', { what }), detail: message || t('The request failed.') }
					: { text: fill('Refused: {what}', { what }), detail: message || words(text('code')) };
			}
			case 'read.refused':
				return { text: fill('Was refused reading {model}', { model }) };
			case 'read.failed':
				return { text: fill('Failed reading {model}', { model }), detail: because };
			case 'run.finished':
				return {
					text: t('Finished'),
					detail: fill('Took {seconds} s', { seconds: (number('ms') / 1000).toFixed(1) })
				};
			case 'run.failed':
				return { text: t('Failed'), detail: because };
			case 'call.failed':
				return {
					text: fill('Failed: {what}', { what: automation_name(t, automation) }),
					detail: because
				};
			case 'page.failed':
				return { text: fill('The page {page} failed', { page: text('route') }), detail: because };
			case 'run.retried':
				return { text: t('Failed, and will run again'), detail: because };
			case 'schedule.spin':
				return {
					text: fill('Keeps starting itself; slowed to once every {seconds} s', {
						seconds: number('seconds')
					})
				};
			case 'console':
				return { text: text('line') };
			case 'facility.failed':
				return {
					text: fill('{what} failed', { what: words(`${text('facility')} ${text('method')}`) }),
					detail: message || null
				};
			case 'agent.turn':
				return { text: t(a['stopped'] === 'question' ? 'Asked a question' : 'Answered') };
			case 'agent.failed':
				return { text: t('Could not answer'), detail: because };
			case 'infer.tool':
				return {
					text: fill('Looked up {what}', { what: words(text('tool')) }),
					detail: text('error') || null
				};
			case 'ingest.convert':
				return { text: t('Read a file') };
			case 'ingest.failed':
				return { text: t('Could not read a file'), detail: text('reason') || null };
			case 'envoy.unknown':
				return { text: t('A message arrived for an envoy that no longer exists') };
			case 'conversation.malformed':
				return { text: t('A message arrived that could not be read'), detail: message || null };
			default:
				return {
					text: words(row.event).replace(/^./, (c) => c.toUpperCase()),
					detail: message || null
				};
		}
	};
	const { text: what, detail = null, good } = event();
	return {
		who: maker(),
		icon: kind?.[1] ?? ICONS.workspace,
		text: what,
		detail,
		tone: row.level === 'info' ? (good ? 'good' : 'plain') : row.level,
		technical: TECHNICAL.has(row.event),
		record:
			text('record') === '' || text('model') === ''
				? null
				: { model: text('model'), id: text('record') }
	};
}
