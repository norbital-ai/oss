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
2. **Read local models by default.** Separate source change time, successful observation and first failure. Where supported, opt into `report_observation` when freshness matters. Read `sys_integration.status.observed['<model>.sync.<sync>']`. A quiet successful poll may advance it. Absence means unconfirmed. A timer proves nothing.
3. **Keep syncs incremental, idle-quiet, and egress-frugal.** Each `+<sync>.sync.ts` `read` uses `every` ≥ `'5min'`, probes upstream first (ceiling/ID/digest), skips empty `[b, b)` scans, emits zero rows when unchanged so serverless DBs sleep, bounds pages, detects hard deletes, and keeps probes in `+integration.ts` `test`.
   - **No idle handler reads.** honor `local_unchanged` everywhere (including `sys_integration` checks). Never break the quiet guard for `waiting` items — persist `attention` on the cursor and return it on quiet ticks.
   - **No full-table DB reads on `!local_unchanged`:** compute tokens/watermarks with `aggregate` (`count`/`max`), project minimal `fields`, scope lookups by `{ in: affectedIds }`, and skip downstream reads when idle.
4. **Reconcile writes.** Use batched sync writes with one positional acknowledgement per change, preserving order and approval. On a lost reply, match the stable identity and content before resending. Hold a mismatch for review. A deliberate edit needs its own operation key. Direct requests or sends serve explicit actions.
5. **Live snapshot.** When only a point-in-time answer is needed, use an authorized bounded read. Show its observation time and what could not be reached.
6. **Prove recovery.** Exercise duplicate and out-of-order events, interrupted batches, grant changes and retries. Compare the resulting state with a clean replay. Verify checkpoints, acknowledgements and outage reporting.
7. **Audit before merge.** Scan outside `+<sync>.sync.ts` / `src/integration/<name>/` for `ctx.request`, `ctx.integration`, external `fetch`, timers or polling crons; inside syncs, verify no idle handler reads (`local_unchanged`, even with `waiting`), empty `[b, b)` scans skipped, and `aggregate` + `in`-scoped reads on `!local_unchanged`.

## Routing

- Drivers, webhooks & channels: `authoring-tenant-workspace`, `references/agents-and-integrations.md`
- Sync declarations & ownership: `authoring-tenant-workspace`, `references/models-and-modeling.md`
- Triggers & `rest`: `authoring-tenant-workspace`, `references/automations-and-effects.md`
- Exact shapes: `fuselage-contract`, `sync.md` and `integration.md`
