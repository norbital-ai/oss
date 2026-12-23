---
name: product-ux
agent: true
authoring: true
description: Plan, build and audit UI flows, interaction craft, motion, layout stability, mobile-native feel and worst-case resilience on phone and desktop.
---

Read `references/ui-standard.md` (composition, acceptance) and `references/interaction-craft.md` (motion, gestures, perf, layout shift, mobile, worst-case audit). Verify with `workspace-eval`.

## The work first

1. **The mental object.** Name what the person works on (map, roster, project, order, queue, thread, ledger) and build the page on it, whatever tables it reads. Design from this domain, never another workspace renamed; a seed example is only an example.
2. **Reduce work.** Derive what evidence supports; show what can be reviewed or corrected; keep missing-fact entry accessible. Pick form, direct manipulation or import by task. Test narrow widths and keyboard. Distinguish similar options, keep units/dates, separate loading, denied, empty and unavailable states. After refusal preserve draft, focus and next action; scope late results to their selection.
3. **One loop, one surface.** Keep a task's steps together via modes, panels or record tabs. Split pages and apps only by cadence, audience, device or authority; put rarely changed rules and catalogues in configuration.
4. **Real days.** Handle bursts in bulk (paste, matrix, file, message). Show failures and approvals where people work, fix beside them. Let people adjust proposals before commit and repeat a stage when inputs change.
5. **Evidence beside reading.** Show source beside extracted values, linked to its place. A record born from upload uses Create: upload, progress, finished record.

## Structure and names

6. **One home, one scope, one name.** Each field, figure and list sits in one tab, each setting at its narrowest scope, each concept under one plain word. No codes, enums or internal terms; no tab for one file.
7. **Primitives own chrome.** Native shells, toolbars, sections, fields, maps, grids and tables own titles, hints, search, filters, sort, empty states, spacing, scroll and Save. No parallel heading, duplicate footer, nested card, hand-made table or outer padding on full-bleed views.
8. **One scroll per axis, flat nav.** One `Table` or `Board` per view, tabs two deep max, inline toggles for modes and light filters.
9. **Linked selection.** Selecting in a list or its map, model, schedule or chart focuses both; clearing restores all; opening the record stays explicit.
10. **Control fits data.** `Map`, `DateMatrix` or `Timeline` for place/time; variant switch on polymorphic records; pickers, never raw ids; compact multi-column forms, scalars first; sync internals hidden, codes automatic; charts only for decisions.
11. **Stable, restrained, interruptible UI.** Keep progress on its action without shifting width or layout; let unrelated work continue; one dismissible result without moving content. No animation on keyboard/100+/day actions, no `transition-all`, `ease-in` or `scale(0)`, UI motion <300ms and interruptible. Never hand-roll interaction primitives — compose `@norbital-ai/ui/behaviors`.
12. **Editable outputs.** Formal documents are versioned templates, inputs on the record, preview in place.
13. **Simplest layout wins.** Check scroll, media, console, forms, worst-case values and narrow widths in every theme and language. Delete unused UI.
14. **Phone first.** Lead with identity, exception and one labelled verb. Group standalone fields at top; keep rare actions one tap away; preserve drafts and selection.
15. **Kit defaults.** Let the kit adapt. Preserve compact touch targets, capability-gated hover, iOS-only 16px inputs, safe areas and tap/keyboard paths for drag and hover.
16. **Hierarchy.** Use typography tokens, tabular figures for comparable/updating data and monospace for code. Keep help with its field, one primary action and wrapping footer links. Test errors, long translations, keyboard focus and touch at narrow widths.
