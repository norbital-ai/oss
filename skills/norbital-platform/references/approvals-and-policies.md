# Policies, teams and approvals

Access control is source. Exact shapes: `Parameters<typeof import('@norbital-ai/fuselage').policy>[0]`, `ApprovalFlow`.

## Policies and teams

- `policy({ audience, extends?, description, grants, tools? })`, named by its file (`'admin'` and `'$*'` are reserved). `audience` is `'member'`, `'external'`, `'visitor'`, `'kiosk'` or `'system'`.
- Compose roles with an acyclic `extends` between policies of one audience. A policy holds the grants of those it extends beside its own, and its writes reach the rows it reads through them: one policy may read, and another extend it and write. A `'system'` policy may also extend `'member'` ones, so an automation holds what its starters hold without a copied list. `tools` belong to `'member'` and `'system'` policies.
- Teams are `sys_team` rows an administrator edits: `name`, an optional `parent`, and at most one `'member'` or `'kiosk'` policy. Source holds a team only as an id read from a row. A parent scopes `actor.team_tree` and lends neither policy nor approval rights.
- A changed policy or route needs a release. A team's policy changes with its row, on the next request.

## Grants

- A policy grants only declared queries and verbs. An `update` or `delete` grant needs at least one query of the same model (`access/blind-write-policy`). A write reaches the rows `default` shows its policy, its own or extended, and those of its other queries only where it has no `default`. Scope writes as well as reads, to rows those queries show (`access/disjoint-write-scope`) and fields not locked there (`access/locked-write-field`).
- `queries: { <name>: { where?, history?, <relation>?: { where? } } }`, with `{}` for every row. Short forms: `read: true` or `read: { … }` for the `default` query, and `crud: true` for every row of `default` with create, update and delete. Explicit keys override.
- Policies filter rows, never shape: a narrower audience gets a narrower query. Holding a query also lets one use any query of the model that shows no more than it.
- `history: true` grants history under the root `where`. Losing the row loses its history.
- `create` and `update` take `{ fields?, <relation>?, where?, refuse?, verdict? }`. `update.moves` grants state transitions, also to an `import` that updates a row and moves its state. `delete` takes `{ where?, refuse?, verdict? }`. `erase: {}` is never part of `crud` and never held for approval. Without `fields` a grant admits every declared field, those added later included: name `fields` to narrow it.
- A write's `where` tests the row as proposed on `create`, and as stored on `update` and `delete`. It refuses a mismatch with `refuse`, a message key. Prefer it to a `verdict`.
- Authority comes from the root model's policies, nested layers included. An unreadable row does not exist. A hidden field cannot be filtered, sorted or aggregated.
- Staff read each other's `sys_user` `directory` query (id, name), external members their own and their party's. A list of `sys_file` needs `meta`.

## Who reaches a surface

Each surface names the policies that may reach it, and the check proves that everything on it fits them.

- Member app: `policies: 'admin'` or a list, with stricter `pages.<page>.policies` where needed. External app: `audience: 'external', policies`. Public app: `audience: { public, external?, challenge? }`. Kiosk: `shell: 'kiosk', policies, launchers?`.
- Automation: `policies`, what the run holds, and `starters`, who may start it by hand. A `'visitor'` starter needs `mode: 'call'`. A remote sync takes the same two.
- Personal connection: `policies` on a custom integration, `personal_connections` in `+workspace.ts` for a built-in one. An MCP server's connection names its policies.
- A page takes `AppPageContext<'<app>', '<page>'>`, a representation `ModelPageContext<'<model>'>` and `ModelRecordView<'<model>'>`. A bare `PageContext` reads nothing. Narrow a union of policies with `ctx.match`, `ctx.for`, `ctx.with` or `ctx.panels`, and a record view with `view.for(ctx)`.

## How a write is admitted

1. The grant's `fields` tree, then its `where`, both before any of the workspace's code.
2. Each remaining policy's `verdict` sees `{ before, set, after, changed }` and may read through `ctx.query`, never write. It judges the change as submitted, before the model's `transform`: work out a derived figure in the verdict, never expect it in `after`.
3. Any `ctx.allow()` executes the write. Otherwise the least restrictive `ctx.approve(…)` that some team can decide holds it. Otherwise it is refused, with `yield* ctx.refuse('<message key>', { row?, field?, values? })`.
4. A held write validates as any other. Its `with` rows are held with it. Its `on_approved` rows commit with the final approval; if they fail, the request stays pending.

