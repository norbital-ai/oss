// Type corpus for the runtime roles. Each `@ts-expect-error` line
// is a planted mistake; a clean tsc proves every valid line compiles and every mistake is refused at its literal.
import { app, automation, group, id_of, msg, secrets, sync, workspace } from '../../src/index.ts';
import type {
	Actor,
	CurrencyCode,
	FileRef,
	Id,
	InstanceId,
	Instant,
	Row
} from '../../src/index.ts';
import type { RunInput } from '../../src/decl/runtime/automation.ts';
import type { StartInput } from '../../src/decl/runtime/facilities.ts';
import type { MessageValues, PlainMessageKey } from '../../src/decl/ctx.ts';
import type { SyncCtx } from '../../src/decl/runtime/sync.ts';
import * as m from './fixture/models.ts';
import * as rt from './fixture/runtime.ts';
import './registry.ts';

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const is = <T extends true>(..._proof: T extends true ? [] : never): void => {};
// runtime instances: ctx.send and ctx.request take an instance id, never a definition name
declare const erp_account: InstanceId<'erp'>;
declare const whatsapp_account: InstanceId<'whatsapp'>;
declare const mail_account: InstanceId<'support_mail'>;
declare const either: InstanceId<'whatsapp'> | InstanceId<'support_mail'>;
declare const billing_account: InstanceId<'billing'>;

is<
	Eq<
		MessageValues<'errors.short'>,
		{
			readonly have: string | number;
			readonly need: string | number;
			readonly item: string | number;
		}
	>
>();
// a placeholder is `{name}` as the runtime fills it; any other braces are the text's own
is<Eq<MessageValues<'errors.shape'>, { readonly detail: string | number }>>();
msg('errors.shape', { detail: 'not a list' });
is<Eq<'errors.braces' extends PlainMessageKey ? 1 : 0, 1>>();
msg('errors.braces');
// @ts-expect-error braces that hold no name take no value
msg('errors.shape', { detail: 'not a list', ' name, value ': '' });
// ── run inputs, from the literal ──
is<Eq<RunInput<typeof rt.follow_up.spec>, { readonly ids: readonly Id<'orders'>[] }>>(); // declared input
is<Eq<RunInput<typeof rt.render.spec>, { readonly order: Id<'orders'> }>>(); // declared input
is<Eq<RunInput<typeof rt.nightly.spec>, {}>>(); // cron: nothing
is<Eq<StartInput<'products.sync.ledger'>, never>>(); // sync control is separate from automation starts
const mixed = automation({
	...rt.follow_up.spec,
	description: 'x',
	policies: ['worker'],
	on: [
		{ cron: '@daily' },
		// @ts-expect-error a row write runs its model's effect, never an automation trigger
		{ deleted: 'orders' }
	],
	run: function* ({ ids = [] }, ctx) {
		is<Eq<typeof ctx.actor.kind, 'system'>>();
		const orders = (yield* ctx.query.orders({ name: 'default', where: { id: { in: ids } } })).rows;
		yield* ctx.update.orders(orders.map((target) => ({ target, set: { note: 'swept' } })));
		const id = ids[0];
		if (id !== undefined) yield* ctx.schedule('render', { order: id });
		yield* ctx.schedule('nightly', {});
		yield* ctx.ai.sys_2.infer({ mode: 'multi', prompt: 'x', tools: ['browser'] });
		yield* ctx.ai.sys_2.infer({ mode: 'multi', prompt: 'x', tools: ['read', 'browser'] });
		const n: number = yield* ctx.ai.sys_2.infer({
			mode: 'single',
			prompt: 'count',
			model: 'fast',
			output: { kind: 'int' }
		});
		// ctx.ai.sys_1.decide: each answer typed from its question literal; the state is text only
		const { answers } = yield* ctx.ai.sys_1.decide({
			state: { subject: 'Invoice twice', photo: { name: ref0.name, mime: ref0.mime } },
			questions: {
				queue: {
					type: 'choice',
					instructions: 'Which queue?',
					criteria: { billing: 'money', technical: 'broken', accounts: 'login' }
				},
				blocked: {
					type: 'noul',
					instructions: 'Blocked?',
					criteria: { true: 'cannot work', false: 'can work' }
				},
				urgency: { type: 'score', instructions: 'How urgent?', criteria: ['low', 'medium', 'high'] }
			}
		});
		is<Eq<typeof answers.queue.choice, 'billing' | 'technical' | 'accounts'>>();
		is<Eq<keyof typeof answers.queue.probabilities, 'billing' | 'technical' | 'accounts'>>();
		is<Eq<typeof answers.urgency.level, 'low' | 'medium' | 'high'>>();
		void (answers.blocked.noul satisfies number);
		// @ts-expect-error — a choice answer compared with a key outside its criteria
		void (answers.queue.choice === 'sales');
		// @ts-expect-error — a noul carries no confidence
		void answers.blocked.confidence;
		yield* ctx.ai.sys_1.decide({
			state: {},
			// @ts-expect-error — `yesno` is `noul`
			questions: { q: { type: 'yesno', instructions: 'x', criteria: { true: 'a', false: 'b' } } }
		});
		yield* ctx.ai.sys_1.decide({
			// @ts-expect-error — a sys_1 state is text only: no FileRef
			state: { photo: ref0 },
			questions: { q: { type: 'noul', instructions: 'x', criteria: { true: 'a', false: 'b' } } }
		});
		const structured = yield* ctx.ai.sys_1.decide({
			state: ['Refund the duplicate charge'],
			questions: {
				route: {
					type: 'choice',
					instructions: { question: 'Which queue?' },
					criteria: { billing: { reason: 'money', examples: ['duplicate charge'] }, other: null }
				},
				urgency: { type: 'score', criteria: [{ priority: 'low' }, { priority: 'high' }] },
				refund: { type: 'noul', instructions: ['Refund requested?'] }
			}
		});
		is<Eq<typeof structured.answers.route.choice, 'billing' | 'other'>>();
		is<
			Eq<
				typeof structured.answers.urgency.level,
				{ readonly priority: 'low' } | { readonly priority: 'high' }
			>
		>();
		is<
			Eq<(typeof structured.answers.urgency.legend)['0'], typeof structured.answers.urgency.level>
		>();
		yield* ctx.ai.sys_1.decide({
			state: 'text',
			// @ts-expect-error — structured question entries cannot contain stored FileRefs either
			questions: { q: { type: 'noul', instructions: { photo: ref0 } } }
		});
		// ctx.ai.embed takes text and files
		void ((yield* ctx.ai.embed(['a caption', ref0])) satisfies readonly (readonly number[])[]);
		const hits = yield* ctx.geo.search('Bismis');
		if (!('kind' in hits)) void hits.map((h) => h.point.lat);
		const ref: FileRef = yield* ctx.files.put(new Uint8Array(), {
			name: 'a.txt',
			mime: 'text/plain',
			for: 'sites.photos'
		});
		yield* ctx.files.image(ref, { jpeg: { max_edge: 1024 } });
		yield* ctx.send(mail_account, { to: ['a@b.co'], subject: 'x', text: String(n) });
		void (ctx.now satisfies Instant);
	}
});
declare const ref0: FileRef;

