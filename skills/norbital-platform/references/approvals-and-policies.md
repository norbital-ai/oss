# Teams, policies and approvals

Access control is source. Exact shapes: `Parameters<typeof import('@norbital-ai/fuselage').policy>[0]`, `ApprovalFlow`.

## Source homes & grants

- `policy({ description, grants, capabilities? })` (filename = name). Teams are `sys_team` rows an administrator edits (`name`, optional `parent`, `policies`); source declares none and holds a team only as an `Id<'sys_team'>` read from a row. Parent graph scopes `actor.team_tree` without inheriting policies or approval rights. Changing policies/routes requires a release; a team's policies change with its row, on the next request.
- Policies grant only declared model outputs/verbs (`fuselage check` refuses others, and `access/blind-write-policy` refuses `update`/`delete` grants without at least one readable output on that model). `outputs: { default: …, <name>: … }` takes nested `{ where?, history?, <relation>?: { where? } }` trees (`{}` = all rows). Model-level shorthands: `read: true | ReadGrant` (for `outputs: { default: {} | grant }`) and `crud: true` (for `{ outputs: { default: {} }, create: {}, update: {}, delete: {} }`, explicit keys override; requires model to declare `create`, `update`, and `delete`). Policies filter rows, never shape — narrower audiences get narrower outputs.
- `history: true` grants history under the root `where` (losing row access loses history). `create`/`update` take `{ fields?, <relation>?, where?, refuse?, verdict? }` (`{}` = all declared fields); `update.moves` grants state transitions; `delete` takes `{ where?, refuse?, verdict? }`; `erase: {}` (only on a model that declares `erase`, never part of `crud`) removes or anonymises the rows the policy reads, never routed to approval. Declarative write/delete `where` evaluates natively (`after` on `create`, `before` on `update`/`delete`) without booting a guest isolate when no `verdict` is declared, refusing mismatches with `refuse` (catalogue key, default `'forbidden'`).
- `capabilities`: `automations` (manual starts by person/agent; code needs none; a public policy's only capability, naming only `mode: 'call'` automations its visitors' pages call), `syncs` (`'<model>.<sync>'` remote refreshes; model must be readable), `apps` (including kiosks), `tools`, and `personal_connections` (personal integration definitions a member may connect and manage at `/connections` or via `<Connections />`). An MCP server is no capability: its connection names the policies that may use it.
- Authority is per access point on the root model's policies (including nested layers). Unreadable rows do not exist; hidden fields cannot be filtered, sorted or aggregated. Staff read each other's `sys_user` `directory` output (id, name), and external members their own and their party's; `sys_file` listers grant `meta`. Automations hold only their `policies`; effects run as their writer.

## Admission & limits

1. Write `fields` trees check natively before guest code (`forbidden` if outside).
2. Declarative `where` predicates on `create`/`update`/`delete` evaluate natively (short-circuiting to `allow` when no `verdict` is declared, or refusing with `refuse ?? 'forbidden'` without booting a guest isolate). Each remaining admitting policy's `verdict` inspects `{ before, set, after, changed }` (workspace `ctx.query`, prefetch before mapping, no writes/I/O).
3. Admitting policies' verdicts combine commutatively: any `ctx.allow()` executes; else the least restrictive `ctx.approve(...)` flow some team can approve (`compareFlows`: fewest total signatures, then fewest steps, then canonical order) commits provisionally; refusals use `yield* ctx.refuse('<catalogue key>', { row?, field?, values? })`.
4. Provisional commits validate normally: `with` rows are held/rolled back with the root; `on_approved` rows commit atomically on final approval (if that fails, request stays pending).

`+workspace.ts` `limits: { <policy>: { … } }` throttle holders (`act`, `read`, `upload`, `convert`, `agent`, visitor `register`, envoy; `{ rate, per: 'ip' }` for public policies only). Defaults: members `act 600/min`, `read 3000/min`, `upload 120/min`, `convert 30/min`, `agent 100/h`; visitors/IP `act 120/h`, `read 600/min`, `upload 20/h`, `register 20/h`. Exceeded → `429 rate_limited` + `Retry-After`. Never throttles automation bodies.

## Approval flows & requests

