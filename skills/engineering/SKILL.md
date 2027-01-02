---
name: engineering
agent: true
authoring: true
description: Write, change or remove workspace code - one owner per rule, Effect bodies, root-cause fixes, work that must survive a restart, safe deletion.
---

1. For a screen read `product-ux` with `references/ui-standard.md`, `references/interaction-craft.md` and `mobile-native` before writing, and verify with `workspace-eval`. Never guess an API that a type answers.
2. Subtract before adding: delete dead code, merge overlapping responsibilities, then build. When feedback says the result is wrong, remove or merge first.
3. Fit a new requirement as if the design had held it from the start: reshape the model, page or rule that owns it, and add nothing beside it.
4. When a query, field or automation changes, move every caller in the same change and delete the old one.
5. Keep one owner per fact. Put rules where `formal-verification` says and prove them as it says. Compose interactions from `@norbital-ai/ui/behaviors`.
6. Write Effect code: bodies are `function*` and `yield*` their `ctx` Effects; helpers return Effects with typed failures. No Promise wrappers, and no `try/catch` around `yield*`. In a batch, isolate each item's failure with `Effect.result`.
7. Keep values in the form the platform gives them. Parse external input once at the boundary and trust types inside. Never cast a type away, fabricate partial data or hide a fault behind a fallback.
8. Trace a failure to its root cause and fix the pattern everywhere it occurs. When two fixes fail the same check, write down the assumption they share and test it before a third.
9. Keep a comment only for an external constraint or an invariant that types cannot express. Remove mock, seed and other-domain residue.

## Long-running or destructive changes

10. Use the platform's tracked runs when completion must survive leaving the view or a restart. Keep authorization and confirmation. Tell acceptance from completion, make retries idempotent from current state, and reconcile an unknown result before retrying. Test interruption and repeated submission on isolated data.
11. For a removal, tell recoverable deletion from permanent erasure. Trace ownership across records, source, files, incomplete uploads, retained copies, running work and caches. Respect retention and permission. Retire stale readers and writers before removing data. A reused name never inherits the previous identity's access or state.
12. Keep shared resources while another owner depends on them. Check for other owners in the same step that removes the resource, so that none can take it up in between, and confirm afterwards that the other owner still works. Keep enough state to retry a partial failure without repeating completed effects. Verify each affected store independently: a vanished row alone does not prove erasure.
