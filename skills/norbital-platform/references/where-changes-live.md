# Where a change lives

Inspect the declaration and the configuration models before deciding between source and runtime. Roles and folders are an author's, in `fuselage-primer`. Screens, their defaults and their effect: `references/workspace-administration.md`.

## Source, by a merge

- Models, fields, constraints, indexes, callbacks, syncs, custom datatypes
- Integration definitions: driver, configuration and credential shapes, webhooks, how often they read
- Policies and approval routes, and which policies reach each app, page, automation and connection
- Apps, pages, kiosks, automations, briefs, workspace skills, the names of secrets
- Zone, locale, languages, currency, offered connections, rate limits, and who may sign up

## Runtime, without a release

- Teams, their parents and the policy each holds: `sys_team` rows
- Members and invitations: `sys_user` and `sys_invitation` rows
- Connected accounts and MCP servers: `sys_integration` rows
- Envoys and their channels: `sys_envoy` and `sys_envoy_channel` rows
- Models, budgets, system agents, theme, alerts, session length, sign-up open or closed, retention: Organization
- Automations on or off: Command center → Queue → Automations
- Rates, formulas, extraction schemas, templates and other business catalogues: configuration records
- Secret values: Settings → Secrets
- Personal settings, and the workspace's name, logo and address
- Skills and plugins installed for staff or for oneself

## Never

- Never build a runtime editor or table for policies or approval routes, or a team model beside `sys_team`.
- Administrator is a flag on a staff member, not a role or a policy.
- For an access change, `workspace_diagnose` proves the grants before the merge; check both the admitted and the refused person with **Preview as policy** after it.