rt.render.body; // inline in the fixture

// ── automation({ ...rt.nightly.spec, ) ──
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A1 a cron with six fields
	on: [{ cron: '0 0 2 * * *' }]
});
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A2 a cron with four fields
	on: [{ cron: '0 2 * *' }]
});
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A3 a trigger on an unknown model
	on: [{ created: 'ordres' }]
});
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A4 `fields` only on `updated`
	on: [{ created: 'orders', fields: ['status'] }]
});
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A5 a delay that is not a Duration
	on: [{ created: 'orders', delay: '3 days' }]
});
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A6 a trigger where on a field orders lacks
	on: [{ updated: 'orders', where: { stauts: { eq: 'draft' } } }]
});
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A7 `fields` names an unknown field
	on: [{ updated: 'orders', fields: ['stauts'] }]
});
// @ts-expect-error A8b policies are required
automation({
	description: 'x',
	on: [{ cron: '@daily' }],
	run: function* () {
		return;
	}
});
automation({
	...rt.nightly.spec,
	description: 'x',
	// @ts-expect-error A8c policies are non-empty
	policies: [],
	on: [{ cron: '@daily' }]
});
automation({
	...rt.nightly.spec,
	description: 'x',
	// @ts-expect-error A9 an unknown policy
	policies: ['sales_rap'],
	on: [{ cron: '@daily' }]
});
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A10 retry attempts outside 2–8
	retry: { attempts: 9 }
});
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A11 concurrency above 64
	concurrency: { max: 65 }
});
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A14 a ledger is never a trigger target
	on: [{ created: 'sys_run' }]
});
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A15 a misspelt trigger arm
	on: [{ create: 'orders' }]
});
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A16 an operator the field's kind lacks, in the second trigger of an array
	on: [{ cron: '@daily' }, { updated: 'orders', where: { due: { like: '2026%' } } }]
});
automation({
	...rt.nightly.spec,
	description: 'x',
	policies: ['worker'],
	// @ts-expect-error A18 an unknown input kind
	input: { n: { kind: 'integer' } }
});

