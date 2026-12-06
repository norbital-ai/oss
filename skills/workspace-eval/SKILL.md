---
name: workspace-eval
agent: true
authoring: true
description: How to grade a workspace against its brief before merge.
---

1. Read the brief, the design note, the source, the preview report and the tests. The question is requirement fit, not taste.
2. For every requirement, name the page, section, model or automation that serves it and the evidence that it works. A surface with no requirement is a finding.
3. Ask what could be deleted or inlined. A model that only arranges a screen, a page that repeats another page, a section that could be a field: each is a finding with the requirement it fails to justify.
4. Check every concern has one home (`product-ux`, `model-boundaries.md`): each field, figure and list in one tab, the one its concern owns; no fact stored twice or at two scopes; no label a user would have to decode. Each repeat or unexplained term is a finding.
5. Check the integration and timing boundaries (`integration-sync`, `automations-and-effects.md`): external systems of record must sync into local models via `+<sync>.sync.ts` (incremental cursors/fingerprints, skipping empty upstream windows, 0 local `ctx.query` calls on idle even with `waiting`/`attention` state, and `aggregate` watermarks + narrow `in`-scoped reads on `!local_unchanged` ticks) while pages, reports, automations and agents read local models only. Flag any sync that omits `local_unchanged`, scans full local tables on idle/`!local_unchanged` ticks, or sends empty-window upstream scans; flag any background polling outside `+<sync>.sync.ts` / `src/integration/` (including polling crons like `*/5 * * * *` watching local deadlines — those must use declarative time triggers `{ model, at, ... }`, filtered write triggers `{ model, changed?, where?, enters? }`, or `ctx.schedule`), and any direct external read not justified by an explicit user opt-out or point-in-time sufficiency (no need for a continuous full mirror — fetched live only when the current view opens or when a report/agent runs and snapshots it).
6. Check the UI & behavior evidence: every page scrolls cleanly, native shell/forms/primitives are used, representations exist for record views, artwork loads, no console errors. Flag any hand-rolled UI behavior that `@norbital-ai/ui` or `@norbital-ai/ui/behaviors` already covers (raw arrow/Escape/outside-click handlers, focus traps, drag/resize/reorder, sliders, radio/switch/toggle/tab/menu/tree/grid/pagination/token/dropzone/inline-edit/clipboard/stick-to-bottom/`localStorage`/`setTimeout`-debounce).
7. Score requirement fit, simplicity, data shape, UI and verification from 0 to 4. Verdict: pass only when every requirement is traced and every finding is fixed or explicitly accepted by the person.
