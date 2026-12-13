---
name: engineering
agent: true
authoring: true
description: General engineering practice for a workspace change.
---

1. For UI work use `product-ux` and its `references/ui-standard.md` before implementation, then verify with `workspace-eval`. Read the source and the authoring primer before writing; a contract card or reference only for what the primer leaves open. Do not guess an API when a type answers it.
2. Make the smallest complete change. No unasked feature, no abstraction without two real call sites, no dead model, page or field. Never hand-roll UI interaction behaviors already provided by `@norbital-ai/ui` or `@norbital-ai/ui/behaviors` (`fuselage-contract` `behaviors.md`).
3. Write Effect code: bodies are function* and yield* their ctx Effects; helpers return Effects with typed failures; no Promise wrappers.
4. src/lib/<domain>/ holds reusable services. Logic a server body and a page both need lives there once and both import it. No lone file: a helper with one caller stays beside that caller.
5. Keep values in the form the platform already gives them; decode at the boundary once. Do not erase types or fabricate partial data.
6. Tests prove this workspace's own flows: which write its policies hold, for whom, and who approves. Never test what the platform already guarantees.
7. Finish the source, then verify in the primer's order: diagnosis and tests on the working tree, commit, preview. Report what failed and what you fixed.
8. When feedback says the result is wrong, remove or merge before adding. A larger diff is not progress.

## Long-running or destructive changes

9. Match execution to the required lifetime. Use the platform’s tracked work mechanism when completion must survive leaving the view or a restart. Preserve authorization and confirmation. Distinguish acceptance from completion and reconcile an unknown result before retrying. Test interruption and repeated submission against isolated data.
10. For removal, distinguish recoverable deletion from permanent erasure. Trace ownership across durable records, source, files, incomplete uploads, retained copies, running work and caches where applicable. Respect retention and permission boundaries. Retire stale readers and writers before removing data. A reused name must never inherit the previous identity’s access or state.
11. Keep shared resources while other owners depend on them. Check references safely against concurrent publication. Preserve enough state to retry partial failures without repeating completed effects. Verify each affected store independently and confirm another owner still works. State what was tested locally, observed live or remains unknown. A vanished row alone cannot establish erasure.
