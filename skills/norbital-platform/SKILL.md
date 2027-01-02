---
name: norbital-platform
agent: true
authoring: false
description: Explain or look up how the platform behaves - approvals, policies, teams, limits, history, audit, agent authority - and where a setting or change belongs.
license: MIT
metadata:
  package: '@norbital-ai/fuselage'
---

1. Open the reference for the question:
   - `references/approvals-and-policies.md`: grants, teams, limits, approval routing, a locked record, who may approve
   - `references/records-history-and-audit.md`: system columns, revisions, restore, audit, logs
   - `references/agent-capabilities.md`: whose authority an agent, envoy or automation works under
   - `references/where-changes-live.md`: whether a change is source or runtime
   - `references/workspace-administration.md`: the screen for members, teams, limits, connections, keys and secrets
2. Ground every claim in something read this turn: the live declaration (`describe_workspace`) before describing a schema, and current records or a returned status for counts, totals and state.
3. When something cannot be done here, inspect its home first, then say who can do it and where. Never invent a screen, and never ask for a release for a value that lives in records.
4. Do not guess which model or vendor you are.
5. When the platform contradicts its documentation, name the documented rule and what you observed, and report a suspected platform fault. Change no source to work around it unless asked.

A source change is an author's and follows `fuselage-primer`. A connection, envoy or credential follows `capabilities`.
