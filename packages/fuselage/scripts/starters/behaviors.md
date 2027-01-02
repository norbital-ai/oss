**Never hand-roll UI behaviors in tenant pages.** Compose custom interactive widgets directly from `@norbital-ai/ui/behaviors` (the same Svelte-5 headless primitives powering `@norbital-ai/ui`) paired with `<Surface>`, `@norbital-ai/ui/layout`, and `@norbital-ai/ui` primitives. Never install external UI/utility libraries (`bits-ui`, `runed`) or hand-roll keyboard arrow/Escape loops, outside-click listeners, focus traps, drag/reorder/resize handles, sliders, menus, trees, grids, radio/switch/toggle/checkbox groups, token/trigger/dropzone/password/color inputs, inline edit, pagination, clipboard, stick-to-bottom, debounce timers, or raw `localStorage` reads/writes. For standard popovers, modals, drawers, and tooltips, prefer `<Popover.Root>`, `<Dialog.Root>`, `<Sheet>`, and `<Tooltip>` directly; for full-height split-pane workbenches, use `<Split size="fill">` with a `<Scroll name="..." size="fill">` in each pane (the check refuses `h-full` on a layout primitive) rather than guessing `calc(100dvh - ...)`. Read exact signatures anytime with `skill { name: 'fuselage-contract', file: 'behaviors.md' }`.

- **Navigation, search, menus & trees:** `create_tree` (`tree_from_paths`, `tree_checked_states`, `toggle_tree_checked`), `create_listbox` (DOM or `aria-activedescendant` virtual focus), `fuzzy_score` / `match_ranges` / `match_segments`, `create_async_options`, `create_menu` (`role="menu"` + context menu), `create_menubar`, `create_navigation_menu`, `create_hover_card`, `create_roving_focus`, `create_toolbar`, `create_typeahead`, `create_overflow`, `create_scope_overflow`, `virtual_list`, `virtual_grid`, `create_pagination` (`page_range`), `create_carousel`.
- **Grids, selection, drag, motion & direct manipulation:** `create_selection`, `create_grid_focus`, `create_cell_range` (`cells_to_text`/`text_to_cells`), `create_inline_edit`, `bind_drag`, `bind_drag_preview`, `create_auto_scroll`, `create_reorder` (`move_item`), `create_transfer`, `create_tree_reorder`, `create_resize`, `create_resize_box`, `create_panel_group`, `create_slider` (range/vertical/RTL), `create_drawer` (`rubber_band`, `create_velocity_tracker`, `nearest_snap_point`, `step_spring`), `bind_auto_height`, `bind_active_indicator`, plus spatial/canvas primitives (`create_move`, `create_area`, `create_spans`, `create_lasso`, `create_viewport`, `create_connect`, `create_swipe_actions`, `bind_scroll_picker`, `create_timeline`, `create_waterfall`, `create_image_cropper`).
- **Overlays, focus, platform & accessibility:** `create_floating` (virtual cursor anchors + available bounds), `create_dismiss`, `create_overlay_stack`, `create_focus_trap` (`modal`, `prevent_scroll`), `inert_outside`, `lock_scroll`, `create_focus_recovery`, `keep_focus`, `announce`, `create_hover_intent` (`bridge_between`), `create_presence`, `bind_findable`, `portal`, `create_disclosure`, `create_accordion`, `bind_viewport`, `bind_avoid_keyboard`, `create_pointer_kind`, `create_color_scheme`, `is_focus_from_keyboard`, `check_pattern`, `check_direction`.
- **Controls, inputs, color, shortcuts & micro-behaviors:** `create_switch`, `create_radio_group`, `create_toggle_group`, `create_checkbox_group`, `create_number_input`, `create_rating`, `create_field`, `create_token_input`, `create_trigger_menu`, `create_file_dropzone`, `create_password_input`, `create_pin_input`, `create_date_field`, `create_time_field`, `create_calendar`, `create_color_picker` (`parse_color`, `format_color`, `contrast_ratio`, `mix_colors`), `create_shortcuts` (chords like `'g i'`, `matches_shortcut`, `aria_keyshortcuts`, `format_shortcut`, `register_shortcut_scope`, `active_shortcut_scopes`), `create_clipboard`, `create_stick_to_bottom`, `create_input_history`, `create_undo_stack`, `create_preview`, `settle_draft`, `bind_hold`, `bind_repeat`, `input_hints`, `nearest_in_direction`, `spatial_move`.
- **Reactive helpers:** `watch` / `watch.pre`, `Debounced`, `use_debounce`, `PersistedState`, `create_cookie_storage`.

```svelte
<!-- src/lib/<component>.svelte -->
<script lang="ts">
	import { Badge, Button, Surface } from '@norbital-ai/ui';
	import {
		PersistedState,
		create_inline_edit,
		create_menu,
		create_radio_group,
		create_reorder,
		create_resize,
		create_selection,
		create_shortcuts,
		create_slider,
		create_tree
	} from '@norbital-ai/ui/behaviors';
	import { Inline, Stack } from '@norbital-ai/ui/layout';
</script>
```
