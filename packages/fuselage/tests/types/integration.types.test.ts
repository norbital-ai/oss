// Connections are integration declarations; model syncs own their adapters. Checked, never executed.
import { Effect } from 'effect';
import { expectTypeOf } from '@effect/vitest';
import { integration, model, policy, sync, workspace } from '../../src/index.ts';
import type {
	IntegrationName,
	PersonalIntegrationName,
	WorkspaceIntegrationName
} from '../../src/decl/names.ts';
import type {
	AutomationCtx,
	ConnectionState,
	ConnectionStatus,
	Id,
	InputOf,
	InstanceId,
	Row,
	StartInput,
	SyncRow,
	Where
} from '../../src/index.ts';
import type { Attachment, CalendarEvent } from '../../src/decl/runtime/integration.ts';
import type { SyncKey } from '../../src/decl/names.ts';
import type { IntegrationSpecOf, StoredRow } from '../../src/decl/names.ts';
import type { DatabaseResult } from '@norbital-ai/host-api';
import * as m from './fixture/models.ts';
import * as rt from './fixture/runtime.ts';
import './registry.ts';
import type {
	ConfigurationOf,
	ConversationOf,
	DriverOf,
	RequestOf,
	RequestResult,
	SendInput
} from '../../src/decl/runtime/integration.ts';
import type { IntegrationOf } from '../../src/decl/runtime/names.ts';

// Workspace file handles retain their model brand across the transport boundary.
expectTypeOf<Attachment['id']>().toEqualTypeOf<Id<'sys_file'> | undefined>();

expectTypeOf<IntegrationName>().toEqualTypeOf<
	| 'erp'
	| 'kingdee'
	| 'support_mail'
	| 'calendar'
	| 'chat'
	| 'whatsapp'
	| 'email'
	| 'telegram'
	| 'slack'
	| 'discord'
	| 'wechat'
	| 'mcp'
	| 'personal_email'
	| 'personal_mcp'
	| 'personal_whatsapp'
>();
// a definition name is no instance
expectTypeOf<IntegrationOf<'kingdee'>>().toBeNever();
expectTypeOf<IntegrationOf<InstanceId<'calendar'>>>().toEqualTypeOf<'calendar'>();
expectTypeOf<DriverOf<'kingdee'>>().toEqualTypeOf<'sqlserver'>();
expectTypeOf<ConversationOf<'support_mail'>>().toEqualTypeOf<'email'>();
expectTypeOf<ConversationOf<'erp'>>().toBeNever();
expectTypeOf<SendInput<'whatsapp'>['text']>().toEqualTypeOf<string>();
expectTypeOf<SendInput<'email'>['subject']>().toEqualTypeOf<string>();
expectTypeOf<RequestOf<'kingdee'>>().toHaveProperty('op');
expectTypeOf<RequestOf<'erp', { kind: 'int' }>>().toHaveProperty('method');
expectTypeOf<RequestResult<'kingdee'>>().toEqualTypeOf<DatabaseResult>();
expectTypeOf<RequestOf<'whatsapp'>>().toBeNever();
expectTypeOf<StoredRow<'customers'>['hotline']>().toEqualTypeOf<InstanceId<'whatsapp'> | null>();
expectTypeOf<StoredRow<'products'>['source']>().toEqualTypeOf<InstanceId<'kingdee'>>();
expectTypeOf<
	StoredRow<'notice_notes'>['integration']
>().toEqualTypeOf<Id<'sys_integration'> | null>();
expectTypeOf<InstanceId<'kingdee'>>().toExtend<Id<'sys_integration'>>();
expectTypeOf<SyncRow<'products'>['external_code']>().toEqualTypeOf<string | undefined>();
expectTypeOf<'products.ledger' | 'notices.mail' | 'entries.calendar'>().toExtend<SyncKey>();
expectTypeOf<StartInput<'products.sync.ledger'>>().toBeNever();
expectTypeOf<ConfigurationOf<'kingdee'>>().toEqualTypeOf<{
	readonly max_lag_minutes: number;
	readonly databases: readonly string[];
}>();
expectTypeOf<ConfigurationOf<'erp'>>().toEqualTypeOf<{
	readonly base_url: string;
	readonly room: string;
	readonly mute: boolean | null;
	readonly topic?: string | null;
}>();
expectTypeOf<InputOf<IntegrationSpecOf<'kingdee'>['configuration']>>().toEqualTypeOf<{
	readonly max_lag_minutes?: number;
	readonly databases?: readonly string[];
}>();
const onHotline: Where<'customers'> = { hotline: { eq: { var: 'actor.instance' } } };
const onAny: Where<'notice_notes'> = { integration: { eq: { var: 'actor.instance' } } };
void onHotline;
void onAny;

