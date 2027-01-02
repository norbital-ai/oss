// The primitive layer: single components, and compound ones as namespaces (`Dialog.Root`, `Dialog.Content`).
/** Collapsible sections: `Accordion.Root` holds `Accordion.Item`s, each a `Trigger` and its `Content`. */
export * as Accordion from './accordion/index.js';
/** A message box in a tone: `Alert.Root` with `Alert.Title` and `Alert.Description`. */
export * as Alert from './alert/index.js';
/** A modal dialog: `Dialog.Root`, its `Trigger`, and `Content` with a header, title, description and footer. */
export * as Dialog from './dialog/index.js';
/** Where the portals beneath it land: a mount with its own stylesheet keeps its floating content under it. */
export { default as PortalConfig } from './portal-config.svelte';
/** An in-app confirmation (never `window.confirm`, which WebViews suppress): an Effect answering whether it was confirmed. */
export { confirm_action, type ConfirmOptions } from './dialog/confirm.js';
/** Floating content anchored to a trigger: `Popover.Root`, `Popover.Trigger`, `Popover.Content`. */
export * as Popover from './popover/index.js';
export { default as Drawer, type DrawerProps } from './sheet/drawer.svelte';
export { default as Sheet, type SheetProps } from './sheet/sheet.svelte';
export { default as AutoHeight, type AutoHeightProps } from './auto-height/auto-height.svelte';
export { default as Badge, type BadgeVariant } from './badge/badge.svelte';
export { Button, type ButtonProps } from './button/index.js';
export {
	default as Carousel,
	type CarouselGap,
	type CarouselProps
} from './carousel/carousel.svelte';
export { default as Checkbox } from './checkbox/checkbox.svelte';
export {
	default as Combobox,
	type ComboboxCreateOption,
	type ComboboxOption,
	type ComboboxProps
} from './combobox/combobox.svelte';
export { default as Icon } from './icon/icon-wrapper.svelte';
export { default as Image, type ImageProps } from './image/image.svelte';
export { default as Input } from './input/input.svelte';
export { default as InputGroup, type InputGroupProps } from './input-group/input-group.svelte';
export {
	default as InputGroupLabel,
	type InputGroupLabelProps
} from './input-group/input-group-label.svelte';
export { default as Label } from './label/label.svelte';
export { default as Progress } from './progress/progress.svelte';
export { default as Qr } from './qr/qr.svelte';
/** Minimal modal listing active keyboard shortcuts registered by mounted surfaces, toggled with `?`. */
export { default as ShortcutHelp } from './shortcut-help/ShortcutHelp.svelte';
/** One choice of a few, all in sight; `Tabs` for places, `Combobox` for many choices. */
export {
	default as SegmentedControl,
	type SegmentedControlProps,
	type SegmentedOption
} from './segmented-control/segmented-control.svelte';
export { default as Spinner } from './spinner/spinner.svelte';
export { default as SteadyLabel } from './steady-label/steady-label.svelte';
export {
	TAB_LEVEL,
	Tabs,
	TabStrip,
	type TabItem,
	type TabsProps,
	type TabStripItem
} from './tabs/index.js';
export { default as Textarea } from './textarea/textarea.svelte';
/** Public tooltip component backed by `create_floating` with touch-device popover fallback. */
export { default as Tooltip } from './tooltip/tooltip.svelte';
export {
	virtual_grid,
	virtual_list,
	type Virtual,
	type VirtualAxis,
	type VirtualGrid,
	type VirtualGridOptions,
	type VirtualOptions,
	type VirtualRange
} from './virtual/virtual.svelte.js';
export {
	cn,
	format_file_size,
	initials,
	set_ui_text,
	ui_text_for,
	ui_text,
	use_controls,
	type Controls,
	type UiTextKey
} from './utils.js';
