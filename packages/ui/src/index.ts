// `@norbital-ai/ui`: the views, the field kinds and inputs, `Form`/`Field`, and the primitives.
// Layout is `./layout`.
// The views take the page's `ctx` as a prop; the shell provides the representation registry once per page.
// A model-backed view is exported typed by what its naked prop names (`Workspace` in `./model/types.ts`): the component
// is Svelte's generic-component shape over its own name-erased implementation.
/** Live model rows grouped into state, enum or relation lanes; dragging a card updates its lane field under the viewer's grants. */
export { default as Board } from './board/Board.svelte';
/** Live model points on our vector basemap, with clusters, a detail card, an optional side list, overlays, multi-stop routes, clickable pins and record opening; search and filters retain the viewer's read scope. */
export {
	default as Map,
	type MapOverlay,
	type MapPin,
	type MapRoute
} from './map/Map.svelte';
/** A record frame with its label, permissions, approvals, revision history and authored tabs; renders the registered representation or generated form. */
export { default as RecordShell } from './record/RecordShell.svelte';
/** A record view that is one form: `RecordShell` around the model's `Form`, laid out by the representation's own `Section`s and `Field`s. */
export { default as RecordForm } from './record/RecordForm.svelte';
/** A typed table over model rows, a query or local values, with kind-aware cells, paging, filters, sorting and permitted row actions. */
export { default as Table } from './table/Table.svelte';
/** An Entity × Date operational spreadsheet matrix (rosters, pricing floor boards, schedules) with 2D range fill, Excel TSV paste, locks, grants and mobile day-strip reflow. */
export { default as DateMatrix } from './date-matrix/DateMatrix.svelte';
export type {
	DateMatrixChange,
	DateMatrixColumn,
	DateMatrixProps,
	DateMatrixRow
} from './date-matrix/DateMatrix.svelte';
export { default as ChildGrid } from './relations/ChildGrid.svelte';
export { default as Chart } from './chart/Chart.svelte';
/** A workspace metric's measured trend, with shared units and optional capacity lines. */
export { default as UsageChart, format_metric_value } from './chart/UsageChart.svelte';
export { default as CustomView } from './model/CustomView.svelte';
export type { RecordTab, RecordHistoryConfig } from './record/RecordShell.svelte';
export type { ApprovalView } from './client/contract.js';
export type { AutomationInputOf, AutomationKey, InsertOf, RecordOf, RowOf } from './model/types.js';
export type { SourceColumns, SourceRow, ViewSource } from './model/types.js';
/** An approval request: its timeline of steps and the decisions the host allows the viewer. */
export { default as ApprovalPanel } from './approval/ApprovalPanel.svelte';
/** The rows of its model a request holds, and its name when it holds more than one ("Import · 60 Person-days"). */
export { heldRows, requestTitle } from './approval/row.js';
export { default as RunStatus } from './runs/RunStatus.svelte';
export { progressOf, progressText } from './runs/facts.js';
export type {
	Col,
	ColumnsIn,
	RowIn,
	SelectionMatrixAggregation,
	TableProps
} from './table/Table.svelte';
export {
	/** Exact `BigDecimal` matrix aggregator for money columns, grouped per currency without mixing currencies. */
	sum_money,
	/** Exact `BigDecimal` matrix aggregator for plain numeric or decimal columns. */
	sum_number,
	/** Exact `BigDecimal` matrix aggregator for quantity columns, grouped per display unit. */
	sum_quantity_by_unit,
	/** A selected cell handed to a column's matrix aggregator. */
	type MatrixAggregationCell,
	/** Optional runtime context passed by `<Table>` to a column's matrix aggregator. */
	type MatrixAggregationContext,
	/** One discrete aggregation entry rendered in the table footer for the selected cell matrix. */
	type MatrixAggregationMetric,
	/** One or more metrics (or null/undefined to omit) produced by a column's matrix aggregator. */
	type MatrixAggregationResult,
	/** Options for `sum_money`. */
	type SumMoneyOptions,
	/** Options for `sum_number`. */
	type SumNumberOptions,
	/** Options for `sum_quantity_by_unit`. */
	type SumQuantityByUnitOptions
} from './table/aggregations.js';
// The parts the built-in views are assembled from, for a page composing its own.
/** A paged view's page size, previous and next, and "Page X of Y". */
export { default as TablePager } from './table/TablePager.svelte';
/** A row's actions: one as its button, two or more folded into one menu. */
export { default as RowMenu } from './table/RowMenu.svelte';
/** A view's selection line: the page's checkbox, the count, select every matching row, clear. */
export { default as SelectionBar } from './table/SelectionBar.svelte';
/** A column heading's menu: pin, hide, move, reset width, show a hidden column. */
export { default as ColumnMenu } from './table/ColumnMenu.svelte';
/** A row as a phone card: its title and three fields, the whole card opening the record. */
export { default as RowCard } from './table/RowCard.svelte';
/** A value as a view's cell shows it, by its kind. */
export { default as CellValue } from './cell/Value.svelte';
/** A dense value on one line; wider than its cell, an expand button shows it whole (`expand="never"` in a row). */
export { default as CellOverflow } from './cell/Overflow.svelte';
/** A view's loading, no-access and error states around its ready content. */
export { default as ReadGate } from './read/ReadGate.svelte';
/** One read's pending and ready states. */
export { default as ReadOnce } from './read/ReadOnce.svelte';
/** The accent a row or card carries while an open approval request holds its record. */
export { default as ApprovalAccent } from './approval/ApprovalAccent.svelte';
/** A field's label, help, required and dirty marks and error around its control. */
export { default as FieldControl } from './form/field-control.svelte';
/** The latest runs of one automation matching `where`, each with its `RunStatus`. */
export { default as RunsFor, type RunsForProps } from './runs/RunsFor.svelte';
/** One board lane's cards: live keyset pages, the next loading as the lane scrolls near its end. */
export { default as BoardLane } from './board/BoardLane.svelte';
export type { BoardProps, Lane } from './board/Board.svelte';
/** An editable list of child rows inside a parent's form, sent as the parent's relation operations. */
export { default as Rows } from './relations/Rows.svelte';
/** A vertical timeline for approvals, record history, dated contracts/facts, change logs and activity streams. */
export { default as Timeline } from './timeline/Timeline.svelte';
export type { TimelineEntry, TimelineInteraction, TimelineTone } from './timeline/timeline.js';
export type { Toolbar, ToolbarItem } from './model/ViewToolbar.svelte';
export { default as ToolbarSearch } from './model/toolbar/ToolbarSearch.svelte';
/** The toolbar's condition, description and sort controls for a saved model filter. */
export { default as FilterEditor, type FilterValue } from './filter/FilterEditor.svelte';
export type { FilterVariables } from './filter/operators.js';
export {
	carried_contexts,
	create_values,
	on_created_callback,
	on_page_contexts,
	open_record,
	page_contexts,
	type OpenRecordOptions
} from './record/navigation.js';
export { use_enum_text } from './model/context.js';
export { provide_representations } from './record/context.js';
export {
	type PermissionScope,
	type RecordCapabilities,
	type RecordPermissions,
	type RecordRestriction,
	type RecordParentContext,
	type RecordView,
	type RepresentationLoader,
	type RestorePreview,
	type RestoreSkip
} from './record/types.js';
export { automation_outcome } from './actions/outcome.js';
/** A page's write in one call: a `pending` flag while it runs, and its commit, hold or typed failure toasted. */
export { use_act } from './actions/act.svelte.js';
export {
	type AgentSelection,
	type DescribeStep,
	type UiContext,
	type ViewFuselage
} from './client/contract.js';
export { type Workspace } from './model/types.js';
export { default as EmptyState } from './primitives/empty-state/EmptyState.svelte';
export { default as TableSkeleton } from './read/TableSkeleton.svelte';
/** A model's or field's label and a record's singular noun, from the catalog (`models.<c>.label|singular|fields.<f>`). */
export { label, singular } from './text/messages.js';

