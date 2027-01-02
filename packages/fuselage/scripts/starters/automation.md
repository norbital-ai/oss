An automation runs under its declared `policies`. They must read every model it reads or links to, `sys_user` included:

```ts
// src/automation/+<automation>.automation.ts
import { automation, new_id } from '@norbital-ai/fuselage';

export default automation({
	description: 'automations.<automation>.description', // a key of src/i18n/+messages.ts
	on: [{ cron: '0 2 * * *', rest: '24h' }], // `rest` on a sweep of the workspace's own rows lets an idle workspace sleep
	policies: ['<system_policy>'], // policies of `audience: 'system'` only
	run: function* (_, ctx) {
		const { rows } = yield* ctx.query.<model>({ name: 'default' }); // several at once: Effect.all({ … }, { concurrency: 'unbounded' })
		const id = new_id('<model>'); // a later write of the transaction may name the new row by it
		// one write alone needs no transaction: yield* ctx.update.<model>([…])
		yield* ctx.transaction([
			ctx.create.<model>([{ id, <field>: <value> }]),
			// `target` is the row as read: its id and revision
			ctx.update.<model>(rows.map((row) => ({ target: row, set: { <field>: <value> } })))
		]);
	}
});
```

The default mode is a durable job (`mode?: 'job'`). `mode: 'call'` is a synchronous page RPC returning its typed `output` in the request. The agent starts an automation only after the person confirms each start; `agent: 'never'` keeps it from the agent. Jobs alone accept `on`, `batch`, `retry`, and `concurrency`.

For data-derived deadlines (SLA breaches, overdue tasks, expiring documents, recurring anniversaries, stale heartbeats), never write a polling cron (`*/5 * * * *`). Declare time triggers directly in `on` (compiled to PostgreSQL triggers over `fus_timer` — zero DB wakes while idle, 1-second resolution unless `grain` is set):

```ts
// src/automation/+<reminder>.automation.ts
import { automation, msg } from '@norbital-ai/fuselage';

export default automation({
	description: 'automations.<reminder>.description',
	on: [
		// a date: offsets in days or longer, at a local time in a zone
		{
			model: '<model>',
			at: '<date_field>',
			offset: ['-1d', '0d', '3d'],
			time: '09:00',
			zone: '<owner>.time_zone',
			where: { <state>: { eq: '<from>' } }
		},
		// an instant: at that moment
		{ model: '<model>', at: '<instant_field>', where: { <state>: { eq: '<from>' } } }
	],
	policies: ['<system_policy>'],
	run: function* (_, ctx) {
		if (ctx.trigger.kind !== 'system' || ctx.trigger.cause !== 'time') return; // a person may start it too
		const { records } = ctx.trigger; // beside `model`, `field`, `at` and `offset`
		yield* ctx.notify({
			title: msg('notifications.<reminder>.title', { count: records.length }),
			to: [{ policy: '<policy>' }]
		});
	}
});
```

Write triggers in `on` (`{ model, verbs, changed?, where?, enters? }`) can pair with top-level `batch` (fixed tumbling window; `'0s'` for immediate queue deduplication). Dynamic look-ahead schedules that cannot be expressed from a stored row column use `yield* ctx.schedule(name, input, { at, key, conflict })` and `yield* ctx.unschedule(name, key)` (both staged on the run and committed atomically on settle). Crons accept `zone: '<IANA>' | { model, field }` (for per-entity time zones).

A daily channel message reads the intended workspace account by its integration, has a model write the text, and sends:

```ts
// src/automation/+<digest>.automation.ts
import { automation } from '@norbital-ai/fuselage';

export default automation({
	description: 'automations.<digest>.description',
	on: [{ cron: '0 8 * * *' }],
	concurrency: { max: 1 }, // an automation that calls a model says how many of its runs may go at once
	policies: ['<system_policy>'],
	run: function* (_, ctx) {
		const { rows } = yield* ctx.query.sys_integration({
			name: 'default',
			where: { integration: { eq: 'whatsapp' }, owner: { is_null: true } }
		});
		const [account, another] = rows;
		if (account === undefined || another !== undefined)
			return yield* ctx.refuse('errors.<digest>_account');
		const draft = yield* ctx.ai.sys_2.infer({
			mode: 'single',
			system: '<role>',
			prompt: '<task>',
			output: { kind: 'object', fields: { text: { kind: 'text' } } } // absent, the answer is text
		});
		yield* ctx.send(account.id, { to: '<recipient handle or conversation id>', text: draft.text });
	}
});
```

- `infer` with `mode: 'multi'` adds read-only `tools`, an `initial` draft, `steps` and batched files.
- Refuse when the account is missing or ambiguous; never silently choose another. A row's `state` is `connected`, `error`, `unpaired` or `paused`; `status` says why. The row knows its integration, so `send` and `request` take what that integration takes.
- Sends are durably queued, and the provider's acknowledgement and retry outcome appear on the message. Retries of an automation may repeat committed sends: do not promise exactly-once delivery. The recipient's later replies route through the matching `sys_envoy_channel` binding on that account and the same conversation, with delivered messages in context.
- Accounts are durable `sys_integration` rows, created in Settings or with `ctx.create.sys_integration([…])`; source declares no connection slots and no copy of a built-in definition (conversation channels and MCP servers). A built-in workspace integration is offered in Settings → Connections → Channels once `+workspace.ts` `connections` lists it; `src/integration/*` definitions appear under Integrations by themselves.
- `ctx.notify` is for staff: it reaches each recipient in the app, and on each channel they or an administrator switched on for them. A notice names no channel. Its `title` and `description` are message keys, or `msg('<key>', { … })` when the text has values.
- Inbound conversation helpers from `@norbital-ai/fuselage` (`parse_import_start`, `classifier_of`, `handle_key`, `files_of`, `message_import_allows`, `message_import_where`) handle `sys_integration.import_start`, `classifier`, handles, and `sys_message.files`.

Time is `ctx.today` (branded `PlainDate`), `ctx.now` (branded `Instant`), `ctx.tz` (`IanaZone`), and `ctx.today_in(zone)`. Construct or parse values with `PlainDate.make` / `PlainDate.parse` / `PlainDate.unsafe` and `Instant.make` / `Instant.parse` / `Instant.unsafe` / `Instant.fromEpochMillis`; do calendar-day math with `PlainDate.addDays(date, days)` / `PlainDate.diffDays(a, b)`, and other date/duration math with Effect's `DateTime` and `Duration` (`PlainDate.unsafe(DateTime.formatIsoDateUtc(DateTime.add(DateTime.makeUnsafe(ctx.today), { months: 1 })))`). Use `sha256_hex` from `@norbital-ai/fuselage` for synchronous SHA-256 digests of strings or byte buffers. A model's `effect` has the same clock properties.

Extract deterministic business rules, scheduling math, and state transitions into pure zero-runtime-dep modules under `src/service/<domain>/+service.ts` (passing `ctx.today` / `ctx.now` as explicit inputs) with colocated `+verify.tla.ts` specs verified via `fuselage verify`; keep the automation body a thin I/O shell over `ctx.query`, writes, and notifications.
