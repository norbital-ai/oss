An automation runs under its declared `policies`. They must read every model it reads or links to, `sys_user` included:

```ts
// src/automation/+<name>.automation.ts
import { automation, new_id, type CreateInput, type UpdateInput } from '@norbital-ai/fuselage';

export default automation({
	description: '<what it does>', // a message key when the workspace has more than one language
	on: [{ cron: '0 2 * * *' }], // integrations own webhooks; row writes run their model's effect
	policies: ['<policy>'],
	run: function* (input, ctx) {
		const { rows } = yield* ctx.query.<model>({ name: 'default' }); // several at once: Effect.all({ … }, { concurrency: 'unbounded' })
		const id = new_id('<model>');
		const creates: CreateInput<'<model>'>[] = [{ <field>: <value> }];
		const updates: { target: (typeof rows)[number]; set: UpdateInput<'<model>'> }[] = rows.map((row) => ({
			target: row, // pass the read row directly (carries branded id + revision)
			set: { <field>: <value> }
		}));
		// one write alone: yield* ctx.update.<model>(updates)
		yield* ctx.transaction([
			ctx.create.<model>(creates.map((c, i) => (i === 0 ? { id, ...c } : c))),
			ctx.update.<model>(updates)
		]);
	}
});
```

The default mode is a durable job (`mode?: 'job'`). `mode: 'call'` is a synchronous page RPC returning its typed `output` in the request. The agent starts an automation only after the person confirms each start; `agent: 'never'` keeps it from the agent. Jobs alone accept `on`, `batch`, `retry`, and `concurrency`.

For data-derived deadlines (SLA breaches, overdue tasks, expiring documents, recurring anniversaries, stale heartbeats), never write a polling cron (`*/5 * * * *`). Declare time triggers directly in `on` (compiled to PostgreSQL triggers over `fus_timer` — zero DB wakes while idle, 1-second resolution unless `grain` is set):

```ts
export default automation({
	description: 'Watch open task deadlines and SLA breaches with zero polling.',
	on: [
		{
			model: 'tasks',
			at: 'due_on',
			offset: ['-1d', '0d', '3d'],
			time: '09:00',
			zone: 'owner.time_zone',
			where: { status: { eq: 'open' } }
		},
		{
			model: 'tickets',
			at: 'sla_due_at',
			where: { status: { eq: 'open' } }
		}
	],
	policies: ['ops'],
	run: function* (_, ctx) {
		if (ctx.trigger.kind !== 'system' || ctx.trigger.cause !== 'time') return;
		const { model, records, field, at, offset } = ctx.trigger;
		// ...act or notify on due rows...
	}
});
```

Write triggers in `on` (`{ model, verbs, changed?, where?, enters? }`) can pair with top-level `batch` (fixed tumbling window; `'0s'` for immediate queue deduplication). Dynamic look-ahead schedules that cannot be expressed from a stored row column use `yield* ctx.schedule(name, input, { at, key, conflict })` and `yield* ctx.unschedule(name, key)` (both staged on the run and committed atomically on settle). Crons accept `zone: '<IANA>' | { model, field }` (for per-entity time zones).

A model answers `yield* ctx.ai.sys_2.infer({ mode: 'single', system: '<role>', prompt: '<task>', output: { kind: 'object', fields: { <field>: { kind: 'text' } } } })` with the `output`'s value (text when absent); use `mode: 'multi'` for read-only `tools`, `initial` drafts, `steps`, or batched files.

Runtime accounts are durable `sys_integration` rows, created in Settings or through `sys_integration.create`; source declares no connection slots, though built-in workspace integrations require opt-in via `+workspace.ts` `connections` to appear in Settings → Connections → Channels (custom `src/integration/*` definitions appear automatically, under Integrations). `yield* ctx.notify({ title: '<title>', to: [{ policy: '<policy>' }], via: [account.id] })` reaches each recipient in the app and on the selected account; with more than one language, its `title` and `description` are message keys, or `msg('<key>', { … })` from `@norbital-ai/fuselage` when the text has values. Built-in definitions (conversation channels and MCP servers) need no duplicate source declaration. Inbound conversation helpers from `@norbital-ai/fuselage` (`parse_import_start`, `parse_classifier`, `handle_key`, `files_of`, `message_import_allows`, `message_import_where`) handle `sys_integration.import_start`, `classifier`, handles, and `sys_message.files`.

For a daily channel message, read the intended workspace account by its integration (`yield* ctx.query.sys_integration({ name: 'default', where: { integration: { eq: 'whatsapp' }, owner: { is_null: true } } })`; linked to envoys via `sys_envoy_channel`) and use `yield* ctx.send(account.id, { to: '<recipient handle or conversation id>', text: '<message>' })` in the cron body: the row knows its integration, so `send` and `request` take what that integration takes. A row's `state` is `connected`, `error`, `unpaired` or `paused`; `status` says why. Refuse when the account is missing or ambiguous; never silently choose another account. Sends are durably queued, and the provider's acknowledgement and retry outcome appear on the message. Retries of an automation may repeat committed sends: do not promise exactly-once delivery. The recipient's later replies route through the matching `sys_envoy_channel` binding on that account and the same conversation, with delivered messages in context.

Time is `ctx.today` (branded `PlainDate`), `ctx.now` (branded `Instant`), `ctx.tz` (`IanaZone`), and `ctx.today_in(zone)`. Construct or parse values with `PlainDate.make` / `PlainDate.parse` / `PlainDate.unsafe` and `Instant.make` / `Instant.parse` / `Instant.unsafe` / `Instant.fromEpochMillis`; do calendar-day math with `PlainDate.addDays(date, days)` / `PlainDate.diffDays(a, b)`, and other date/duration math with Effect's `DateTime` and `Duration` (`PlainDate.unsafe(DateTime.formatIsoDateUtc(DateTime.add(DateTime.makeUnsafe(ctx.today), { months: 1 })))`). Use `sha256_hex` from `@norbital-ai/fuselage` for synchronous SHA-256 digests of strings or byte buffers. A model's `effect` has the same clock properties.

Extract deterministic business rules, scheduling math, and state transitions into pure zero-runtime-dep modules under `src/service/<domain>/+service.ts` (passing `ctx.today` / `ctx.now` as explicit inputs) with colocated `+verify.tla.ts` specs verified via `fuselage verify`; keep the automation body a thin I/O shell over `ctx.query`, writes, and notifications.
