---
name: workspace-eval
agent: true
authoring: true
description: How to grade a workspace against its brief before merge.
---

1. Read the brief, the design note, the source, the preview report and the tests. The question is requirement fit, not taste.
2. For every requirement, name the page, section, model or automation that serves it and the evidence that it works. A surface with no requirement is a finding.
3. Ask what could be deleted or inlined: a model that only arranges a screen, a page that repeats another, a section that could be a field. Then run the five tests of `product-ux`; each yes is a finding:
   - **Table mirror:** does a page or tab exist because a table does, not for a job, cadence or audience of its own?
   - **Mechanical drudgery:** does a person compute, order, match, copy or type what the data already decides?
   - **Broken loop:** does one normal task, from intake to proof, hop between pages?
   - **Happy path only:** would thirty items at once, or one failing midway, leave the person stuck or unaware?
   - **Residue:** is anything left of another domain, an older design or a seed example? Is a source out of sight of what was read from it?
4. Check every concern has one home (`product-ux`, `authoring-tenant-workspace` `references/model-boundaries.md`): each field, figure and list in one tab, the one its concern owns; no fact stored twice or at two scopes; no label a user would have to decode. Each repeat or unexplained term is a finding.
5. Check the boundaries (`integration-sync`, `authoring-tenant-workspace` `references/automations-and-effects.md`): a system of record syncs into models through `+<sync>.sync.ts`, and everything else reads the models. Findings: a sync without `local_unchanged`, or one that queries on an idle tick, scans a full table or reads an empty upstream window; polling anywhere else, crons watching deadlines included (a time trigger, a filtered write trigger or `ctx.schedule` serves those); an external read neither the person's choice nor enough at one point in time.
6. Check the screens: every page scrolls cleanly, artwork loads, the console is clean, and native shells, forms, representations and primitives look alike across the workspace. Findings: scalar fields stacked in one column, or in a `card`, `panel` or fixed grid, where `<Grid minimum="compact">` belongs (a narrow `<Split>` inspector aside); `<Stack><Label>` for `<FieldControl>`; paired `<TimeInput>`s for `<TimeRangeInput>`; a modal around an inline structure; a bespoke card where `<StructuredData>` or a `+renderer.svelte` of primitives belongs; a toggled or cleared field left dirty; any hand-rolled UI behavior `@norbital-ai/ui` or `@norbital-ai/ui/behaviors` covers (keys, outside clicks, focus traps, drag, resize, sliders, toggles, menus, trees, paging, tokens, dropzones, inline edits, clipboard, storage, debounce).
7. Repeat the main task at phone and desktop widths using the acceptance checks in `product-ux` → `references/ui-standard.md`. Record viewport, pointer, theme and observed outcome. Check the left edges of headers, tabs, fields and footers. Flag doubled gutters, controls drawn inside another input frame, rows that jump while editing, keyboard traps, orphaned fields between sections, redundant copy buttons, hidden touch actions, overlapping hit areas, a stranded primary button, input zoom, an obscured Save, unreadable counts or lost selection. Mark checks you could not run as unverified.
8. Score requirement fit, simplicity, data shape, UI and verification from 0 to 4. Verdict: pass only when every requirement is traced and every finding is fixed or explicitly accepted by the person.
