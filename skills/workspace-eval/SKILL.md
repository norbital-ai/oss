---
name: workspace-eval
agent: true
authoring: true
description: Grade a finished workspace change against its brief before the merge - requirements, design, sync and automation boundaries, screens on phone and desktop.
---

1. Compare the brief with the running revision and the source. The proofs of `formal-verification` pass on this head, the broken-rule check included.
2. For every requirement name the page, section, model or automation that serves it, and the evidence that it works. A surface with no requirement is a finding.
3. Ask what could be deleted or inlined. Each yes is a finding:
   - **Table mirror:** does a page or tab exist because a table does, not for a job, cadence or audience of its own?
   - **Drudgery:** does a person compute, order, match, copy or type what the data already decides?
   - **Broken loop:** does one normal task, from intake to proof, hop between pages?
   - **Happy path only:** would thirty items at once, one failing midway, or location, AI or a sync being unavailable leave the person stuck or unaware?
   - **Residue:** is anything left of another domain, an older design, a workaround or a seed example? Is a source out of sight of what was read from it?
4. Check the data (`data-modelling`): one home for each field, figure and list; no fact stored twice or at two scopes; derived fields out of client input; edits, deletes, backdates and retries converge; no label a person must decode.
5. Check the boundaries (`integration-sync`, `authoring-tenant-workspace` → `references/automations-and-effects.md`). Findings: an outside read, other than in a sync, that no person started and that is not taken at one moment, a local read on a quiet tick, a full scan, a polling cron, a workspace sweep without `rest`, a batch in which one failure aborts the others, an inference that runs in `multi` mode for no reason.
6. Check the screens on phone and desktop against `product-ux` with `references/ui-standard.md`, `references/interaction-craft.md` and `mobile-native`. Findings: awkward text wrapping where container auto-collapse fits, cramped fixed widths or `collapse="none"` grids on phones, hover-only `title=` or `group-hover` actions/errors without touch access, sub-44px crowded touch targets, missing mobile keyboard attributes or iOS-blocked signed/decimal entry, fields stacked where a compact grid fits, a labelled control outside a `Form` without `FieldControl`, a modal around inline structure, a bespoke card for what `StructuredData` shows, a cleared field that stays dirty, and any hand-rolled UI behavior that `@norbital-ai/ui` or `@norbital-ai/ui/behaviors` covers.
7. Open every policy that reaches a screen with **Preview as policy** (Organization → Policies). Each view shows purposeful content, never a hollow stub.
8. Record route, state, viewport, pointer, policy, theme and outcome. Mark a check you did not run as unverified.
9. Score requirement fit, simplicity, data shape, screens and verification from 0 to 4. Pass only when every requirement is traced and every finding is fixed or accepted by the person.
