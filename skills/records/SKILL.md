---
name: records
agent: true
authoring: false
description: Protocol for reading and writing a workspace's records.
---

1. Know: the catalogue note lists each model you read with its fields and writes; direct `describe_workspace { names }` gives a model's outputs, links and write columns.
2. Read: inside `run_js`, one `await tools.read(...)` request with every root, narrowed by where. Pick rows by their relations with is/some/none/every/count. total is the match count; aggregate answers sums, averages and groups instead of rows.
3. Recheck identities, ownership and revision before applying a change. Batch exact identifiers with in. Treat search matches and prior activity as leads. Resolve ambiguity before linking. Preserve unrelated fields and follow approval to a verified result.
4. Write: inside `run_js`, one atomic `await tools.act({ acts: { "<model>.<verb>": input } })` (never loop `tools.act`), the whole change atomically, related rows inside their root. A retry reuses its key; a separate intended operation needs a new key. Inside `run_js`, automations use `await tools.run(...)`, approvals `await tools.decide(...)`, settings and invitations `await tools.settings(...)` and syncs `await tools.sync(...)`. A computed or large batch is a JSON file `run_js` returned, given as `input_file`.
5. Keep each atomic group within 10,000 rows and 8 MiB. For keyed imports choose `keep` to preserve matches, `refuse` to stop on conflict, or `update` for authoritative fields. Replaying an old file can overwrite a newer edit. Compare revisions first. Reconcile an unknown result before resending. Split independent groups only when needed.
6. Report from the answer: a committed write returns its stored rows, past five the columns it wrote; a held write awaits its approvers; a refused one names why.

## Personal and workspace settings

Use the native tools.

- Personal: inside `run_js`, `await tools.read(...)` `sys_user` with output `personal`, filtered to `actor.id`, then `await tools.act(...)` `sys_user.update` with that row's `id` and `revision` to change `name`, `time_zone` (IANA; null follows the workspace's) or `preferences`. Merge the current preferences when changing a key. Appearance is `light`, `dark` or `system`; locale is one of the workspace's languages (the catalogue's personal line lists them); sounds is a boolean. Preferences persist across devices and the account menu follows native data updates.
- Personal notices: `await tools.settings({ op: 'notifications', input })` sets the person's notice channel (`email` or `sms`) and whether approval requests, and an administrator's workspace alerts, reach them there, at once. Email and mobile number change only on their account page, which verifies them.
- Workspace display name: inside `run_js`, administrators `await tools.read(...)` `sys_workspace`, then `await tools.act(...)` `sys_workspace.update` with its `id`, `revision` and `set: { name }`. This changes the display name, not the workspace handle.
- Workspace members (administrators): inside `run_js`, `await tools.read(...)` `sys_user`, then `await tools.act(...)` `sys_user.update` with `{ target: { id, revision }, set: { name?, email?, kind?, active?, admin?, team?, phone?, telegram?, slack?, discord? } }` (confirmed on a card). Updating `email` automatically sends a verification link to the new address and updates the member's email once confirmed (works for email-less members too); `email: null` cancels a pending change.
- Workspace settings follow the live system catalogue. Use `await tools.settings(...)` for invitations (`inviteMany`, `revokeInvitation`, `resendInvitation`), sign-up (`setSignup`), Assistant (`set_agent`) and retention (`set_retention`). For interactive setup, offer its connect card with the declared setup key and required record. A return to chat proves no change. Re-read state before reporting success.

Other members' personal rows and protected identity fields are not lent by the personal grant. Spending limits, secrets, API keys and billing stay in Settings, set by the administrator. Private `sys_config` and credentials are never editable record surfaces. Impersonation uses the member's authority and keeps the original administrator in the audit. Workspace theme tokens belong to the authoring skill and the normal preview/merge flow.