- `ctx.approve({ steps: [...], superseded_by?: [<sys_team id>], distinct_approvers?: boolean })`. Each step is a gate, or a list of them:
  - a gate naming `{ name, teams?: [<sys_team id>], users?: [<sys_user id>], required?: number }` (default `required: 1` for M-of-N quorums),
  - a policy gate `{ name, policy: '<policy>', no_approver?: '<message key>', required?: number }` that resolves every `sys_team` holding `policy` internally when the request opens or resubmits (refusing with `no_approver` if no team holds it; use `teams_holding(ctx, '<policy>')` from `@norbital-ai/fuselage` when a verdict needs to query and filter policy-holding teams before passing `teams: [...]`), or
  - a list, `{ name, all: [{ name?, teams?, users?, policy?, no_approver?, required? }, ...] }`, where every gate must meet its `required` quorum before the step completes.
    Set `distinct_approvers: true` so no user may sign more than one gate or step. Branch in code; no runtime route models or second decision engine. Approval is a separate lock, never a business state named `approved`.
- Flows snapshot on open (releases never rewrite open flows) and re-evaluate on resubmit (changed steps restart at step 1). Steps run in order; eligible team members or users decide each gate.
- A resubmit is judged as the act was, whichever record the save touches: every record the act named, one batch per verb, each from its checkpoint to what is now proposed. Refused with `approval_split`: verbs that now ask for different flows, and a save that also writes a record outside the request needing its own approval.
- Held writes return `pending_approval` (`request_id`, `records`). Submitters cannot review their own requests (even if admin or on the team). Resubmitting keeps the request pending even if policy now allows directly.

| State            | Decision                              | Result                            |
| ---------------- | ------------------------------------- | --------------------------------- |
| Pending          | `approve` (step approver)             | next step, or Approved after last |
| Pending          | `reject` (reason required)            | Rejected; checkpoint restored     |
| Pending          | `request_changes` (reason required)   | ChangesRequested; data stays      |
| ChangesRequested | requester Save                        | resubmits same request            |
| Open             | superseder approves (reason required) | Superseded; data stays            |
| Open             | requester `withdraw` (page only)      | Withdrawn; checkpoint restored    |

- `ctx.approvals.decide(id, { revision, decision, reason? })` (members on pages only; automations/effects never decide; use the viewed approval revision and its `moves`. On conflict show the updated proposal for a fresh decision). Its answer's `skipped` names each held record or field the decision left as it is (its model is gone, or a rollback could not restore it), and why; a rollback it cannot finish is refused and the request stays held. A pending step with no active eligible approver besides the requester surfaces as `stalled: true` in `ApprovalView` and the approval panel so an administrator can add an approver to the team or close the request. Finished requests stay (`ctx.approvals.list({ all: true })`). On a page, `const requests = $derived(ctx.approvals.list({ model }))` is a live read (`.current`, `.loading`, `.error`) that follows every request's moves: no refresh counter.
- Held deletes commit only the request (rows remain with `$approval.pending_delete`); final approval re-runs transform with `ctx.approving` and deletes rows + `with`/`on_approved` atomically. Rollback writes `restored` revisions. Rows a held import `prune`s go at once, as a line a held update removes does; rejection puts them back.

## Lock, effects & verification

- A request holds every row its act wrote, and each record of its model the act wrote only under (one act changes the lines of two orders: both orders). While open, held records and owned children accept changes only from current approvers (`Pending`) or requester (`ChangesRequested`); all others fail `locked` (admins, automations, syncs, agent, cascades, restore). Outbound sync waits for approval.
- Held rows carry `$approval: { request_id, status, step, steps, requester, pending_delete? }` (`status` is `Pending` or `ChangesRequested`, `requester` a name; a step is `{ name, teams, users, required }` or `{ name, all: [gates] }`); reuse native approval panel and `RecordShell`.
- `approval_request` is the readable model of every request: `model`, `record`, `action`, `requester`, `status` (`Pending`, `ChangesRequested`, `Approved`, `Rejected`, `Superseded`, `Withdrawn`), the step it waits on and who decides it. Query it like any model; only the engine writes it.
- A held write's verb `effect` runs once, when its approval stands, with the changes as approved. Every move of a request (asked, resubmitted, a step approved, changes requested, rejected, withdrawn, superseded) is a write to its `approval_request` row: an automation with `on: [{ model: 'approval_request', changed: ['status'], where: { model: { eq: '<model>' } } }]` under a policy that reads `approval_request` reacts to it, and reads the row for `$records` (the ids of every row of `model` the request holds, `record` one of them: an act of several rows is one request, and the ids stay after an approved delete), `status`, `step` and `closed_by`. Use `ctx.notify` for custom notices.
- Member/team preview clears admin bypass; test all 3 verdicts, affiliation/hierarchy, field refusals, locks on every path, rollback, resubmit and releases during pending requests.