/** Uses the shared localized feedback for a custom action's typed outcome. */
export { notify as notify_outcome } from './actions/outcome.js';
export { download_blob, type DownloadBlobOptions } from './utilities/download.js';
/** Lightweight zero-dependency PDF preview with native browser frame, hairline toolbar, and object-URL cleanup. */
export { default as PdfPreview } from './media/PdfPreview.svelte';
export { begin_workspace_navigation } from './utilities/workspace-navigation.js';
export { files_summary, joined_summary, notes_summary } from './utilities/summary.js';
export {
	TimeInput,
	Editor,
	FileInput,
	MoneyInput,
	PhoneInput,
	format_handle,
	Picker,
	PointInput,
	photon_geocoder,
	Show,
	type ShowProps,
	StateBadge,
	StructuredData,
	TimeRangeInput,
	type ActionGrant,
	type ModelExposure,
	type ModelGrants,
	type AutomationExposure,
	type CustomFieldEntry,
	type KindsHost,
	enum_text,
	format,
	format_value,
	value_object,
	type Fields,
	type Value,
	type Kind,
	type Point,
	is_json_schema,
	json_schema_kind,
	type JsonSchema
} from './kinds/index.js';
export {
	Field,
	type FieldEditor,
	type FieldView,
	DescriptionHint,
	Section,
	type RecordSection,
	Form,
	type FormProps,
	FormState,
	use_form,
	use_record_controller,
	type Row
} from './form/index.js';
export {
	/** Collapsible sections: `Accordion.Root` holds `Accordion.Item`s, each a `Trigger` and its `Content`. */
	Accordion,
	/** A message box in a tone (`variant`) and `size`: `Alert.Root` with `Alert.Title` and `Alert.Description`. */
	Alert,
	/** A modal dialog: `Dialog.Root`, its `Trigger`, and `Content` with a header, title, description and footer. */
	Dialog,
	/** Where the portals beneath it land: a mount with its own stylesheet keeps its floating content under it. */
	PortalConfig,
	confirm_action,
	/** Floating content anchored to a trigger: `Popover.Root`, `Popover.Trigger`, `Popover.Content`. */
	Popover,
	Drawer,
	Sheet,
	Badge,
	type BadgeVariant,
	Button,
	type ButtonProps,
	Checkbox,
	Combobox,
	type ComboboxOption,
	Icon,
	Image,
	Input,
	InputGroup,
	type InputGroupProps,
	Label,
	Progress,
	Qr,
	/** Minimal modal listing active keyboard shortcuts registered by mounted surfaces, toggled with `?`. */
	ShortcutHelp,
	Spinner,
	TAB_LEVEL,
	Tabs,
	TabStrip,
	Textarea,
	Tooltip,
	virtual_grid,
	virtual_list,
	type Virtual,
	type VirtualAxis,
	type VirtualGrid,
	type VirtualGridOptions,
	type VirtualOptions,
	type VirtualRange,
	cn,
	format_file_size,
	set_ui_text,
	ui_text_for,
	ui_text,
	type UiTextKey
} from './primitives/index.js';
export {
	CodeDiff,
	CodeEditor,
	type CommandItem,
	MarkdownEditor,
	ReadonlyMarkdown,
	RichMarkdownEditor,
	highlighted_line
} from './editors/index.js';
export {
	create_disclosure,
	create_accordion,
	create_selection,
	create_roving_focus,
	create_focus_recovery,
	create_typeahead,
	create_listbox,
	create_async_options,
	create_menu,
	create_tree,
	tree_from_paths,
	tree_checked_states,
	toggle_tree_checked,
	create_grid_focus,
	create_cell_range,
	create_inline_edit,
	cell_bounds,
	cells_to_text,
	text_to_cells,
	create_overflow,
	create_reorder,
	move_item,
	bind_drag,
	create_auto_scroll,
	create_transfer,
	create_tree_reorder,
	subtree_end,
	DRAG_THRESHOLD,
	create_resize,
	create_resize_box,
	create_slider,
	create_dismiss,
	inert_outside,
	lock_scroll,
	announce,
	prepare_announcements,
	set_announcer,
	create_presence,
	bind_findable,
	supports_hidden_until_found,
	create_hover_intent,
	bridge_between,
	reset_hover_group,
	create_focus_trap,
	tabbable_elements,
	create_shortcuts,
	matches_shortcut,
	aria_keyshortcuts,
	format_shortcut,
	register_shortcut_scope,
	active_shortcut_scopes,
	create_stick_to_bottom,
	create_pagination,
	page_range,
	create_clipboard,
	create_field,
	create_floating,
	portal,
	set_portal_target,
	get_portal_target,
	create_pin_input,
	create_date_field,
	create_time_field,
	create_calendar,
	create_input_history,
	create_undo_stack,
	bind_hold,
	bind_repeat,
	input_hints,
	nearest_in_direction,
	spatial_move,
	create_move,
	create_area,
	create_spans,
	is_span_free,
	stack_spans,
	create_lasso,
	create_viewport,
	create_connect,
	create_swipe_actions,
	bind_scroll_picker,
	create_switch,
	create_radio_group,
	create_toggle_group,
	create_number_input,
	create_rating,
	create_toolbar,
	fuzzy_score,
	match_ranges,
	match_segments,
	bind_viewport,
	bind_avoid_keyboard,
	pointer_kind_of,
	create_pointer_kind,
	color_scheme_of,
	create_color_scheme,
	color_scheme_script,
	is_focus_from_keyboard,
	current_modality,
	keep_focus,
	bind_drag_preview,
	create_preview,
	settle_draft,
	create_cookie_storage,
	create_overlay_stack,
	rubber_band,
	create_velocity_tracker,
	nearest_snap_point,
	step_spring,
	create_drawer,
	create_token_input,
	create_trigger_menu,
	create_checkbox_group,
	create_file_dropzone,
	create_password_input,
	create_panel_group,
	create_carousel,
	create_menubar,
	create_navigation_menu,
	create_hover_card,
	parse_color,
	format_color,
	rgb_to_hsl,
	hsl_to_rgb,
	rgb_to_hsv,
	hsv_to_rgb,
	contrast_ratio,
	mix_colors,
	create_color_picker,
	create_image_cropper,
	create_waterfall,
	create_timeline,
	check_pattern,
	check_direction,
	watch,
	watch_pre,
	Debounced,
	use_debounce,
	PersistedState,
	type Disclosure,
	type DisclosureOptions,
	type Accordion as AccordionBehavior,
	type AccordionMode,
	type AccordionOptions,
	type Selection,
	type SelectionMode,
	type SelectionOptions,
	type RovingFocus,
	type RovingFocusOptions,
	type RovingOrientation,
	type FocusRecovery,
	type FocusRecoveryOptions,
	type LostFocus,
	type Typeahead,
	type TypeaheadItem,
	type TypeaheadOptions,
	type Listbox,
	type ListboxFocusMode,
	type ListboxItem,
	type ListboxOptions,
	type AsyncOptions,
	type AsyncOptionsContext,
	type AsyncOptionsOptions,
	type AsyncOptionsPage,
	type AsyncOptionsStatus,
	type Menu,
	type MenuItem,
	type MenuOptions,
	type FlatTreeRow,
	type Tree,
	type TreeCheckStrategy,
	type TreeCheckedState,
	type TreeNode,
	type TreeOptions,
	type CellBounds,
	type CellRange,
	type CellRangeBehavior,
	type CellRangeOptions,
	type GridCell,
	type GridFocus,
	type GridFocusOptions,
	type InlineEdit,
	type InlineEditOptions,
	type InlineEditReason,
	type Overflow,
	type OverflowOptions,
	type Reorder,
	type ReorderOptions,
	type ReorderOrientation,
	type AutoScroll,
	type AutoScrollOptions,
	type BindDragOptions,
	type PointerSample,
	type Transfer,
	type TransferDraft,
	type TransferLists,
	type TransferOptions,
	type TreePlace,
	type TreeReorder,
	type TreeReorderOptions,
	type TreeReorderRow,
	type Resize,
	type ResizeAxis,
	type ResizeBox,
	type ResizeBoxOptions,
	type ResizeOptions,
	type Slider,
	type SliderOptions,
	type DismissLayer,
	type DismissOptions,
	type DismissReason,
	type InertHandle,
	type AnnounceOptions,
	type AnnouncePriority,
	type FindableOptions,
	type Presence,
	type PresenceOptions,
	type PresenceState,
	type HoverIntent,
	type HoverIntentOptions,
	type FocusTrap,
	type FocusTrapOptions,
	type ShortcutBinding,
	type ShortcutDoc,
	type ShortcutScope,
	type StickToBottom,
	type StickToBottomOptions,
	type Pagination,
	type PaginationEntry,
	type PaginationOptions,
	type Clipboard,
	type ClipboardOptions,
	type FieldBehavior,
	type FieldBehaviorOptions,
	type Floating,
	type FloatingAlign,
	type FloatingAnchor,
	type FloatingOptions,
	type FloatingSide,
	type VirtualAnchor,
	type VirtualRect,
	type PortalOptions,
	type PortalTarget,
	type PinCell,
	type PinInputBehavior,
	type PinInputOptions,
	type CalendarBehavior,
	type CalendarMode,
	type CalendarMonth,
	type CalendarOptions,
	type CalendarRange,
	type DateFieldBehavior,
	type DateFieldOptions,
	type DateTimeSegment,
	type SegmentPart,
	type TimeFieldBehavior,
	type TimeFieldOptions,
	type BindHoldOptions,
	type BindRepeatOptions,
	type EnterKeyHint,
	type HoldInput,
	type InputHintKind,
	type InputHints,
	type InputHistory,
	type InputHistoryOptions,
	type SpatialDirection,
	type SpatialRect,
	type UndoStack,
	type UndoStackOptions,
	type AreaBehavior,
	type AreaOptions,
	type AreaValue,
	type ConnectBehavior,
	type ConnectDraft,
	type ConnectOptions,
	type LassoBehavior,
	type LassoOptions,
	type LassoRect,
	type MoveBehavior,
	type MoveOptions,
	type MovePoint,
	type ScrollPickerOptions,
	type Span,
	type SpansBehavior,
	type SpansOptions,
	type SwipeActions,
	type SwipeActionsOptions,
	type SwipeOpen,
	type SwipeSide,
	type ViewportBehavior,
	type ViewportCamera,
	type ViewportOptions,
	type NumberInputOptions,
	type RadioGroupOptions,
	type RatingOptions,
	type SwitchOptions,
	type ToggleGroupOptions,
	type ToolbarOptions,
	type MatchRange,
	type MatchSegment,
	type ColorSchemeOptions,
	type ColorSchemePreference,
	type CookieStorageOptions,
	type DragPreviewOptions,
	type InputModality,
	type OverlayEntry,
	type PointerKindState,
	type PointerPrecision,
	type PreviewOptions,
	type PreviewState,
	type ResolvedColorScheme,
	type ViewportState,
	type DrawerBehavior,
	type DrawerOptions,
	type DrawerSide,
	type SpringState,
	type CheckboxGroup,
	type CheckboxGroupOptions,
	type FileDropzone,
	type FileDropzoneOptions,
	type PasswordInput,
	type PasswordInputOptions,
	type RejectedFile,
	type TokenInput,
	type TokenInputOptions,
	type TriggerMatch,
	type TriggerMenu,
	type TriggerMenuItem,
	type TriggerMenuOptions,
	type CarouselBehavior,
	type CarouselOptions,
	type ColorPickerBehavior,
	type ColorPickerOptions,
	type CropRect,
	type HoverCardBehavior,
	type HoverCardOptions,
	type HslaColor,
	type HsvaColor,
	type ImageCropperBehavior,
	type ImageCropperOptions,
	type MenubarBehavior,
	type MenubarOptions,
	type NavigationMenuBehavior,
	type NavigationMenuOptions,
	type PanelGroup,
	type PanelGroupOptions,
	type PanelSpec,
	type RgbaColor,
	type TimelineBehavior,
	type TimelineOptions,
	type WaterfallBehavior,
	type WaterfallItem,
	type WaterfallOptions,
	type AriaPattern,
	type PatternViolation,
	type PersistedStateOptions,
	type WatchOptions
} from './behaviors/index.js';
export {
	default as Surface,
	type SurfacePadding,
	type SurfaceProps,
	type SurfaceRadius,
	type SurfaceTone
} from './layout/surface.svelte';
export { default as EventCalendar } from './event-calendar/event-calendar.svelte';
export type { CalendarEvent, CalendarResource, CalendarView } from './event-calendar/calendar.js';
export { default as Toaster } from './toast/toaster.svelte';
export { toast } from './toast/toast.svelte.js';
export { PinInput, PhoneVerify } from './pin-input/index.js';

/** Foundry's place in a page, and the preview and test report the shell's agent pane and Foundry share. */
export { default as StudioSlot } from './studio/StudioSlot.svelte';
export type { StudioMount, StudioProps } from './studio/slot.js';
export { default as PreviewFrame } from './studio/PreviewFrame.svelte';
export { default as TestResults } from './studio/TestResults.svelte';
export { elapsed_text } from './studio/elapsed.js';
/** The same tenant operational surface in Foundry and a host's operator console. */
export { default as LogView } from './logs/LogView.svelte';
export { default as WorkspaceOperations } from './workspaces/WorkspaceOperations.svelte';
export type {
	WorkspaceOperationsData,
	WorkspaceScope,
	WorkspaceRange,
	WorkspaceView
} from './workspaces/types.js';