automation({
	description: 'x',
	policies: ['worker'],
	input: { n: { kind: 'int' } },
	output: { kind: 'text' },
	// @ts-expect-error B1 the body returns what `output` does not declare
	run: function* ({ n }) {
		return n;
	}
});

automation({
	description: 'x',
	policies: ['worker'],
	run: function* (_, ctx) {
		// B2 a run holds its policies: host tools and record reads are its own
		yield* ctx.ai.sys_2.infer({ mode: 'multi', prompt: 'x', tools: ['browser', 'read'] });
		is<Eq<typeof ctx.actor.kind, 'system'>>();
		// B2a who started it is the run's trigger, a person or the system
		const trigger = ctx.trigger;
		if (trigger.kind === 'person')
			void (trigger.actor satisfies Exclude<Actor, { kind: 'system' }>);
		else
			void (trigger.cause satisfies 'cron' | 'webhook' | 'effect' | 'write' | 'time' | 'schedule');
		void (ctx.trigger.id satisfies Id<'sys_run'>);
		// B2b the member who asked, with the policies they hold; null when no member did
		if (ctx.starter !== null) {
			is<Eq<typeof ctx.starter.id, Id<'sys_user'>>>();
			void ctx.starter.policies.includes('sales_rep');
			// @ts-expect-error B2b a policy the workspace does not declare
			void ctx.starter.policies.includes('sales_rap');
		}
		// B2d reactive schedules: ctx.schedule (Instant | LocalTime, conflict, grain) & ctx.unschedule
		yield* ctx.unschedule('nightly', 'horizon');
		// @ts-expect-error B2f unschedule rejects unknown automation
		yield* ctx.unschedule('nigthly', 'horizon');
		yield* ctx.schedule(
			'nightly',
			{},
			{
				at: { day: ctx.today, time: '09:00', zone: 'Asia/Singapore' },
				key: 'k',
				conflict: 'earliest',
				grain: '5min'
			}
		);
		// @ts-expect-error B2c server code starts runs only with schedule
		void ctx.run;
		// @ts-expect-error B3 scheduling an unknown automation
		yield* ctx.schedule('nigthly', {});
		// @ts-expect-error B4 the scheduled input does not match the automation's
		yield* ctx.schedule('render', { order: 1 });
		// @ts-expect-error B5 an input for an automation that declares none
		yield* ctx.schedule('nightly', { force: true });
		// @ts-expect-error B6 an email message through a chat connection
		yield* ctx.send(whatsapp_account, { to: ['a@b.co'], subject: 'x' });
		// @ts-expect-error B7 a connection that is a chat or a mailbox
		yield* ctx.send(either, { to: '+65', text: 'x' });
		// @ts-expect-error B8 an unknown connection
		yield* ctx.request(billing_account, { method: 'GET', path: 'x', output: { kind: 'text' } });
		// @ts-expect-error B9 a file owner that is not a file field
		yield* ctx.convert.document({ markdown: '' }, { to: 'pdf', name: 'x.pdf', for: 'orders.note' });
		// a declared target with its own options: a docx takes a styling reference, a pdf its paper
		yield* ctx.convert.document(
			{ html: '<p>x</p>' },
			{ to: 'docx', reference: ref0, name: 'x.docx', for: 'render' }
		);
		// @ts-expect-error B9a a target the workspace does not declare under convert.to
		yield* ctx.convert.document({ markdown: '' }, { to: 'pptx', name: 'x.pptx', for: 'render' });
		yield* ctx.convert.document(
			{ markdown: '' },
			// @ts-expect-error B9b a pdf takes no reference document
			{ to: 'pdf', reference: ref0, name: 'x.pdf', for: 'render' }
		);
		yield* ctx.convert.document(
			{ markdown: '' },
			// @ts-expect-error B9c a docx has no paper size
			{ to: 'docx', page: 'A4', name: 'x.docx', for: 'render' }
		);
		// @ts-expect-error B9d the source is Markdown or HTML, nothing else
		yield* ctx.convert.document({ text: '' }, { to: 'pdf', name: 'x.pdf', for: 'render' });
		// @ts-expect-error B10 refusal row indices are numeric
		ctx.refuse('no', { row: 'first' });
		// a message's placeholders are its refusal's values, exactly
		ctx.refuse('errors.short', { row: 0, values: { have: 1, need: 2, item: 'bolts' } });
		// @ts-expect-error B10a a placeholder without its value
		ctx.refuse('errors.short', { values: { have: 1, need: 2 } });
		// @ts-expect-error B10b a value the message does not name
		ctx.refuse('errors.short', { values: { have: 1, need: 2, item: 'bolts', site: 'x' } });
		// @ts-expect-error B10c a message with placeholders needs its values
		ctx.refuse('errors.short');
		// @ts-expect-error B10d a message without placeholders takes no values
		ctx.refuse('errors.refused', { values: { item: 'bolts' } });
		// @ts-expect-error B11 an http output of an unknown kind
		yield* ctx.request(erp_account, { method: 'POST', path: 'x', output: { kind: 'txt' } });
		// @ts-expect-error B12 a notice with a non-string team ID
		yield* ctx.notify({ to: [{ team: 42 }], title: 'x' });
		// @ts-expect-error B13 an AI model class that does not exist
		yield* ctx.ai.sys_2.infer({ mode: 'single', prompt: 'x', model: 'gpt-5' });
		// @ts-expect-error B14 mode is explicit (no implicit single vs multi)
		yield* ctx.ai.sys_2.infer({ prompt: 'x' });
		// @ts-expect-error B15 single mode forbids tools
		yield* ctx.ai.sys_2.infer({ mode: 'single', prompt: 'x', tools: ['read'] });
		// @ts-expect-error B16 single mode forbids steps
		yield* ctx.ai.sys_2.infer({ mode: 'single', prompt: 'x', steps: 2 });
		// @ts-expect-error B17 single mode forbids initial draft
		yield* ctx.ai.sys_2.infer({ mode: 'single', prompt: 'x', initial: {} });
	}
});

