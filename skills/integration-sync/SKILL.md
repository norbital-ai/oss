---
name: integration-sync
agent: true
authoring: true
description: Choose local sync or a live snapshot. Plan freshness, identity, delivery and recovery.
---

# Sync-first integration boundary

Decide who owns each fact, what freshness the task needs and what must survive an outage. Read the current contract and inspect a tested example through an authorized reference when useful. Never copy its identifiers, secrets or deployment assumptions.

## Protocol

1. **Choose by behaviour.** For durable external records, define the integration and a model sync. For conversations, use the provider's message path, listening scope and classification, then react to permitted messages. Use native schedules for local deadlines. Avoid background polling loops.
2. **Read locally.** Distinguish source change, observation and first failure. If supported, enable `report_observation` and read `sys_integration.status.observed['<model>.sync.<sync>']`. Quiet polls may advance it. A timer alone cannot prove freshness.
3. **Bound each sync.** One timer per connection: `every` ≥ `'5min'` in `+integration.ts`. When one cheap question can tell which feeds moved, declare its `check` too: a stamp per `<model>.<sync>`, and only syncs whose stamp moved are read.
   - `check` stamps MUST be **per-feed and stable under concurrent external transactions** — never fall back to a global volatile watermark or empty map on an open source transaction (which blasts every feed on every tick). Probe per-table rowversion / count / checksum digests so only genuinely modified feeds run.
   - Background sync SQL automatically runs inside the engine's throttled background DB lane (`<= 2` idle, `1` while interactive UI queries are active), keeping interactive connections isolated. Keep sync batches small, skip empty ranges, return zero unchanged rows, page results and detect deletions. Keep connection probes in `+integration.ts` `test`.
   - On `local_unchanged`, skip all local reads, including `sys_integration`. Return pending `attention` from the cursor.
   - Otherwise use `aggregate` for counts and watermarks. Select only needed fields and affected IDs.
4. **Reconcile writes.** Batch writes and preserve approval. For providers without retry protection, send each `$key`. On `reconcile`, GET the receipt through the same connection. Verify one terminal record with matching content and return `{ id: row.id, $id, $receipt, $version }`. Leave uncertainty unresolved. Never resend on a lookup miss.
5. **Live snapshot.** When only a point-in-time answer is needed, use an authorized bounded read. Show its observation time and what could not be reached.
6. **Prove recovery.** Exercise duplicate and out-of-order events, interrupted batches, grant changes and retries. Compare the resulting state with a clean replay. Verify checkpoints, acknowledgements and outage reporting.
7. **Audit before merge.** Scan outside `+<sync>.sync.ts` / `src/integration/<name>/` for `ctx.request`, `ctx.integration`, external `fetch`, timers or polling crons; inside syncs, verify no idle handler reads (`local_unchanged`, even with `waiting`), empty `[b, b)` scans skipped, and `aggregate` + `in`-scoped reads on `!local_unchanged`.

## Routing

- Drivers, webhooks & channels: `authoring-tenant-workspace`, `references/agents-and-integrations.md`
- Sync declarations & ownership: `authoring-tenant-workspace`, `references/models-and-modeling.md`
- Triggers & `rest`: `authoring-tenant-workspace`, `references/automations-and-effects.md`
- Exact shapes: `fuselage-contract`, `sync.md` and `integration.md`
