---
name: workspace-eval
agent: true
authoring: true
description: How to grade and audit a workspace against its brief, UI standard and interaction craft before merge.
---

1. Compare the brief with the running revision, source and tests. Identify the core rule behind each task. Require pure deterministic kernels with seeded `it.prop` invariants, `TestWorkspace` wiring across allowed and refused cases, a reversible-fault sensitivity check, and populated-row tests for every migration `-- step data:` backfill.
2. For every requirement, name the page, section, model or automation that serves it and the evidence that it works. A surface with no requirement is a finding.
3. Ask what could be deleted or inlined: a model that only arranges a screen, a page that repeats another, a section that could be a field. Run the five `product-ux` tests; each yes is a finding:
   - **Table mirror:** does a page or tab exist because a table does, not for a job, cadence or audience of its own?
   - **Mechanical drudgery:** does a person compute, order, match, copy or type what the data already decides?
   - **Broken loop:** does one normal task, from intake to proof, hop between pages?
   - **Happy path only:** would thirty items at once, one failing midway, or unavailable GPS/AI/sync leave the person stuck or unaware?
   - **Residue:** is anything left of another domain, an older design, workaround comments or a seed example? Is a source out of sight of what was read from it?
4. Check closed-system boundaries (`product-ux`, `data-modelling`, `authoring-tenant-workspace` `references/model-boundaries.md`): each field, figure and list in one tab; no fact stored twice or at two scopes; server-derived fields excluded from client `create`/`update` `fields`; edits, deletes, backdates and retries converge from canonical rows; no label a user must decode.
5. Check automation and sync boundaries (`integration-sync`, `authoring-tenant-workspace` `references/automations-and-effects.md`): external systems of record sync via `+<sync>.sync.ts`, and everything else reads local models. Findings: a sync without `local_unchanged`, idle-tick queries, full scans or empty upstream reads; polling crons or local sweeps missing `rest`; batch loops without per-item `Effect.result` isolation; `mode: 'multi'` infer calls without `tools`, `initial`, `files` or `rules`; an external read neither user-triggered nor point-in-time.
6. Check screens: clean scroll, working media, clean console, uniform primitives. Findings: scalar fields stacked in one column or card/fixed grid instead of `<Grid minimum="compact">` (narrow `<Split>` inspector aside); `<Stack><Label>` for `<FieldControl>`; paired `<TimeInput>`s for `<TimeRangeInput>`; modal around inline structure; bespoke card instead of `<StructuredData>` or `+renderer.svelte`; dirty toggled/cleared fields; any hand-rolled UI behavior `@norbital-ai/ui` or `@norbital-ai/ui/behaviors` covers (keys, outside clicks, focus traps, drag, resize, sliders, toggles, menus, trees, paging, tokens, dropzones, inline edits, clipboard, storage, debounce).
7. Repeat the task on phone and desktop using `product-ux` → `references/ui-standard.md` and `references/interaction-craft.md`. Record viewport, pointer, theme and observed outcome. Check shared left edges, doubled gutters, nested input frames, jumping rows, orphaned fields, copy clutter, keyboard traps, hidden touch actions, overlapping targets, obscured controls, motion restraint (no `transition-all`, `ease-in`, `scale(0)` or keyboard-action animation), mid-flight interruption, layout shifts and worst-case overflow. Delay, fail and dismiss feedback while working elsewhere. Check time to usable content, stable positions, selection and drafts. Mark unrun checks as unverified.
8. Score requirement fit, simplicity, data shape, UI and verification from 0 to 4. Verdict: pass only when every requirement is traced and every finding is fixed or explicitly accepted by the person.
