# Composing custom widgets

When a screen needs more than `Table`, `Board` or `RecordShell`, compose it from the kit. Never add another UI package, and never hand-roll keyboard, focus, drag, overlay, storage or timing code. Every behaviour with its signature: `fuselage-contract` → `behaviors.md`. A starting point: its `starters/behaviors.md`.

## Use instead of your own

- **Arrow keys, roving focus, type-ahead:** `create_roving_focus`, `create_toolbar`, `create_listbox`, `create_menu`, `create_tree`, `create_grid_focus`
- **Escape, outside clicks, floating surfaces:** `<Popover.Root>`, `<Dialog.Root>`, `<Sheet>`, `<Tooltip>`. Only for a surface none of them fits: `create_popup`, or `create_dismiss` with `create_floating` and `portal`
- **Focus traps, inert backgrounds, scroll locks:** `<Dialog.Root>`, `<Sheet>`, or `create_focus_trap`, `inert_outside`, `lock_scroll`
- **Switches, choices, tabs:** `<Checkbox>`, `<SegmentedControl>`, `<Tabs>`, or `create_switch`, `create_radio_group`, `create_toggle_group`, `create_checkbox_group`
- **Ranges, resizing, steppers:** `create_slider`, `create_resize`, `create_panel_group`, `step_value`, `parse_number`
- **Dragging, reordering, moving between lists, swiping:** `bind_drag`, `create_reorder`, `create_transfer`, `create_tree_reorder`, `create_auto_scroll`, `create_drawer`, `create_swipe_actions`
- **Selection and cell ranges:** `create_selection`, `create_cell_range`, `create_inline_edit`
- **Tokens, mentions, drop zones, passwords:** `create_token_input`, `create_trigger_menu`, `create_file_dropzone`, `create_password_input`
- **Storage, debounce, clipboard:** `PersistedState`, `create_cookie_storage`, `Debounced`, `use_debounce`, `create_clipboard`
- **Long lists, paging, chat scroll:** `virtual_list`, `virtual_grid`, `create_pagination`, `create_stick_to_bottom`
- **Side effects of a value:** `watch`
- **Shortcuts, undo:** `create_shortcuts`, `create_undo_stack`
- **Calendars, colours:** `create_calendar`, `create_color_picker`
- **Hover intent and exit motion:** `create_hover_card`, `create_hover_intent`, `create_presence`
- **Canvas, timeline, span and gesture work:** `create_viewport`, `create_move`, `create_lasso`, `create_spans`, `create_timeline`, `create_velocity_tracker`

## Wiring

1. Pass getters (`items: () => …`, `value: () => …`), spread the returned `*_attrs()`, and bind elements with `{@attach …}`.
2. Wrap panels and cards in `<Surface>` and arrange them with `@norbital-ai/ui/layout`. Style by the tokens of `references/typography.md`.
3. Bind a floating surface's `style={floating.style}`, and never put a `transform` or an entrance animation that moves it on the same element.
4. Show every image with `<Image>`, never a raw `<img>`.
5. Take every label, shortcut hint, empty state and tooltip from `ctx.t`.

## Heavy viewers and canvases

1. Cache a converted file in the browser (`CacheStorage` or `IndexedDB`, versioned by name) under its immutable digest, with a bounded copy in memory. Never download or convert it again on a reload or a tab switch.
2. Start the runtime, the file and the worker in parallel, show each stage, and keep the tab alive.
3. Keep picking apart from orbiting and panning: ignore a click that ends a drag, and give picking a mode or modifier of its own.
4. Zoom at the cursor, and offer pan, standard views and fit. Listen for shortcuts on the canvas, never on the window.
5. Keep legends and inspectors small, and repeat no title that the tab already carries.
