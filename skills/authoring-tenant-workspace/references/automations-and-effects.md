# Automations and effects

Exact shapes: `Parameters<typeof import('@norbital-ai/fuselage').automation>[0]`, `AutomationCtx`, `EffectCtx`, and for a send or a request through an integration `SendInput<'<integration>'>` and `RequestOf<'<integration>'>`.

## Effects

- A model's `effect(changes, ctx)` runs after the commit, as the writer, with what every policy that grants that write holds in common. For more authority, schedule an automation. Rows carried by `with` or `on_approved` run no effect and no write trigger.
- A failed effect is tried up to three times, then reported to administrators.

## Automations

- An automation runs as the system identity under its `'system'` `policies`. `actor.*` matches nothing there, so set refs explicitly. `starters` names the policies that may start it by hand. `ctx.starter` is the member who asked, or `null` when none did.
- `mode: 'job'` (the default) is queued and survives a restart. It takes `on`, `batch`, `retry` and `concurrency: { max }`, one run at a time without it. `mode: 'call'` answers a page at once with its typed `output`, and is the only kind a visitor may start.
- Make every input optional or give it a default when the automation has `on`. An input of rows is `{ kind: 'rows', of: '<model>' }`: callers pass ids, and the body gets the rows its policies read.
- Refuse only with `return yield* ctx.refuse('<message key>', { row?, field? })`. In a run that no person started a refusal counts as a failure and alerts administrators: return when there is nothing to do.
- Report progress on a long job with `ctx.progress({ text, ratio? })`.
- A batch keeps going: take each item's failure with `Effect.result` and record it on the item.
- Finished runs, read notices and expired sessions are pruned daily. Author no cleanup.

## Triggers

Use the narrowest trigger that fits. Never poll for a local deadline.

- **Write:** `{ model, verbs?, changed?, where?, enters? }`. `enters: true` fires only when a row crosses into `where`. A `batch` window beside `on` merges a burst into one run. `ctx.trigger.changes` lists each write once as `{ model, verb, id }`, with `refs` for a delete; past 2,000 it is empty and `ctx.trigger.overflow` is set.
- **Time:** `{ model, at, offset?, every?, time?, zone?, where? }`, where `at` is a date, an instant or a period's end on the row. `offset` may be a ladder. `zone` is a zone name or a path of up to two links to a zone field. Rows outside `where` hold no timer.
- **Calendar:** `{ cron, zone?, rest? }`, where `zone` may be `{ model, field }` for one start in each zone in use. Declare `rest`, `'24h'` for a daily sweep, when it only works on workspace data, and never when it reads an outside system or must fire at a wall time. On the day a clock changes, a time it skips still runs once, and a time that comes twice runs once.
- **Computed deadline:** `yield* ctx.schedule('<name>', input, { key, at, conflict? })`, and `ctx.unschedule('<name>', key)` when it clears. On a conflict of keys `'replace'` (the default) takes the new request whole, `'earliest'` the one due first, `'keep'` the one there.
- An automation that has more to do schedules itself once at the end. Started again more than 30 times a minute, it is held back. A second schedule of itself, or one of another automation, is a level deeper, eight at most.
- Schedules and cancellations take effect only when the run succeeds. What it has already written, sent or requested stays.

## Conflicts and reruns

- An attempt ends as `conflict` when something it read has changed by the time it writes. Where the automation waits between its read and its write, for AI, a request or a file, read a query that shows only what it uses, and declare `retry`.
- A failed job runs again only as `retry` declares, and one its host dropped runs again up to three times. Each starts from the first line, so AI and outside calls repeat, while its own writes and notices do not apply twice. Give an outside write the provider's idempotency key, named by the business fact.
- Name a write's `key` or a notice's `once` only for what must happen once across separate runs, by the business fact, never by the run.

## Notices

- `ctx.notify` tells staff. It takes `title` and `description`, each a message key or `msg('<key>', values)`, `to` by `{ user }`, `{ team }` (an id read from a row) or `{ policy }`, and an optional `link`, `once` and `attachments`. It never fails or delays the write.
- A notice from an effect to a team or policy leaves out the writer. Name them with `{ user }` to tell them on purpose.
- Every notice lands in the recipient's inbox and goes out on each channel switched on for them. Code names no channel: there is no `via`.
- Approvers are told of each approval, and administrators of a failed automation, sync or connection and of the AI limit. Author nothing for these.
- For a customer, a group or anyone without an account use `ctx.send`.

## The body

- Server modules run without a host: no `fs`, `process`, `Buffer`, `crypto`, `fetch` or timers. Everything outside goes through `ctx`.
- Use `Effect.fnUntraced` for helpers that return Effects, and recover a failure with `Effect.catchTag`.
- Copy a file input to a model's field with `ctx.files.put(yield* ctx.files.get(input), { for: '<model>.<field>', name, mime })`, up to 4 MiB. Upload a larger one to the field directly.
- `ctx.convert` is optional on a host: recover `Unavailable` only where its absence is allowed. Render a record with `ctx.convert.record`.
- Read a page's text with `ctx.web.read`. Use `ctx.browser` only for what needs a click.

## AI

1. Filter, parse and deduplicate in code first.
2. Use `ctx.ai.sys_1.decide` for a judgement with a fixed set of answers: classify, route, yes or no, score. It takes inline images, never a stored file, and fails closed after 3 s.
3. Use `ctx.ai.sys_2.infer` when the run needs a structured answer. `mode: 'single'` is the default choice. Use `mode: 'multi'` only for `tools`, an `initial` draft or more than 16 files, and bound `steps`.
4. Use `ctx.ai.sys_2.task` for work that looks into things and files its own results. This system agent works under the automation's policies with nobody attending: single-row creates and updates only, no delete, of a child row either, nothing that asks for a confirmation, no automation starts. A `key` steers the agent already at work instead of starting a second. Administrators switch these agents off and cap them, so handle `forbidden`.
5. Ask for related outputs of one entity in one call. Keep `system` and shared instructions the same bytes across calls.
6. Stamp what is done and share one schedule key for each entity, so that a sweep never pays for it twice. Where the source changes often, mark the result stale and refresh it in a daily sweep, with a Run button for now.
7. Store an answer as a proposal. A person confirms what changes money or access.
8. Give a demo's files neutral names, so that vision is exercised and not the file name.
