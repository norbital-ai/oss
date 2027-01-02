// `@norbital-ai/ui`: the views, the field kinds and inputs, `Form`/`Field`, and the primitives.
// Layout is `./layout`.
// The views take the page's `ctx` as a prop; the shell provides the representation registry once per page.
// A model-backed view is exported typed by what its naked prop names (`Workspace` in `./model/types.ts`): the component
// is Svelte's generic-component shape over its own name-erased implementation.
/** Live model rows grouped into state, enum or relation lanes; dragging a card updates its lane field under the viewer's grants. */
export { default as Board } from './board/Board.svelte';
/** Live model points on our vector basemap, with clusters, a detail card, an optional side list, overlays, multi-stop routes, clickable pins and record opening; search and filters retain the viewer's read scope. */
export { default as Map, type MapOverlay, type MapPin, type MapRoute } from './map/Map.svelte';
/** A record frame with its label, permissions, approvals, revision history and authored tabs; renders the registered representation or generated form. */
export { default as RecordShell } from './record/RecordShell.svelte';
/** A record view that is one form: `RecordShell` around the model's `Form`, laid out by the representation's own `Section`s and `Field`s. */
export { default as RecordForm } from './record/RecordForm.svelte';
/** A write proposed for the person's approval, in the record's own form; the host reads it with `record_proposal` and sends it itself. */
export { default as RecordProposal } from './record/RecordProposal.svelte';
export { record_proposal } from './form/proposal.js';
/** A record's words by its model and id, read once per record as they are asked for: its declared label, "…" while it loads. */
export { record_labels } from './record/labels.svelte.js';
/** A typed table over model rows, a query or local values, with kind-aware cells, paging, filters, sorting and permitted row actions. */
export { default as Table } from './table/Table.svelte';
/** Flush indented nested table for `<Table>` `row_detail` bands with sibling column alignment and synced horizontal scroll. */
export {
	default as NestedTable,
	type NestedTableColumn,
	type NestedTableProps
} from './table/NestedTable.svelte';
/** An Entity × Date operational spreadsheet matrix (rosters, pricing floor boards, schedules) with 2D range fill, Excel TSV paste, locks, grants and mobile day-strip reflow. */
export { default as DateMatrix } from './date-matrix/DateMatrix.svelte';
export type {
	DateMatrixChange,
	DateMatrixColumn,
	DateMatrixProps,
	DateMatrixRow
} from './date-matrix/DateMatrix.svelte';
export { default as ChildGrid } from './relations/ChildGrid.svelte';
export {
	default as Chart,
	type ChartReferenceLine,
	type ChartSeriesStyle
} from './chart/Chart.svelte';
/** A workspace metric's measured trend, with shared units and optional capacity lines. */
export { default as UsageChart, format_metric_value } from './chart/UsageChart.svelte';
export { default as CustomView } from './model/CustomView.svelte';
export type { RecordAction, RecordTab, RecordHistoryConfig } from './record/RecordShell.svelte';
export type { ApprovalView } from './client/contract.js';
export type { AutomationInputOf, AutomationKey, InsertOf, RecordOf, RowOf } from './model/types.js';
export type { SourceColumns, SourceRow, ViewSource } from './model/types.js';
/** An approval request: its timeline of steps and the decisions the host allows the viewer. */
export { default as ApprovalPanel } from './approval/ApprovalPanel.svelte';
/** The rows an open approval request holds, for custom components that draw in-place approval diffs. */
export { use_held_changes, type HeldChanges, type Held } from './approval/changed.svelte.js';
/** Renders an in-place struck-through previous value beside its replacement value. */
export { default as Changed } from './kinds/changed.svelte';
export type { Former } from './kinds/show.svelte';
/** The rows of its model a request holds, its name when it holds more than one ("Import · 60 Person-days"), and a decision in words ("Approved"). */
export { heldRows, moveText, requestTitle } from './approval/row.js';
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
/** A row's actions: one as its button, two or more folded into one menu. */
export { default as RowMenu } from './table/RowMenu.svelte';
/** A dense value on one line; wider than its cell, an expand button shows it whole (`expand="never"` in a row). */
export { default as CellOverflow } from './cell/Overflow.svelte';
/** The accent tab a row or card carries for open approvals or saved local drafts. */
export { default as ApprovalAccent } from './approval/ApprovalAccent.svelte';
export {
	draftMetaOf,
	resolveRowAccentState,
	type LocalDraftMeta,
	type RowAccentState
} from './form/local-drafts.kernel.js';
/** A field's label, help, required and dirty marks and error around its control. */
export { default as FieldControl } from './form/field-control.svelte';
/** The latest runs of one automation matching `where`, each with its `RunStatus`. */
export { default as RunsFor, type RunsForProps } from './runs/RunsFor.svelte';
export type { BoardProps, Lane } from './board/Board.svelte';
/** A vertical timeline for approvals, record history, dated contracts/facts, change logs and activity streams. */
export { default as Timeline } from './timeline/Timeline.svelte';
export type { TimelineEntry, TimelineInteraction, TimelineTone } from './timeline/timeline.js';
export type { Toolbar, ToolbarItem } from './model/ViewToolbar.svelte';
/** Single-row auto-compacting scope bar that folds overflowing filters into a More popover with active count. */
export {
	default as ScopeBar,
	type ScopeBarItem,
	type ScopeBarProps
} from './model/toolbar/ScopeBar.svelte';
export { default as ToolbarSearch } from './model/toolbar/ToolbarSearch.svelte';
/** The toolbar's condition, description and sort controls for a saved model filter. */
export { default as FilterEditor, type FilterValue } from './filter/FilterEditor.svelte';
export { default as ViewPopover } from './filter/ViewPopover.svelte';
export { default as FilterSummary } from './filter/FilterSummary.svelte';
export { viewState, type ViewState } from './filter/view-state.svelte.js';
export { localFilterFields, matches, sortRows, type LocalFilterField } from './filter/local.js';
export { complete, type Node, type Op, type Arg } from './filter/node.js';
export { type SortKey } from './filter/order.js';
export { type Catalog, type FilterStep, type Offer } from './filter/catalog.js';
export {
	fieldHumanizer,
	filterText,
	localizedOp,
	nodeParts,
	pathLabel,
	type Part
} from './filter/text.js';
export type { FilterCapabilities, FilterVariables } from './filter/operators.js';
export {
	carried_contexts,
	create_draft_id,
	create_values,
	on_created_callback,
	on_page_contexts,
	open_record,
	page_contexts,
	type OpenRecordOptions
} from './record/navigation.js';
export { use_enum_text } from './model/context.js';
export { provide_representations } from './record/context.js';
export { provide_landmarks } from './primitives/landmarks.js';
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
/** Tells the person how a run they started ended: for a chain that yields `ctx.run` itself; `use_act`, `Form` and view actions call it. */
export { follow_run } from './runs/follow.js';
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
/** A PDF in the browser's own frame with Download and Open: a URL, its bytes, or a `source` Effect it renders. */
export { default as PdfPreview } from './media/PdfPreview.svelte';
export { begin_workspace_navigation } from './utilities/workspace-navigation.js';
export { files_summary, notes_summary } from './utilities/summary.js';
export {
	TimeInput,
	Editor,
	FileInput,
	MoneyInput,
	PhoneInput,
	format_handle,
	Picker,
	type PickerInlineCreate,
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
	type FieldDerive,
	type FieldDeriveState,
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
	AutoHeight,
	type AutoHeightProps,
	Badge,
	type BadgeVariant,
	Button,
	type ButtonProps,
	Carousel,
	type CarouselGap,
	type CarouselProps,
	Checkbox,
	Combobox,
	type ComboboxCreateOption,
	type ComboboxOption,
	Icon,
	Image,
	Input,
	InputGroup,
	InputGroupLabel,
	type InputGroupLabelProps,
	type InputGroupProps,
	Label,
	Progress,
	Qr,
	/** Minimal modal listing active keyboard shortcuts registered by mounted surfaces, toggled with `?`. */
	ShortcutHelp,
	/** One choice of a few, all in sight; `Tabs` for places, `Combobox` for many choices. */
	SegmentedControl,
	type SegmentedOption,
	Spinner,
	SteadyLabel,
	TAB_LEVEL,
	Tabs,
	TabStrip,
	type TabItem,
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
	initials,
	set_ui_text,
	ui_text_for,
	ui_text,
	type UiTextKey
} from './primitives/index.js';
export {
	CodeDiff,
	CodeEditor,
	CommandMenu,
	type CommandItem,
	type CommandMenuProps,
	type CommandTrigger,
	type ComposerChip,
	MarkdownEditor,
	ReadonlyMarkdown,
	RichComposer,
	type RichComposerProps,
	RichMarkdownEditor,
	highlighted_line,
	parseMarkdownMentions
} from './editors/index.js';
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
export { default as WorkspaceOperations } from './workspaces/WorkspaceOperations.svelte';
export type {
	WorkspaceOperationsData,
	WorkspaceScope,
	WorkspaceRange,
	WorkspaceView
} from './workspaces/types.js';
