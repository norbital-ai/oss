---
name: capabilities
agent: true
authoring: true
description: Connect a channel, mailbox, envoy, integration, MCP server or secret, install a published skill or plugin for everyone, and set who may use it.
---

1. Start setup with describe_workspace({names:['system']}). Use one listed form as connect arguments. The person enters credentials privately. Use the matching account state, checking only missing facts.
2. For a build, identify the actor, input, decision, effect and evidence. Inspect existing operations and grants first.
3. Models: transforms validate and derive on every write; effects react after commit; constraints and locks guard state.
4. Automations: jobs run queued, on a cron or from an effect; calls answer at once and serve pages and agents as tools. Each runs with its own policies.
5. Use structured inference for uncertain inputs. Validate its output before a deterministic rule acts on it. Keep tunable choices in records and invariant checks in source.
6. For conversations, inspect the provider and delivery policy. Compose listening scope, classification, an envoy or a message-triggered automation. Preserve the original message reference and verify delivery.
7. For structured external data, use integration-sync to choose a local projection or a live read. Check the definition's scope. Members own personal connections. Administrators manage shared ones.
8. Policies and approvals: grants decide who may do what; a verdict can route a write for approval.
9. Use the permitted TypeScript tools for bounded computation. Reuse existing policies and operations. A visible procedure grants no access.
10. For a published skill or plugin, an administrator's workspace_skills reviews its address or zip, then installs exactly that. Say what it brings, which files run and what is left out before asking. Add the MCP servers it names with connect. Without that tool, name Settings → Connections → Skills.
11. For repeated work, use skill-authoring for a procedure or a private typed module. Use a workspace automation for shared effects, schedules or durable work. Verify the chosen boundary and failure recovery.
