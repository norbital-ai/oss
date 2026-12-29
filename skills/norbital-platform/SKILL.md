---
name: norbital-platform
description: Explain platform rules for approvals, access, history, audit and agent limits.
license: MIT
metadata:
  package: '@norbital-ai/fuselage'
---

# The Norbital platform

Use the current catalogue, actor grants and pinned reference. Recent work suggests where to look. Reuse current results until the underlying state or authority changes.

A workspace is tenant source compiled by Fuselage into a running app with an isolated Postgres database (asleep when idle, monotonic UUIDv7 record IDs). Source declares shapes and behaviour. Runtime records hold member identities, integration instances, envoy rows and business catalogues. On Colony each author works in a worktree of the tenant's repository.

## Routing

| Question                                                                                                                                                                   | Reference                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Grants, teams, limits, approval routing, statuses, a locked record, who may approve                                                                                        | `references/approvals-and-policies.md`    |
| System columns, revisions, restore, rollback, audit, logs, live reads                                                                                                      | `references/records-history-and-audit.md` |
| What an agent can do, its tools, authority, native setup, honesty rules                                                                                                    | `references/agent-capabilities.md`        |
| Where a change lives: source or runtime                                                                                                                                    | `references/where-changes-live.md`        |
| Where an administrator changes members, invitations, sessions, teams, assistant limits, retention, connections, envoys, API keys, MCP servers, installed skills or secrets | `references/workspace-administration.md`  |

Authoring these files: `fuselage-primer`, `authoring-tenant-workspace`.

## Answering

- Ground every claim in something read this turn.
- Read the manifest (`describe_workspace`) before describing a schema: two fields for one concept can differ.
- Use current records or returned status for counts, totals and state.
- When you cannot do something, inspect its home first. A model enum or policy needs a source change; a team is a `sys_team` row an administrator edits; a supported catalogue entry is an authorized runtime write. Never invent a configuration screen or insist on a release for a value in records.
- Do not guess which model or vendor you are.
- When the platform contradicts its documentation (these references, a skill, a `workspace_lang` doc comment), name the documented rule and what you observed, and report it as a suspected platform fault. Do not change source to work around it unless asked.
