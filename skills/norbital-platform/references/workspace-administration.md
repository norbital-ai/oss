# Workspace administration

Where an administrator changes each setting, and what it does. Nothing here needs a release. Administrator screens live under `/workspace/…`. A member's own are `/personal/settings/preferences`, `/notifications` and `/memory`, `/personal/connection/…` and `/personal/approvals`; of the Command center they see Queue alone. An administrator's agent makes the changes marked † once they confirm: records by `ctx.update` and `ctx.create`, settings and invitations by `ctx.settings` (`records`), notes by `memory`, connections by `capabilities`. It never fills in a credential.

In chat Norbius answers in the language a member chose under Preferences, else the one their page shows. On a voice call it speaks the workspace's own languages alone, in their standard form, and no dialect.

## People and access

- **Members †** (Command center → People → Members, `/workspace/command-center/people/members`): open the row, then Edit for name, kind (staff or external), team, admin, active, mobile number and chat handles. Only staff can be administrators, and one active administrator always remains. A new email takes effect once its owner opens the link sent to it, within 7 days. **Preview as** shows what the member sees. **Act as member** works as them, with the administrator in the audit.
- **Sign out everywhere:** on the member's row. It ends every session and stops push notices; they sign in again with a new code. Turning **Active** off also ends every session, and turning it on revives none.
- **Invitations †** (Command center → People → Invitations, `/workspace/command-center/people/invitations`): one by email or mobile number, or a CSV of up to 1,000. Resend or revoke from the row.
- **Access †** (Organization → Access, `/workspace/organization/access`): **Newcomers may sign up** opens and closes the sign-up that source declares. Invitation expiry runs from 1 to 90 days and session length from 1 to 365 (the screen offers up to 90), 7 by default, and both apply to new ones. **Sign out all members** revokes every session.
- **Teams †** (Organization → Teams, `/workspace/organization/teams`): name, parent and the one member or kiosk policy. A parent scopes data and lends no policy. A team that a member, invitation, API key or other team names cannot be deleted. Changes apply on the next request.
- **Policies, read-only** (Organization → Policies, `/workspace/organization/policies`): each policy's audience, inheritance, grants, surfaces, assignments and rate limits. **Preview as policy** shows the workspace exactly as that policy's holder sees it.

## Assistant and alerts

- **Spending** (Organization → Assistant, `/workspace/organization/assistant`): **Unlimited**, **Monthly cap** or **Paused** for the whole workspace and for translation, in USD a calendar month (UTC), and caps for members by default and by policy. A member gets the most generous cap of their policies, else the default.
- **Models and triaging †** (Organization → Assistant): System 1 screens messages, System 2 is Norbius's default model, and members may choose from an allowlist. **Triaging** holds bursts of in-app messages together.
- **System agents and personal MCP servers †** (Organization → Assistant): whether automations may start system agents, with caps by month and by task set on the screen, and whether members may connect MCP servers of their own.
- **Memory †** (Command center → Memory, `/workspace/command-center/memory/workspace`): the notes Norbius reads in staff chats, the workspace's in everyone's and each member's own in theirs. Change, restore or remove any on the screen; the agent saves and forgets the person's own and the workspace's. **Tidy memory** merges duplicates and retires obsolete notes, kept for **Restore**. At most 200 of each kind. Envoys, external members and automations do not use them.
- **Alerts †** (Organization → Notifications, `/workspace/organization/notifications`): which failures, budgets and updates alert administrators, by `ctx.settings.set_alerts`.
- **Auto-fix** (Bulletin, `/workspace/bulletin`, on Colony): on or off, what triggers it, the policies it reads with, and its spending limits.
- **Logs and audit** (Command center → Logs and Audit, `/workspace/command-center/logs`, `/workspace/command-center/audit`): the operational log, and 30 days of audit events.
- **Automations †** (Command center → Queue → Automations, `/workspace/command-center/queue/automations`): turn a job on or off, or run a disabled one once. Turning one off stops its waiting runs, after a confirmation.

## Identity and upkeep

- **General** (Organization → General, `/workspace/organization/general`): display name †, logo (up to 256 KiB) and, on Colony, the workspace address with 7 days of forwarding.
- **Appearance †** (Organization → Appearance, `/workspace/organization/appearance`): preset, surface palette, accent, corner radius, and light and dark token overrides, with a live preview and a reset.
- **Data retention †** (Organization → Data retention, `/workspace/organization/retention`): from 7 to 365 days for finished runs (90 by default) and read notifications (30 by default), with a preview of what goes. Business records, files, chats and unread notifications are never removed.
- **An unused workspace** may be set aside by the host. Its founder and active administrators get one email, nothing is lost, and opening it brings it back.
- **Billing** (Organization → Billing, `/workspace/organization/billing`): shown where the host sells plans.

## Connections and credentials

- **Shared accounts †** (Connections → Channels and Integrations, `/workspace/connection/channels`, `/workspace/connection/integrations`): pair, pause, settings, listening scope, filter, messages and activity. **Use for notifications** offers the account to members as a channel for their notices. Members manage their own under `/personal/connection/…`.
- **Envoys †** (Connections → Envoys, `/workspace/connection/envoys`): name, audience, task, at least one policy, triage, and how it answers in groups and direct messages. Only a connected workspace channel can be bound to one.
- **API keys** (Connections → API keys, `/workspace/connection/api-keys`): a key holds the policies of its team and a member's rate limits of its own. It is shown once. Rotate or revoke it from its row.
- **MCP servers** (Connections → MCP, `/workspace/connection/mcp`): add one by its address and sign in, choose the policies that may use it, and set each tool to ask, allow or off. Norbius uses no new tool, and none its server has changed since, until an administrator approves it on the connection's Tools tab (**Use these tools**).
- **Skills and plugins †** (Connections → Skills, `/workspace/connection/skills`): install from a public Git repository or a zip, at most 32, review the MCP servers they name, and turn on, update or remove them.
- **Secrets** (Settings → Secrets, `/workspace/secrets`): source declares the names. Set or clear a value; none is ever shown.

Policies, approval routes, rate limits, languages, locale, time zone, currency, the integrations offered and the sign-up rules change only in source. Never point someone to a screen for them.