`limits` in `+workspace.ts` throttle a policy's holders: `{ <policy>: { act, read, upload, convert, agent, register, … } }`, with `{ rate, per: 'ip' }` for public policies. Defaults: members `act 600/min`, `read 3000/min`, `upload 120/min`, `convert 30/min`, `agent 100/h`; visitors by IP `act 120/h`, `read 600/min`, `upload 20/h`, `register 20/h`. Automation bodies are never throttled.

## Approval flows

- `ctx.approve({ steps, superseded_by?, distinct_approvers? })`. Steps run in order. A step is one gate, or `{ name, all: [gate, …] }` where every gate must meet its quorum.
- A gate names `{ name, teams?, users?, required? }` by id, or `{ name, policy, no_approver?, required? }` for every team that holds the policy; `no_approver` is the refusal when none does. `required` defaults to 1. To filter those teams first, read them with `teams_holding(ctx, '<policy>')`.
- `distinct_approvers: true` stops one person from signing twice. Branch in code: no route tables and no second decision engine. An approval is a lock, never a business state.
- An open request keeps the flow it opened with, whatever is released later. A resubmit judges again what the request holds, restarts at the first step and clears prior signatures. It stays pending even if the policy now allows the write. A save that would need two different flows, or that also needs approval for a record outside the request, is refused with `approval_split`.
- A held write answers `pending_approval` with its `request_id`. Nobody decides their own request, an administrator included.

| State            | Decision                             | Result                         |
| ---------------- | ------------------------------------ | ------------------------------ |
| Pending          | `approve` by the step's approver     | next step, or Approved         |
| Pending          | `reject`, with a reason              | Rejected, checkpoint restored  |
| Pending          | `request_changes`, with a reason     | ChangesRequested, data stays   |
| ChangesRequested | the requester saves                  | Pending again, at step one     |
| Pending          | a superseder approves, with a reason | Superseded, data stays         |
| Open             | the requester's `withdraw`           | Withdrawn, checkpoint restored |

- `request_changes` needs a requester who can save the record again: an active member, an envoy's correspondent, or an API key not revoked. A request of an automation or a visitor, or of a member who has left, cannot be sent back. One sent back before they left is decided as if it were `Pending`. `moves` leaves out what is refused.
- A rejection or a withdrawal restores the checkpoint or is refused, saying what blocks it, and everything stays held. It is refused when the history no longer has the old revision, or when a rule of the model refuses the old value, such as a unique one another record took since.
- `ctx.approvals.decide(id, { revision, decision, reason? })` takes each of these from a page, or from Norbius once the member confirms. Automations, effects and envoys never decide. Use the revision the person reviewed and offer only its `moves`; on a conflict show the updated proposal. `skipped` in the answer names what the decision left as it is, and why.
- A step with no active approver but the requester shows as `stalled: true`: add an approver to the team, or close the request.
- A held delete removes nothing until the final approval. The rows a held import prunes go at once, and a rejection puts them back.

## While a request is open

- It locks every row its write made, and their owned children. Nobody may change them directly while it is `Pending` (approvers use `request_changes` first), and only the requester may change them while it is `ChangesRequested`. Everyone else is refused as `locked`: administrators, automations, cascades and restores included. Outbound syncs wait; an inbound one still writes, and the checkpoint follows it.
- A held row carries `$approval`. Reuse the native approval panel and `RecordShell`. A plain read includes held rows. A request shows someone who is no party to it only the held rows they may read.
- Once a request closes, its requester and everyone who decided a step still see every row it held and the changes they acted on, also where a row is gone or no longer theirs to read. These come from the request and from its own revisions in the record's history, never from the row as it is now. A row without that history (a key that is no uuid, or revisions past the retention) is listed without its changes.
- `approval_request` is a readable model that only the engine writes. To react to a request, trigger an automation on its `status` and read its `$records`.
- A held write's `effect` runs once, when its approval stands, with the changes as approved.
- Exercise all three verdicts, a field refusal, the locks on every path, a rejection, a resubmit, and a release while a request is open. Preview as a policy, since an administrator bypasses every gate.
