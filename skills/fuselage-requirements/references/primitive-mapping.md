# Primitive mapping

Use these constructions unless a requirement breaks one.

**Data**

- A lifecycle: `state`, with a `locked` constraint on what may no longer change. Prefer a terminal state to deletion.
- Variants of one stream: one model with a kind and a union value.
- A fact with an effective date: `period` with `no_overlap`, and a successor row for each change.
- Balances and accounting: an append-only `locked` ledger with offsetting entries.
- A structured value owned by its parent: a built-in kind, a custom field or a shaped `json`. An owned child model only for references or row queries.
- Variation people tune: a validated runtime configuration model.
- Numbering: `seq`. Totals of children: `sum` and `count`.

**Rules and money**

- Money: `money`, computed once in the write callback, never in the UI. Lock committed documents and snapshot their prices.
- An invariant of one row: a `check`. Across rows: a refusal in the write callback. Authority: a policy grant.
- Shared calculation: a service, as `formal-verification` says.

**Work**

- On the calendar: a `cron` in the right zone.
- On a date a row holds (deadlines, renewals, reminders): a declarative time trigger.
- On a deadline that code computes: a write trigger with `ctx.schedule`.
- Operations: automations.
- Judgement: `sys_1.decide` for a fixed choice, `sys_2.infer` for a structured answer, `sys_2.task` for unattended work that files its own results.
- Reports: aggregates and roll-ups.

**People and outside systems**

- Staff: policies held by teams. Approvals: a verdict that answers `ctx.approve`.
- Customers and vendors: external members scoped to their own party.
- Anonymous forms: a public app. Anonymous chat: a public envoy.
- Systems of record: a local model kept by a sync, as `integration-sync` says. One-off calls: `ctx.request`.
- Agent tools from outside: an MCP server added as a connection.

**Never:** a stored figure that can be derived, money computed in two places, a raw id on a screen, history changed after commitment, or a model made only to show a nested value.
