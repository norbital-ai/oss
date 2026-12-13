---
name: product-ux
agent: true
authoring: true
description: Plan and review UI flows for workspace pages, records and components on phone and desktop.
---

Read this skill’s `references/ui-standard.md` before UI work. Use `workspace-eval` to verify the flow.

## The work first

1. **The mental object.** Name what the person works on (a map, roster, project, order, queue, thread, ledger) and build the page on it, whatever tables it reads. Design from this domain, never from another workspace renamed; a seed example is only an example.
2. **Reduce work.** Derive what the evidence supports and show what can be reviewed or corrected. Keep an accessible way to supply missing facts. Choose a form, direct manipulation, import or another interaction according to the task. Test the task at a narrow width and with a keyboard. Give similar options distinct visible names, preserve units and dates, and separate loading, missing access, empty results and unavailable data. After a refusal preserve the draft, focus and next valid action. A delayed result belongs to its original selection.
3. **One loop, one surface.** Keep a task's steps together with modes, panels or a record's tabs. Split pages and apps only by cadence, audience, device or authority; rarely changed rules and catalogues go to configuration.
4. **Real days.** Take bursts in bulk (paste, matrix, file, message). Show failures and approvals where people already work, the fix beside them. Let people adjust a proposal before it commits, and repeat a stage when its inputs change.
5. **Evidence beside reading.** Show a source beside what was read from it, each value linked to its place. A record born from an upload is made by Create: upload, progress, finished record.

## Structure and names

6. **One home, one scope, one name.** Each field, figure and list sits in the one tab it serves, each setting at the narrowest scope where it varies, each concept under one plain word. No codes, enum values or internal terms; no tab for one file.
7. **Primitives own their chrome.** Native shells, toolbars, sections, fields, maps, grids and tables own titles, hints, search, filters, sort, empty states, spacing, scroll and Save. No parallel heading, duplicate footer, card inside a card, hand-made table or padding around a full-bleed view.
8. **One scroll per axis, flat navigation.** One `Table` or `Board` per view, tabs two deep at most, inline toggles for modes and light filters.
9. **Linked views share selection.** Selecting in a list or its map, model, schedule or chart focuses both; clearing restores the whole; opening the record stays explicit.
10. **Control fits data.** `Map`, `DateMatrix` or `Timeline` where place or time is the work; a variant switch on polymorphic records; pickers, never raw ids; compact multi-column forms, scalars first; sync internals hidden, routine codes automatic; charts only for decisions.
11. **Stable views.** Keep progress with its action. Let unrelated work continue. Use one dismissible result without moving content. Never hand-roll interaction primitives. Compose `@norbital-ai/ui/behaviors`.
12. **Editable outputs.** A formal document is a versioned template, its inputs on the record, its preview in place.
13. **Simplest layout wins.** Check scroll, media, console, forms and narrow widths in every theme and language. Delete what nothing uses.
14. **Phone first.** Lead with identity, exception and one labelled verb. Group standalone fields at the top. Keep rare actions one tap away. Preserve drafts and selection.
15. **Kit defaults.** Let the kit adapt to available space. Preserve touch targets and visible tap and keyboard paths for drag and hover.
16. **Hierarchy.** Use shared typography tokens. Reserve tabular figures for comparable data and monospace for literal code. Keep help with its field, one primary action, and secondary links in a wrapping footer. Test errors, long translations, keyboard focus and touch at narrow widths.
