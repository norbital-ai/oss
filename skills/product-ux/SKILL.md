---
name: product-ux
agent: true
authoring: true
description: Plan, build and audit UI flows, interaction craft, motion, layout stability, mobile-native feel and worst-case resilience on phone and desktop.
---

Read `references/ui-standard.md` (composition, acceptance) and `references/interaction-craft.md` (motion, gestures, perf, layout shift, mobile, worst-case audit). Verify with `workspace-eval`.

## The work first

1. **The mental object.** Name what the person works on (map, roster, project, order, queue, thread, ledger) and build on it. Design from this domain, never another workspace renamed.
2. **Experience first, zero drudgery.** Name what the machine derives and the single decision the person makes. Ship fewer polished flows over sprawl. Keep manual entry open; degrade gracefully when GPS, AI, sync or permissions fail. Separate loading, denied, empty and unavailable states; after refusal preserve draft, focus and next action.
3. **One loop, one surface.** Keep a task's steps together via modes, panels or record tabs. Split pages/apps only by cadence, audience, device or authority; move rare rules to configuration.
4. **Real days.** Handle bursts in bulk (paste, matrix, file, message). Show failures and approvals where people work, fix beside them.
5. **Evidence beside reading.** Show source beside extracted values, linked to its place. A record born from upload uses Create: upload, progress, finished record.

## Structure and names

6. **One home, one scope, one name.** Each field, figure and list sits in one tab, each setting at its narrowest scope, each concept under one plain word. No codes or internal terms; no tab for one file.
7. **Primitives own chrome, compacted vertically.** Native shells, toolbars, sections, fields, maps, grids and tables own chrome, search, filters, sort, empty states, spacing, scroll and Save. Compact vertically into 3 rows: Row 1 is one non-wrapping `ViewToolbar` (`Title` + `(i) 🔍 🎛️ ⚡` left, auto-compacting `<ScopeBar>` `trailing` + CTA right); Row 2 is the KPI strip via `summary`; Row 3 is the data surface. Never stack a separate scope bar above KPIs above a sparse toolbar, and avoid parallel headings, nested cards, holes or hand-made tables.
8. **One scroll per axis, flat nav.** One `Table` or `Board` per view, tabs two deep max, inline toggles for modes and light filters.
9. **Linked selection.** Selecting in a list or its map, model, schedule or chart focuses both; clearing restores all; opening stays explicit.
10. **Control fits data.** `Map`, `DateMatrix` or `Timeline` for place/time; pickers, never raw ids; compact multi-column forms, scalars first; charts only for decisions.
11. **Stable, restrained, interruptible UI.** Keep progress on its action without layout shift; let unrelated work continue. No animation on keyboard or 100+/day actions, no `transition-all`, `ease-in` or `scale(0)`, UI motion <300ms and interruptible. Never hand-roll interaction primitives, compose `@norbital-ai/ui/behaviors`.
12. **Editable outputs.** Formal documents are versioned templates, inputs on the record, preview in place.
13. **Simplest layout wins.** Check scroll, media, console, forms, worst-case values and narrow widths across themes and languages. Delete unused UI.
14. **Phone first.** Lead with identity, exception and one labelled verb. Group standalone fields at top; keep rare actions one tap away; preserve drafts and selection.
15. **Kit defaults.** Preserve compact touch targets, capability-gated hover, iOS-only 16px inputs, safe areas and tap/keyboard paths for drag and hover.
16. **Hierarchy.** Use typography tokens, tabular figures for numbers and monospace for code. Keep help with its field, one primary action and wrapping footer links. Test errors, long translations, keyboard focus and touch at narrow widths.
