---
name: engineering
agent: true
authoring: true
description: General engineering practice for a workspace change.
---

1. For UI work use `product-ux` with `references/ui-standard.md` and `references/interaction-craft.md` before implementation, then verify with `workspace-eval`. Read the source and the authoring primer before writing; a contract card or reference only for what the primer leaves open. Do not guess an API when a type answers it.
2. Keep one owner per fact. Reuse interaction primitives from `@norbital-ai/ui/behaviors` and verify their signatures against the generated behaviors.md contract. Add abstractions only to remove repeated decisions or isolate a real boundary.
3. Write Effect code: bodies are function* and yield* their ctx Effects; helpers return Effects with typed failures; no Promise wrappers.
4. src/lib/<domain>/ holds reusable services. Logic a server body and a page both need lives there once and both import it. No lone file: a helper with one caller stays beside that caller.
5. Keep values in the form the platform already gives them; decode at the boundary once. Do not erase types or fabricate partial data.
6. Use authoring-test-suites to test the workspace rule. Fuzz inputs around its boundary and show the test detects a broken rule. Include both sides of a permission boundary.
7. Follow the fuselage-primer verification loop on the current head. Exercise interactive changes in preview and name uncovered paths.
8. When feedback says the result is wrong, remove or merge before adding. A larger diff is not progress.

## Long-running or destructive changes

9. Match execution to the required lifetime. Use the platform’s tracked work mechanism when completion must survive leaving the view or a restart. Preserve authorization and confirmation. Distinguish acceptance from completion and reconcile an unknown result before retrying. Test interruption and repeated submission against isolated data.
10. For removal, distinguish recoverable deletion from permanent erasure. Trace ownership across durable records, source, files, incomplete uploads, retained copies, running work and caches where applicable. Respect retention and permission boundaries. Retire stale readers and writers before removing data. A reused name must never inherit the previous identity’s access or state.
11. Keep shared resources while other owners depend on them. Check references safely against concurrent publication. Preserve enough state to retry partial failures without repeating completed effects. Verify each affected store independently and confirm another owner still works. State what was tested locally, observed live or remains unknown. A vanished row alone cannot establish erasure.