sync('products', 'ledger', {
	with: 'kingdee',
	policies: ['worker'],
	read: function* ({ cursor, instance }, ctx) {
		expectTypeOf(instance).toEqualTypeOf<InstanceId<'kingdee'>>();
		expectTypeOf(ctx.configuration.max_lag_minutes).toEqualTypeOf<number>();
		const { rows } = yield* ctx.request({ op: 'values', values: { n: 1 } });
		void rows;
		return {
			rows: [{ $id: 'P1', $deleted: true }],
			cursor,
			more: false,
			retained: false,
			snapshot: 'begin'
		};
	}
});
sync('entries', 'calendar', {
	with: 'calendar',
	policies: ['worker'],
	partitions: 'calendars',
	read: function* ({ items, partition }, ctx) {
		expectTypeOf(items).toEqualTypeOf<readonly CalendarEvent[]>();
		expectTypeOf(partition).toEqualTypeOf<string | null>();
		expectTypeOf(ctx.configuration.calendars).toEqualTypeOf<readonly string[]>();
		return { rows: [] };
	}
});
sync('orders', 'ledger', {
	with: 'kingdee',
	policies: ['worker'],
	batch: 50,
	write: function* (changes, ctx) {
		expectTypeOf(ctx.configuration.max_lag_minutes).toEqualTypeOf<number>();
		expectTypeOf(changes[0]?.$key).toEqualTypeOf<string | undefined>();
		expectTypeOf(changes[0]?.reconcile).toEqualTypeOf<true | undefined>();
		yield* ctx.request({ op: 'values', values: { n: changes.length } });
		return changes.map(({ row, $id, $version, instance }) => {
			expectTypeOf(instance).toEqualTypeOf<InstanceId<'kingdee'>>();
			return { id: row.id, $id: $id ?? row.number, ...($version === null ? {} : { $version }) };
		});
	}
});
integration('kingdee', {
	...rt.kingdee.spec,
	test: function* (ctx) {
		expectTypeOf(ctx.configuration.max_lag_minutes).toEqualTypeOf<number>();
	}
});

