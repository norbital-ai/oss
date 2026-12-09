---
name: product-ux
agent: true
authoring: true
description: How to design a workspace's apps, pages and records around the person's work.
---

Design around what the person works on and their loop, never around tables. Mechanics: `authoring-tenant-workspace` `references/app-structure.md`; review: `references/ui-standard.md`; grading: `workspace-eval`.

## The work first

1. **The mental object.** Name what the person works on (a map, roster, project, order, queue, thread, ledger) and build the page on it, whatever tables it reads. Design from this domain, never from another workspace renamed; a seed example is only an example.
2. **Machine before form.** People give intent and judgment. What the data can compute, order, match or sync, the workspace drafts for them to review and commit; never a New form to type it into.
3. **One loop, one surface.** Keep a task's steps together with modes, panels or a record's tabs. Split pages and apps only by cadence, audience, device or authority; rarely changed rules and catalogues go to configuration.
4. **Real days.** Take bursts in bulk (paste, matrix, file, message). Show failures and approvals where people already work, the fix beside them. Let people adjust a proposal before it commits, and repeat a stage when its inputs change.
5. **Evidence beside reading.** Show a source beside what was read from it, each value linked to its place. A record born from an upload is made by Create: upload, progress, finished record.

## Structure and names

6. **One home, one scope, one name.** Each field, figure and list sits in the one tab it serves, each setting at the narrowest scope where it varies, each concept under one plain word. No codes, enum values or internal terms; no tab for one file.
7. **Primitives own their chrome.** Native shells, toolbars, sections, fields, maps, grids and tables own titles, hints, search, filters, sort, empty states, spacing, scroll and Save. No parallel heading, duplicate footer, card inside a card, hand-made table or padding around a full-bleed view.
8. **One scroll per axis, flat navigation.** One `Table` or `Board` per view, tabs two deep at most, inline toggles for modes and light filters.
9. **Linked views share selection.** Selecting in a list or its map, model, schedule or chart focuses both; clearing restores the whole; opening the record stays explicit.
10. **Control fits data.** `Map`, `DateMatrix` or `Timeline` where place or time is the work; a variant switch on polymorphic records; pickers, never raw ids; compact multi-column forms, scalars first; sync internals hidden, routine codes automatic; charts only for decisions.
11. **Stable views, one path.** State, progress and one primary action in place (badges, `RunStatus`); nothing transient shifts the page; secondary forms open in sheets; each action has one control. Never hand-roll interaction primitives; compose `@norbital-ai/ui/behaviors`.
12. **Editable outputs.** A formal document is a versioned template, its inputs on the record, its preview in place.
13. **Simplest layout wins.** Check scroll, media, console, forms and narrow widths in every theme and language. Delete what nothing uses.
