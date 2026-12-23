---
name: records
agent: true
authoring: false
description: Protocol for record changes that are many, linked, held for approval or sent again.
---

1. Look up: the note [Looked up for this request] gives its models' joins, contents and writes: script from it at once. For a call it leaves out, one direct `describe_workspace { names }` gives the exact input of all of them: `tools.read.<model>`, `tools.act.<model>.<verb>`, `tools.run.<automation>`.
2. Read: inside `run_js`, one `await tools.read(...)` request with every root, its columns listed in fields, narrowed by where. Pick rows by their relations with is/some/none/every/count. page 1's total is the match count; aggregate answers sums, averages and groups instead of rows. No rows is an answer: one more read shows which dates or values exist, then say so. Source holds no records.
3. Recheck identities, ownership and revision before applying a change. Batch exact identifiers with in. Search matches and prior activity are leads. Resolve ambiguity before linking. Preserve unrelated fields and follow approval to a verified result.
4. Write: inside `run_js`, one atomic `await tools.act({ acts: { "<model>.<verb>": input } })` (never loop `tools.act`), related rows inside their root. A retry reuses its key; a new operation takes a new key. Automations use `tools.run`, approvals `tools.decide` with the displayed `$approvals` revision, settings and invitations `tools.settings`, syncs `tools.sync`. A changed proposal needs fresh review. A computed or large batch is a JSON file `run_js` returned, given as `input_file`.
5. Keep each atomic group within 10,000 rows and 8 MiB. For keyed imports choose `keep` to preserve matches, `refuse` to stop on conflict, or `update` for authoritative fields. An old file can overwrite a newer edit: compare revisions first. Reconcile an unknown result before resending.
6. Report from the answer: a committed write returns its stored rows, past five the columns it wrote; a held write awaits its approvers; a refused one names why.

## Personal and workspace settings

Use only what is listed for the current actor, inside `run_js`.

- Personal: `tools.read` `sys_user` with output `personal`, filtered to `actor.id`, then `tools.act` `sys_user.update` with that row's `id` and `revision` to change `name`, `time_zone` (IANA; null follows the workspace's) or `preferences`. Merge the current preferences when changing a key. Appearance is `light`, `dark` or `system`; locale is one of the workspace's languages (on the catalogue's personal line); sounds is a boolean.
- Personal notices: `await tools.settings({ op: 'notifications', input })` sets the person's notice channel (`email` or `sms`) and whether approval requests, and an administrator's workspace alerts, reach them there. Email and mobile number change only on their account page, which verifies them.
- Workspace display name: administrators `tools.read` `sys_workspace`, then `tools.act` `sys_workspace.update` with `id`, `revision`, `set: { name }`.
- Members (admin): `tools.read` `sys_user`, then confirmed `tools.act` `sys_user.update` with `{ target: { id, revision }, set: { name?, email?, kind?, active?, admin?, team?, phone?, telegram?, slack?, discord? } }`. Updating `email` auto-sends verification (works when email is null); `email: null` cancels pending.
- Workspace settings: `tools.settings` for invitations (`inviteMany`, `revokeInvitation`, `resendInvitation`), `setSignup`, `set_agent`, `set_retention`, `set_access`. Interactive setup uses the listed connect form; check account state in the result. Resuming proves nothing.

The personal grant lends no other member's row. Spending limits, secrets, API keys and billing stay in Settings, set by the administrator. `sys_config` and credentials are never editable. Impersonation uses the member's authority and keeps the administrator in the audit. Workspace theme tokens belong to the authoring skill and the normal preview/merge flow.