// ── file syncs: parsed records, context, findings, related rows and document exports ──
sync('notice_notes', 'sheet', {
	with: 'file',
	parser: ['csv'],
	schema: { code: { kind: 'text' }, note: { kind: 'text' } },
	context: { notice: { kind: 'ref', to: 'notices' } },
	read: function* ({ records, context }, ctx) {
		is<Eq<typeof context.notice, Id<'notices'>>>();
		const notices = yield* ctx.query.notices({
			name: 'default',
			where: { id: { eq: context.notice } },
			limit: 1
		});
		return {
			rows:
				notices.rows.length === 0
					? []
					: records.map((r) => ({ notice: context.notice, note: r.note })),
			scope: { by: ['notice'] },
			// a finding's message is a notice's title: text in a one-language workspace, a key's `msg` in any
			findings: [
				...records.map((r) => ({
					at: r.$at,
					field: 'note',
					message: r.code,
					severity: 'warn' as const
				})),
				{
					at: 0,
					message: msg('errors.short', { have: 1, need: 2, item: 'note' }),
					severity: 'refuse' as const
				}
			],
			related: { notice_notes: records.map((r) => ({ notice: context.notice, note: r.code })) }
		};
	},
	write: function* ({ context }, ctx) {
		const bytes = yield* ctx.files.get(ref0);
		is<Eq<typeof bytes, Uint8Array>>();
		const image = yield* ctx.files.image(ref0, { jpeg: { max_edge: 512 } });
		is<Eq<typeof image, FileRef>>();
		void ctx.files.image(ref0);
		// @ts-expect-error file exports cannot store arbitrary files
		void ctx.files.put;
		// @ts-expect-error file exports expose bytes and images only
		void ctx.files.text;
		// @ts-expect-error file exports have no AI facility
		void ctx.ai;
		return [{ code: String(context.notice), note: 'x' }];
	}
});
declare const remoteSync: SyncCtx<'kingdee'>;
// @ts-expect-error a remote sync writer has no file facilities
void remoteSync.files;
sync('notice_notes', 'sheet', {
	with: 'file',
	parser: [
		{
			type: 'text/plain',
			extensions: ['.note'],
			parse: function* (file, ctx) {
				return [
					{
						$at: 1,
						code: file.name,
						note: new TextDecoder('utf-8', { fatal: true }).decode(yield* ctx.files.get(file))
					}
				];
			}
		}
	],
	schema: { code: { kind: 'text' }, note: { kind: 'text' } },
	context: { notice: { kind: 'ref', to: 'notices' } },
	write: function* () {
		return { document: { markdown: '# Notes' }, name: 'notes' };
	}
});
sync('notice_notes', 'sheet', {
	with: 'file',
	// @ts-expect-error P1 unknown built-in parser
	parser: ['csvv']
});
sync('notice_notes', 'sheet', {
	with: 'file',
	// @ts-expect-error P2 unknown schema kind
	schema: { note: { kind: 'blob' } }
});
sync('notice_notes', 'sheet', {
	with: 'file',
	// @ts-expect-error P3 a read returns the model's field types
	read: function* () {
		return { rows: [{ note: 5 }] };
	}
});
sync('notice_notes', 'sheet', {
	with: 'file',
	// @ts-expect-error P4 an exported record follows the declared schema
	write: function* () {
		return [{ code: 5, note: 'x' }];
	}
});
sync('notice_notes', 'sheet', {
	with: 'file',
	// @ts-expect-error P5 scope names writable model fields
	read: function* () {
		return {
			rows: [],
			scope: { by: ['nope'] }
		};
	}
});