declare const ctx: AutomationCtx;
declare const whatsapp: InstanceId<'whatsapp'>;
declare const support_mail: InstanceId<'support_mail'>;
declare const erp: InstanceId<'erp'>;
declare const kingdee: InstanceId<'kingdee'>;
// a row read by its integration is that integration's: its id takes that integration's requests, its configuration is typed
Effect.gen(function* () {
	const { rows } = yield* ctx.query.sys_integration({
		name: 'default',
		where: { integration: { eq: 'kingdee' } }
	});
	const [ledger] = rows;
	if (ledger === undefined) return;
	expectTypeOf(ledger.id).toEqualTypeOf<InstanceId<'kingdee'>>();
	expectTypeOf(ledger.state).toEqualTypeOf<ConnectionState>();
	expectTypeOf(ledger.status).toEqualTypeOf<ConnectionStatus | null>();
	expectTypeOf<Extract<Row<'sys_integration'>, { integration: 'kingdee' }>['id']>().toEqualTypeOf<
		InstanceId<'kingdee'>
	>();
	// a joined connection is of the integration its link is held to
	const {
		rows: [product]
	} = yield* ctx.query.products({ name: 'sourced' });
	expectTypeOf(product?.source).toEqualTypeOf<
		| {
				readonly id: InstanceId<'kingdee'>;
				readonly revision: number;
				readonly name: string;
				readonly state: ConnectionState;
				readonly status: ConnectionStatus | null;
		  }
		| null
		| undefined
	>();
	const channels = yield* ctx.query.sys_integration({
		name: 'default',
		where: { integration: { in: ['whatsapp', 'support_mail'] } }
	});
	const [channel] = channels.rows;
	if (channel?.integration === 'whatsapp')
		yield* ctx.send(channel.id, { to: '+6590000000', text: 'x' });
	// chats take one message, whichever of them it is
	const chats = yield* ctx.query.sys_integration({
		name: 'default',
		where: { integration: { in: ['whatsapp', 'telegram'] } }
	});
	yield* Effect.forEach(chats.rows, (chat) => ctx.send(chat.id, { to: '+6590000000', text: 'x' }));
	const mixed = yield* ctx.query.sys_integration({
		name: 'default',
		where: { integration: { in: ['whatsapp', 'erp'] } }
	});
	// @ts-expect-error -- one of them carries no conversation
	yield* Effect.forEach(mixed.rows, (one) => ctx.send(one.id, { to: '+6590000000', text: 'x' }));
	// @ts-expect-error -- no integration of that name
	yield* ctx.query.sys_integration({ name: 'default', where: { integration: { eq: 'kingde' } } });
	// @ts-expect-error -- a connection is never found by a state it cannot have
	yield* ctx.query.sys_integration({ name: 'default', where: { state: { eq: 'reconnecting' } } });
	expectTypeOf(yield* ctx.logs.list({ connection: ledger.id, level: 'error' })).toHaveProperty(
		'rows'
	);
	// @ts-expect-error -- a run reads one connection's log, never the whole
	yield* ctx.logs.list({ level: 'error' });
});
Effect.gen(function* () {
	expectTypeOf(yield* ctx.send(whatsapp, { to: '+6590000000', text: 'x' })).toEqualTypeOf<
		Id<'sys_message'>
	>();
	yield* ctx.send(support_mail, { to: ['a@b.co'], subject: 'x', text: 'y' });
	expectTypeOf(
		yield* ctx.request(erp, { method: 'GET', path: 'n', output: { kind: 'int' } })
	).toEqualTypeOf<number>();
	expectTypeOf(
		yield* ctx.request(kingdee, { op: 'values', values: { n: 1 } })
	).toEqualTypeOf<DatabaseResult>();
	// @ts-expect-error email payloads require subject and recipient lists
	yield* ctx.send(support_mail, { to: '+6590000000', text: 'x' });
	// @ts-expect-error an ERP connection carries no conversation
	yield* ctx.send(erp, { to: '+6590000000', text: 'x' });
	// @ts-expect-error database requests do not accept HTTP operations
	yield* ctx.request(kingdee, { method: 'GET', path: 'x', output: { kind: 'json' } });
	// @ts-expect-error a conversation driver has no HTTP requester
	yield* ctx.request(whatsapp, { method: 'GET', path: 'x', output: { kind: 'json' } });
});

