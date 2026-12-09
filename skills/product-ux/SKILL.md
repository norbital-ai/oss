---
name: product-ux
agent: true
authoring: true
description: Domain-agnostic UX mental model for designing a workspace's apps, surfaces, human-vs-machine boundaries, bulk intake, exception flows, and record representations.
---

Design around the operator's mental object and work loop — never around database tables. Every concern has one home, every concept one name. Mechanics: `authoring-tenant-workspace` `references/app-structure.md`; review: `references/ui-standard.md`; grading: `workspace-eval`.

## 1. Mental model (answer before creating apps or pages)

1. **Mental object first.** Ask what the person actually works on when they open the app (a map, a roster grid, a project hub, an order, a queue, a thread stream, a ledger). Anchor the surface on *that* object, even when it reads and writes multiple tables underneath. Schema is storage, never navigation. Design from the domain's true mental object rather than cloning and renaming another domain's tables, and keep starter seed examples distinct from the workspace's own identity and flows.
2. **Human vs. machine boundary.** Separate every step into **intent & judgment** (human) vs. **mechanical math, optimization, matching, or syncing** (machine). If the system already has enough data to compute, sequence, balance, calculate, or sync an artifact (routes, payroll, schedules, takeoffs, aging, ERP/GPS facts), never give the human a manual `+ New` form to author it by hand — let an engine derive a draft and let the human supply high-level intent, review in place, and commit.
3. **Unite by loop; separate by cadence & authority.**
   - **Same loop → same surface.** Never force sidebar hopping mid-task. Keep context unbroken with **modes** (e.g. Live/Read vs. Edit/Stage), **domain lenses**, **inline panels** (proofs, exceptions, activity), or **entity hubs** (root list → child tabs inside `RecordShell`).
   - **Different cadence, persona, or authority → separate surface or app.** Move rarely-edited rules, catalogues, templates, and reference registers out of daily operational navigation (typically into Configuration/Settings when authority or cadence diverges). Give distinct audiences/devices (ops, admin, employee self-service, kiosk, public portal) separate apps with zero leaked chrome. Every sidebar page must justify itself as a distinct job or cadence, never a distinct table.
4. **Design for operational reality (batches, exceptions, closure).**
   - **Bulk before single:** Whenever inputs arrive in bursts (orders, stops, shifts, schedules, line items, pricing rows), support bulk entry (direct canvas input, paste, matrix fill, file sync, or messaging capture) before processing.
   - **Exceptions where people already look:** Surface failures, blocks, anomalies, and approvals inline on the working surface with direct recovery (resolve, approve, re-queue, override) rather than burying them in passive log tables.
   - **Causal order & inline closure:** Let users review and adjust generated proposals before committing downstream outputs, keep each stage repeatable when inputs change, and keep proof of completion / printable outputs inside the loop. When a record is born from an uploaded file or automated pipeline, let Create accept the upload, stream a live progression timeline while processing runs, and open the completed record on finish instead of forcing an empty draft → save → reopen → run loop.
   - **Evidence beside extraction:** Whenever a workspace extracts, verifies, or checks fields from source documents or media, show the source side by side with the extracted data and checks (with clickable page/bounding-box provenance and interactive tagging where applicable) as the record's primary surface — never bury verification behind a CRUD metadata tab.

## 2. Structure, names & composition

5. **One home per concern; one scope per setting.** Every field, figure, chart, and list sits in the one tab it serves (the record's own tab holds identity plus unclaimed fields). Place each setting at the narrowest scope where it varies (workspace, team, member, or record), never two. Never dedicate a tab to one file's upload or metadata — keep it inline where consumed.
6. **User language; one concept, one name.** Label every view, section, field, and action in plain words the user speaks — never bare codes, abbreviations, enum values, or internal terms. Explain domain terms in help or descriptions; never encode one fact in two fields.
7. **Primitives own their chrome.** Let native shells, toolbars, sections, fields, maps, matrices, and tables own titles, hints, search, filters, sort, empty states, spacing, scroll, and Save; never add parallel headings, duplicate footers, hand-rolled tables, or manual padding wrappers around full-bleed views.
8. **One scroll per axis; flat navigation.** At most one primary scrolling `Table` or `Board` per standalone list view, one scroll owner per axis, horizontal tabs capped at two levels (use collapsible sections inside a view and inline toggles for modes, lenses, or lightweight filters).
9. **Linked views share selection.** When a list pairs with a spatial or visual canvas (map, 3D model, schedule, chart), selecting in either focuses both; clearing restores the whole; opening the record stays explicit.
10. **Match control weight to data.** Use domain canvases (`Map`, `DateMatrix`, `Timeline`, custom viewers) where geometry or time is the work; give polymorphic records a top-level variant switch showing only relevant fields; replace raw ID lists with domain or visual pickers; hide system/sync internals; auto-allocate routine codes; use compact multi-column forms (scalars before wide inputs) and bounded charts for decisions.
11. **Stable views, one path, composable behaviors.** Surface state, progress, and one primary CTA in place (badges, inline `RunStatus`); never shift layout with transient blocks (open secondary forms in sheets); give each action one control per view; compose custom widgets from `@norbital-ai/ui/behaviors`.
12. **Previewable, customizable outputs.** Capture required inputs on owning records, keep formal external layouts as versioned editable templates rather than hardcoded exports, and provide in-app preview with direct template revision.
13. **Simplest layout wins.** Use real assets with alt text and verify layout, scroll, media, console, real form-default submissions, and narrow-drawer split grids across widths and themes. Delete unused models, components, policies, assets, and i18n keys — leave zero legacy or stale paths behind.