// ── workspace(), app(), group() ──
// @ts-expect-error Themes are runtime settings (Organization → Appearance / ctx.settings.set_theme), not source declarations.
workspace({ tz: 'UTC', locale: 'en', theme: { light: { primary: '#124c8c' } } });
// @ts-expect-error WS1 secret names are UPPER_SNAKE
secrets({ erpUrl: { label: 'x' } });
// @ts-expect-error WS2 a secret takes no default
secrets({ ERP_URL: { label: 'x', default: 'https://x' } });
// @ts-expect-error WS3 workspace AI model classes and defaults are host configuration
workspace({ tz: 'UTC', locale: 'en', ai: { models: ['fast'], default: 'strong' } });
// a renamed zone is declared by either name, and no zone by an offset
workspace({ tz: 'Asia/Kolkata', locale: 'en' });
workspace({ tz: 'Asia/Calcutta', locale: 'en' });
// @ts-expect-error WS3b
workspace({ tz: '+08:00', locale: 'en' });
// @ts-expect-error WS4 an unknown app in the launcher order
workspace({ tz: 'UTC', locale: 'en', apps: ['crm'] });
// @ts-expect-error WS5 an unknown key
workspace({ tz: 'UTC', locale: 'en', currency: 'SGD', seats: 5 });
const fromLiteral: CurrencyCode = 'SGD';
void fromLiteral;
// @ts-expect-error WS6 currency codes are upper case
workspace({ tz: 'UTC', locale: 'en', currency: 'sgd' });
app({
	title: 'Sales',
	description: 'Orders',
	icon: 'lucide:store',
	banner: 'assets/sales.png',
	policies: ['sales_rep', 'auditor'],
	pages: { overview: { title: 'Overview' }, orders: { title: 'Orders', section: 'Work' } }
});
app({
	title: 'Portal',
	description: 'x',
	icon: 'lucide:life-buoy',
	audience: { public: ['portal_visitor'], challenge: true },
	pages: { tickets: { title: 'Tickets', portal: true } }
});
app({
	title: 'x',
	description: 'x',
	icon: 'x',
	policies: ['worker'],
	// @ts-expect-error AP1 a page with no page file in the app's folder
	pages: { dashboard: { title: 'x' } }
});
app({
	title: 'x',
	description: 'x',
	icon: 'x',
	// @ts-expect-error AP2 an unknown public policy
	audience: { public: ['applicant'] },
	pages: {}
});
const tablet = { title: 'x', description: 'x', icon: 'x', shell: 'kiosk' } as const;
app({ ...tablet, policies: ['auditor'], pages: { overview: { title: 'x', icon: 'x' } } });
app({ ...tablet, audience: { public: ['portal_visitor'] }, pages: { tickets: { title: 'x' } } });
// @ts-expect-error AP4 a kiosk's page opens to the kiosk's own policies, so it declares none
app({ ...tablet, policies: ['auditor'], pages: { overview: { title: 'x', policies: 'admin' } } });
app({
	...tablet,
	policies: ['auditor'],
	// @ts-expect-error AP5 nor a list of them
	pages: { overview: { title: 'x', policies: ['auditor'] } }
});
app({
	...tablet,
	audience: { public: ['portal_visitor'] },
	// @ts-expect-error AP6 nor on a kiosk anyone may open
	pages: { tickets: { title: 'x', policies: ['portal_visitor'] } }
});
// @ts-expect-error AP3 the path names the app
app('crm', { title: 'x', description: 'x', icon: 'x', policies: ['worker'], pages: {} });
group({ title: 'Operations', icon: 'lucide:folder', default_child: 'sales' });
// @ts-expect-error GR1 default_child must be a child folder
group({ title: 'x', icon: 'x', default_child: 'finance' });

