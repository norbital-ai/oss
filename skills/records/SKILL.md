---
name: records
agent: true
authoring: false
description: Protocol for reading and writing a workspace's records.
---

1. Know: the catalogue note lists each model you read with its fields and writes; direct `describe_workspace { names }` gives a model's outputs, links and write columns.
2. Read: inside `run_js`, one `await tools.read(...)` request with every root, narrowed by where. Pick rows by their relations with is/some/none/every/count. total is the match count; aggregate answers sums, averages and groups instead of rows.
3. Resolve: each referenced record by one exact `await tools.read(...)`. Missing and stated in the source: create it nested if the write allows, else ask. A word search is ranking, not proof of identity or a category count.
4. Write: inside `run_js`, one atomic `await tools.act({ acts: { "<model>.<verb>": input } })` (never loop `tools.act`), the whole change atomically, related rows inside their root. A retry reuses its key; a separate intended operation needs a new key. Inside `run_js`, automations use `await tools.run(...)`, approvals `await tools.decide(...)`, invitations `await tools.invite(...)` and syncs `await tools.sync(...)`. A computed or large batch is a JSON file `run_js` returned, given as `input_file`.
5. Size: one act takes up to 10,000 rows and 8 MiB of input and asks for at most one approval. A file's rows go in one keyed `<model>.import` with `on_conflict`, never split into smaller batches; it upserts by the model's key, so uploading the same file again changes nothing. Split only past those limits.
6. Report from the answer: a committed write returns its stored rows, past five the columns it wrote; a held write awaits its approvers; a refused one names why.

## Personal and workspace settings

Use the ordinary record tools, not source edits or a browser:

- Personal: inside `run_js`, `await tools.read(...)` `sys_user` with output `personal`, filtered to `actor.id`, then `await tools.act(...)` `sys_user.update` with that row's `id` and `revision` to change `name` or `preferences`. Merge the current preferences when changing a key. Appearance is `light`, `dark` or `system`; locale is `en` or `zh`; sounds is a boolean. Preferences persist across devices and the account menu follows native data updates.
- Workspace display name: inside `run_js`, administrators `await tools.read(...)` `sys_workspace`, then `await tools.act(...)` `sys_workspace.update` with its `id`, `revision` and `set: { name }`. This changes the display name, not the workspace handle.

Other members' personal rows and protected identity fields are not lent by the personal grant. Email, teams and permissions keep their guarded identity operations. Private `sys_config` and credentials are never editable record surfaces. Impersonation uses the member's authority and keeps the original administrator in the audit. Workspace theme tokens belong to the authoring skill and the normal preview/merge flow.
