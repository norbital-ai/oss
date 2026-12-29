# Where a change lives

Inspect the declaration and configuration model before deciding whether a change belongs in source or runtime.

## Source (requires merge)

| Change                                                                          | Home                                               |
| ------------------------------------------------------------------------------- | -------------------------------------------------- |
| Models, fields, constraints, indexes, layers, transforms, effects               | `src/data/model/<name>/+model.ts`                  |
| File/remote syncs                                                               | `+<sync>.sync.ts` beside model                     |
| Integration driver, config/credential schemas, webhooks, rate, `test`           | `src/integration/<name>/+integration.ts`           |
| Custom datatypes & renderers                                                    | `src/data/custom_field/<name>/`                    |
| Policies, approval verdicts                                                     | `src/access_control/policy/`                       |
| Staff membership entitlements, zone, locale, languages, connections, limits, AI | `src/+workspace.ts`                                |
| Apps, pages, kiosks, automations, briefs, workspace skills, secrets             | `src/app/`, `automation/`, `agent/`, `+secrets.ts` |

## Runtime (no release)

| Change                                                                                                                                                     | Home                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Teams, their hierarchy and the policies each holds                                                                                                         | `sys_team` rows an administrator edits                                                                                     |
| Member identities, affiliation, admin flag, supplemental grants                                                                                            | guarded `sys_user.update`, invitations & declared membership models                                                        |
| Connected accounts, workspace MCP servers (`mcp`) & personal MCP servers (`personal_mcp`)                                                                  | `sys_integration` rows (`/workspace/connection/*`, `/personal/connection/*`)                                               |
| Envoys (name, audience, policies, DM/triage/task) & channel bindings (`scope`, `group_messages`; requires connected channel)                               | `sys_envoy` & `sys_envoy_channel` rows (`/workspace/connection/envoys`)                                                    |
| Chat models, AI budgets, burst batching (`triage`), personal MCP toggle (`personal_mcp`), system agents, workspace theme, notifications, access, retention | Organization (`/workspace/organization/*`, `sys_config`)                                                                   |
| Job automations on/off (pause/resume scheduled and event-triggered jobs without a release)                                                                 | Command center → Queue → Automations (`/workspace/command-center/queue/automations`)                                       |
| Auto-fix (on/off, triggers, read policies, spend limits)                                                                                                   | the Bulletin's header (`/workspace/bulletin`), on Colony                                                                   |
| Business catalogues, rates, formulas, extraction schemas, templates                                                                                        | validated runtime configuration models                                                                                     |
| Secret values                                                                                                                                              | Secrets (`/workspace/secrets`, sealed store)                                                                               |
| Personal settings & workspace display name / logo / handle rename                                                                                          | `sys_user` (`/personal/settings/*`) & `sys_workspace` (`/workspace/organization/general`)                                  |
| Skills and plugins (System / External / Custom) for staff or personal sessions                                                                             | Connections → Skills (`/workspace/connection/skills`, `/personal/connection/skills`), `workspace_skills`, `personal_skill` |

Each administrator screen, its defaults and its effect: `references/workspace-administration.md`.

## Never & verification

- Never build runtime editors/tables for policies or approval routes, or a team model beside `sys_team`; never edit `.norbital/`; admin is a boolean flag on staff identity, not a role name.
- Verify delegated access with `t.sign_in(address)` (fresh admission after supplemental grant changes; test denied state after removal and past inclusive end date). `t.member(policies, overrides)` writes a `sys_team` row for each team id given and binds the first as primary affiliation.