// ── automation bodies can schedule, notify and request; write callbacks and policy checks stay without I/O (g1) ──

automation({
	...rt.order_lines_chase.spec,
	run: function* (_, ctx) {
		yield* ctx.schedule('nightly', {});
		yield* ctx.notify({ to: [{ policy: 'sales_rep' }], title: 'x' });
		yield* ctx.request(erp_account, { method: 'GET', path: 'x', output: { kind: 'json' } });
	}
});

// ── record ids: `id_of` decodes into one model's branded id ──
is<Eq<ReturnType<typeof id_of<'orders'>>['Type'], Id<'orders'>>>();
// @ts-expect-error a model the workspace does not declare
id_of('no_such_model');

// Selection inputs cross as ids and load complete admitted rows before a call body runs.
const selected_call = automation({
	description: 'Count selected orders',
	mode: 'call',
	policies: ['worker'],
	input: { orders: { kind: 'rows', of: 'orders' } },
	output: { kind: 'int' },
	run: function* ({ orders }) {
		is<Eq<typeof orders, readonly Row<'orders'>[]>>();
		return orders.length;
	}
});
is<Eq<RunInput<typeof selected_call.spec>, { readonly orders: readonly Row<'orders'>[] }>>();
// A loaded row is the write target as it is: it carries the revision the engine checks.
automation({
	description: 'Note selected orders',
	policies: ['worker'],
	input: { orders: { kind: 'rows', of: 'orders' } },
	run: function* ({ orders }, ctx) {
		yield* ctx.update.orders(orders.map((order) => ({ target: order, set: { note: 'checked' } })));
	}
});
// @ts-expect-error rows inputs select readable models
// prettier-ignore
automation({ description: 'x', mode: 'call', policies: ['worker'], input: { rows: { kind: 'rows', of: 'missing_model' } }, run: function* () {} });

// ── reactive triggers: top-level `batch`, narrowed `ctx.trigger` (`write` / `schedule`) ──
automation({
	description: 'Watch orders with batch window and typed schedule',
	input: { order: { kind: 'ref', to: 'orders', optional: true } },
	on: [
		{ model: 'orders', verbs: ['create', 'update'] },
		{ model: 'customers', verbs: ['update'] }
	],
	batch: '2s',
	policies: ['worker'],
	run: function* (input, ctx) {
		if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'write') {
			is<Eq<(typeof ctx.trigger.changes)[number]['model'], 'orders' | 'customers'>>();
			const first = ctx.trigger.changes.find((change) => change.model === 'orders');
			if (first !== undefined) {
				is<Eq<typeof first.id, Id<'orders'>>>();
				is<Eq<typeof first.verb, 'create' | 'update'>>();
				yield* ctx.schedule(
					'render',
					{ order: first.id },
					{ key: `order:${first.id}`, at: ctx.now }
				);
				// @ts-expect-error schedule input field type must match declared input
				yield* ctx.schedule('render', { order: 123 }, { key: `order:${first.id}` });
			}
			void (ctx.trigger.overflow satisfies true | undefined);
		}
		if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'schedule') {
			is<Eq<typeof ctx.trigger.key, string | null>>();
			is<Eq<typeof ctx.trigger.at, Instant>>();
			void input.order;
		}
	}
});
automation({
	description: 'Bad model in on trigger',
	policies: ['worker'],
	on: [
		// @ts-expect-error unknown model in on trigger
		{ model: 'no_such_model', verbs: ['create'] }
	],
	run: function* () {}
});
automation({
	description: 'Bad batch duration',
	policies: ['worker'],
	on: [{ model: 'orders', verbs: ['create'] }],
	// @ts-expect-error invalid batch duration
	batch: '5x',
	run: function* () {}
});
automation({
	description: 'Call automation has no ctx.wake',
	mode: 'call',
	policies: ['worker'],
	run: function* (_, ctx) {
		// @ts-expect-error ctx.wake is only available on job automations
		void ctx.wake;
	}
});
// @ts-expect-error batch is only available on job automations
// prettier-ignore
automation({ description: 'Call automation has no batch', mode: 'call', batch: '2s', policies: ['worker'], run: function* () {} });
