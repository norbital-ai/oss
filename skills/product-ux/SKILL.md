---
name: product-ux
agent: true
authoring: true
description: Plan, build or audit a screen or flow - what the person works on, page composition, forms, motion, layout stability, phone use and worst-case data.
---

Read `references/ui-standard.md` for composition and acceptance, `references/interaction-craft.md` for motion, gestures, layout shift, touch and overflow, and `mobile-native` for phone platform mechanics, touch targets, keyboards and auto-collapsing. Verify with `workspace-eval`.

## The work first

1. **The mental object.** Name what the person works on and build the screen on it. Design from this domain, never from another workspace renamed.
2. **No drudgery.** Name what the machine derives and the single decision the person makes. Prefer a few polished flows. Keep manual entry open when location, AI, a sync or a permission fails.
3. **One loop, one surface.** An app opens on the work, never on a page that describes the app. Keep a task's steps together in modes, panels or record tabs. Split a page or app only by cadence, audience, device or authority. Move rare rules to configuration.
4. **Real days.** Take bursts in bulk (paste, matrix, file, message). Show failures and approvals where people work, with the fix beside them.
5. **Evidence beside reading.** Show the source beside what was read from it, linked to its place. A record born from an upload shows the upload, its progress and the finished record in Create.

## Structure

6. **One home, one scope, one name.** Each field, figure and list sits in one tab, each setting at its narrowest scope, each concept under one plain word. No codes or internal terms, and no tab for one file.
7. **Primitives own their chrome.** Search, filters, sort, empty states, spacing, scroll and Save come from the shell, toolbar, section, field, map, grid or table. Never hand-roll one, or an interaction that `@norbital-ai/ui/behaviors` holds.
8. **Flat and compact.** Every horizontal band earns its height. Modes and light filters are inline toggles, never tabs.
9. **Linked selection.** Selecting in a list or in its map, model, schedule or chart focuses both. Clearing restores all. Opening stays explicit.
10. **Formal documents** are versioned templates, with their inputs on the record and a preview in place.
11. **Phone first.** Lead with identity, exception and one labelled verb. Keep rare actions one tap away, and give every drag, swipe and hover a tap and a keyboard route.
12. **The simplest layout wins.** Delete unused UI.
