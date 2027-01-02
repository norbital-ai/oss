---
name: capabilities
agent: true
authoring: false
description: Connect a channel, mailbox, envoy, integration, MCP server or secret, install a published skill or plugin for everyone, and set who may use it.
---

1. As an administrator start with `describe_workspace({ names: ['system'] })` and pass one listed form to `connect` as it stands, with what the person already said. Anyone else goes to step 3. Never ask for a credential in chat or put one in a form: the person enters it privately.
2. Read the state of the matching account in the result. A return to the chat proves nothing. Check only what is still missing.
3. A shared connection is an administrator's. For a member's own, create its row with `ctx.create.sys_integration`, `owner: ctx.actor.id`, and pair it with `connect({ request: { instance } })`.
4. For an envoy, settle who may write to it, its policies, its listening scope and its task. Create it with at least one policy (`ctx.create.sys_envoy`), pair its channel, and bind the two only once the channel is connected (`ctx.create.sys_envoy_channel`). Verify a delivered reply.
5. Structured data from outside is an author's work and follows `integration-sync`.
6. For a published skill or plugin, an administrator's `workspace_skills` reviews its address or zip, then installs exactly that. Say what it brings, which files run and what is left out before asking. Add each MCP server it names with `ctx.create.sys_integration`, then pair it with `connect({ request: { instance } })`. Without that tool, name Settings → Connections → Skills.
7. For repeated work, use `skill-authoring` for a procedure and an automation for shared effects, schedules or durable work.
8. A procedure grants no access. Name the screen or the person when this account may not do it.
