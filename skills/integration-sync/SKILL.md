---
name: integration-sync
agent: true
authoring: true
description: Bring an outside system's data in or send changes out - local sync or live read, freshness, identity, delivery and recovery.
---

Decide who owns each fact, what freshness the task needs, and what must survive an outage.

1. **Choose by behaviour.** Keep a durable outside record in a local model with a sync. Everything else (pages, reports, automations, agents) reads the local model. For conversations use the channel's own messages. Read live only when the person asks for no sync, or when a fresh value is needed only as a view opens or a report runs: a bounded read that shows its observation time and what could not be reached.
2. **Poll only inside a sync** (`+<sync>.sync.ts` and its adapter under `src/integration/<name>/`). One timer serves a connection: `every` in `+integration.ts`, at least `'5min'`.
3. **Ask cheaply first.** When one question can tell which feeds moved, declare `check`, with one stamp for each `<model>.<sync>`. Take each stamp from that feed alone (row version, count, digest), stable while other transactions are open. Never fall back to one stamp for all.
4. **Make a quiet tick free.** On `local_unchanged` make no local read, `sys_integration` included, and carry pending `attention` on the cursor. Skip an empty range. Otherwise use `aggregate` for counts and watermarks, and read only the fields and ids affected.
5. **Keep each batch small.** Return no unchanged row, page the results, and detect deletions. Put connection probes in the integration's `test`.
6. **Show freshness.** Tell a source change, an observation and a first failure apart. A timer alone proves no freshness: where supported, enable `report_observation` and read `status.observed['<model>.sync.<sync>']` on the connection.
7. **Reconcile writes.** Batch them and keep their approval. Send each `$key` to a provider without retry protection. On `reconcile`, GET the receipt through the same connection, check that one terminal record matches, and return `{ id: row.id, $id, $receipt, $version }`. Leave an uncertain result for review. Never resend on a lookup miss.
8. **Prove recovery.** Exercise duplicate and out-of-order events, interrupted batches, a changed grant and retries, and compare the result with a clean replay.
9. **Audit before the merge.** Outside syncs and their adapters, find no polling cron, timer or outside read that is neither started by a person nor taken at one moment. Inside them, find no read on a quiet tick and no full scan.

Sync declarations: `authoring-tenant-workspace` → `references/models-and-modeling.md`. Drivers, webhooks and channels: its `references/agents-and-integrations.md`. Exact shapes: `fuselage-contract`, `sync.md` and `integration.md`.
