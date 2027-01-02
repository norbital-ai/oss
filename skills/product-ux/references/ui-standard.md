# UI standard

For new and changed screens, and for every screen that shares what changed. Choose by the task, the space and the input. Mechanics are in `authoring-tenant-workspace`: toolbar, tabs, record hub, forms, tables and reports in `references/app-structure.md`, scroll and spacing in `references/layout-and-scrolling.md`, text roles in `references/typography.md`.

## Follow one task

1. Identify the actor, the decision, the record or selection, and what success looks like. Follow entry → evidence → action → feedback → return. Keep the search, scroll position, selection and draft on the way back.
2. Choose the smallest surface: a table to compare rows, a board to move work through stages, a calendar, map or timeline for time and place, a matrix to edit repeated values. Keep the task together when the view changes. A new route needs a job or audience of its own.
3. Design the failure path with the success. Explain a disabled action. Tell no records from no matches and from no access, and offer the recovery for each. A pending approval shows who acts next. A failed save keeps the edit and takes focus to the error.
4. Use the kit's defaults. Remove a local override before adding one, and report a defect of the kit with a case that reproduces it. A change to how a screen looks leaves its rules, writes and policies as they are.

## Compose the page

1. Structure by the person's work, in causal order, never by tables or modules. A record's own tab holds its identity, and a derived figure sits with its concern.
2. Write labels of two to four words in the person's words: no abbreviation, code, enum value or repeated parent name. Explanations, citations and amounts go in the description or help.
3. Give a page a title of one to three words, never the workspace's name, and a description of one sentence of at most 90 characters. Put no live information in either.
4. Give every input a visible label, never a placeholder alone. Use the kit's pickers (`check/raw-select`), inputs (`check/raw-input`) and `<Button>`, leave their size alone (`check/self-sized-control`) and keep `size="lg"` off a row of controls, so controls on one row share one height.
5. Offer one control for each action in a view and at most one `Button variant="brand"`. Keep secondary forms in a sheet.
6. Show only figures that change a decision. Keep a meaningful zero, such as a filter count that explains an empty view.
7. Give a surface a visible edge only when a person acts on it. Group the rest by alignment and spacing. Never put a card or framed panel inside another. A badge reports a state and a button changes it. Reserve colour for meaning.

## Two hands and one thumb

- Place related evidence side by side where space allows.
- In repeated items lead with a distinct identity and the facts that change the next decision. Omit duplicate labels and decoration.
- Give secondary verbs to the actions menu. Name every icon. Never shrink a target to rescue a crowded row.
- Check a form again after hiding optional fields, and when switching from read to edit.
- Show read-only fields as values: no frame, fill, shadow or arrow. Use badges for enums and states, and a muted `—` for a missing value. Keep a linked record reachable by keyboard. The muted editor is for a disabled control.
- Use the built-in tap to copy for plain values, and keep text selectable. Where a tap already opens or edits, offer copy separately. Confirm only a copy that succeeded.
- Let the cell be the editor. The grid draws one focus outline. Keep computed values distinguishable, and never let a dirty or invalid cell change the row's height. Check keyboard entry, cancelling, moving across a row, pasting over a locked column, and leaving the grid in both directions.

## Keep the work in view

- Keep the first row of actual work visible. Give short fields and figures a compact grid, and long text, attachments and child rows a full track. Check that a long amount wraps with its unit. Mark a strip of figures `data-metrics` on its compact `Grid`, and use `as="dl"` for names with values, in the loading state too.
- Put one quick lens on the toolbar and page-wide parameters in the page's scope. Keep one way to create, in the empty state too.
- Show the current choice without a swipe, and reveal the active tab or focused item after a resize without moving the page.

## Loading and feedback

- Render the first useful content once its data and permissions are known. Load independent detail later, in space already reserved. Keep usable content visible during a refresh of the same scope, and discard a late answer to an old query.
- Show pending state on the item or action it belongs to. Block only conflicting submissions. Once work can continue without it, release the dialog; keep it open while the person must correct its inputs.
- Report an outcome once, through the kit's own path. An error to correct stays at its field or task. What a run or extraction could not do goes in its `Section`'s `problems`.
- Tell submitted, awaiting approval, running, finished and unknown apart. Tie the feedback to its item after the person has moved on, and reconcile an uncertain outcome before retrying.

## Acceptance

1. Compare the same populated screen in light and dark, on desktop and on phones of 320 and 390 px without hover. Include a narrow pane with a mouse and a wide touch screen: width governs layout, the pointer governs interaction.
2. Keep the primary action reachable and the active choice visible as controls collapse. A swipe never opens a card.
3. Complete a create or an edit, a failed validation, and the return. Check overlapping touch targets, visible focus, keyboard dismissal, safe areas, zoom on a map or canvas and the open software keyboard, with long translated text.
4. Exercise empty, populated, refreshing, denied and failed states. For a slow view, measure from the action to usable data, cold and repeat, under like conditions.
5. Delay a response, use another control and let them finish out of order. Only conflicting actions lock. Feedback appears once, names the right item and can be dismissed by touch and by keyboard. Draft, selection, focus, scroll and the position of a neighbour stay.
6. Review every affected route, tab and sheet, clipped containers included. Record route, state, width, input, theme, outcome and what you did not check.