// @ts-expect-error connections is an explicit array of { type, title, description }
workspace({ tz: 'UTC', locale: 'en', connections: { mail: { integration: 'emial' } } });
// @ts-expect-error bare string connection entries are rejected; title and description are required
workspace({ tz: 'UTC', locale: 'en', connections: ['email'] });
// @ts-expect-error title and description are required on each connection
workspace({ tz: 'UTC', locale: 'en', connections: [{ type: 'email' }] });
workspace({
	tz: 'UTC',
	locale: 'en',
	connections: [{ type: 'email', title: 'Support inbox', description: 'Receives support emails.' }]
});
integration('support_mail', {
	description: 'x',
	driver: 'email',
	// @ts-expect-error conversation credentials belong to the provider
	credential: { password: { kind: 'text' } }
});
// @ts-expect-error an HTTP base URL is https or a text configuration field
integration('erp', { description: 'x', driver: 'http', http: { base_url: 'ftp://erp' } });
integration('erp', {
	description: 'x',
	driver: 'http',
	credential: { token: { kind: 'text' } },
	// @ts-expect-error bearer auth names a credential field
	http: { base_url: 'https://erp', auth: { bearer: 'tokn' } }
});
// @ts-expect-error drivers are enumerated
integration('erp', { description: 'x', driver: 'ftp' });
// @ts-expect-error the declaration name must be known
integration('erpp', { description: 'x', driver: 'http' });
integration('erp', {
	description: 'x',
	driver: 'http',
	http: { base_url: 'https://erp', idempotent_writes: true },
	oauth: {
		client: 'CALENDAR_CLIENT',
		secret: 'CALENDAR_SECRET',
		authorize: 'https://idp/authorize',
		token: 'https://idp/token'
	}
});
integration('kingdee', {
	description: 'x',
	driver: 'sqlserver',
	// @ts-expect-error a database driver offers no OAuth grant
	oauth: { client: 'CALENDAR_CLIENT', secret: 'CALENDAR_SECRET' }
});
integration('erp', {
	description: 'x',
	driver: 'http',
	http: { base_url: 'https://erp' },
	// @ts-expect-error an HTTP OAuth grant needs its endpoints
	oauth: { client: 'CALENDAR_CLIENT', secret: 'CALENDAR_SECRET' }
});
integration('calendar', {
	description: 'x',
	driver: 'calendar',
	// @ts-expect-error OAuth credentials name secrets
	oauth: { client: 'calendar-client', secret: 'CALENDAR_SECRET' }
});
model('orders', {
	...m.orders.spec,
	fields: {
		...m.orders.spec.fields,
		audit: {
			kind: 'ref',
			to: 'sys_integration',
			optional: true,
			// @ts-expect-error an instance reference names a definition
			where: { integration: { eq: 'kingde' } }
		}
	}
});
// @ts-expect-error instance operands require an integration reference
const onText: Where<'orders'> = { note: { eq: { var: 'actor.instance' } } };
void onText;
policy({
	audience: 'member',
	description: 'x',
	grants: {
		// @ts-expect-error a customer reference is not an integration reference
		orders: { queries: { default: { where: { customer: { eq: { var: 'actor.instance' } } } } } }
	}
});
policy({
	audience: 'member',
	description: 'x',
	grants: {},
	// @ts-expect-error policy.capabilities has been removed; sync starters live on the sync declaration
	capabilities: { syncs: ['products.stock'] }
});

// integration.scope and workspace.personal_connections: a definition is the workspace's or each member's, never both
expectTypeOf<PersonalIntegrationName>().toEqualTypeOf<
	'calendar' | 'personal_whatsapp' | 'personal_email' | 'personal_mcp'
>();
expectTypeOf<WorkspaceIntegrationName>().toEqualTypeOf<
	| 'erp'
	| 'kingdee'
	| 'support_mail'
	| 'chat'
	| 'whatsapp'
	| 'email'
	| 'telegram'
	| 'slack'
	| 'discord'
	| 'wechat'
	| 'mcp'
>();
integration('calendar', {
	description: 'x',
	driver: 'calendar',
	scope: 'personal',
	policies: ['sales_rep']
});
// @ts-expect-error there is no 'both': a shared mailbox and members' own are two definitions
integration('support_mail', { description: 'x', driver: 'email', scope: 'both' });
// @ts-expect-error HTTP driver does not support personal accounts
integration('erp', { description: 'x', driver: 'http', scope: 'personal' });
// @ts-expect-error database driver does not support personal accounts
integration('kingdee', { description: 'x', driver: 'sqlserver', scope: 'personal' });
workspace({
	tz: 'UTC',
	locale: 'en',
	personal_connections: [
		{ type: 'personal_whatsapp', policies: ['sales_rep'] },
		{ type: 'personal_email', policies: ['sales_rep'] }
	]
});
workspace({
	tz: 'UTC',
	locale: 'en',
	// @ts-expect-error the built-in whatsapp is the workspace's number; a member's own is personal_whatsapp
	personal_connections: [{ type: 'whatsapp', policies: ['sales_rep'] }]
});
workspace({
	tz: 'UTC',
	locale: 'en',
	connections: [
		// @ts-expect-error a personal integration is never a workspace connection
		{ type: 'personal_email', title: 'My mail', description: 'A member’s own mailbox.' }
	]
});
workspace({
	tz: 'UTC',
	locale: 'en',
	// @ts-expect-error workspace-only integrations cannot be granted as personal connections
	personal_connections: [{ type: 'kingdee', policies: ['sales_rep'] }]
});
workspace({
	tz: 'UTC',
	locale: 'en',
	// @ts-expect-error telegram is workspace-only
	personal_connections: [{ type: 'telegram', policies: ['sales_rep'] }]
});
