// Desktop tab metrics (shared CSS expands touch targets): a 1.75rem trigger, `px-3`, `text-xs`,
// a `size-3.5` icon, in a 2rem strip. The three types (default, underline, chips) differ in appearance only. `Tabs` and
// `TabStrip` are the only tab implementations, and both read these constants; there is no size prop.
import type { TabVariant } from './level.js';

/** Every trigger, every type: the size. */
export const TAB_TRIGGER =
	'relative z-10 inline-flex h-7 shrink-0 items-center gap-1.5 px-3 pointer-coarse:h-auto pointer-coarse:min-h-9 pointer-coarse:min-w-9 pointer-coarse:px-2.5 text-xs font-medium text-muted-foreground transition-[color,background-color,border-color,box-shadow] duration-[var(--motion-fast)] ease-spring-snappy motion-reduce:transition-none hover:text-foreground active:bg-accent/70 disabled:opacity-50 data-[state=active]:text-foreground';
export const TAB_ICON = 'size-3.5 shrink-0';
// Track inset belongs to each variant: default tracks match every workspace control/surface at `rounded-md` (6px) with
// symmetric `p-0.5` (2px) inset around `rounded-badge` (4px) triggers (`4px + 2px = 6px` concentric, 32px total height);
// underline strips align flush with their panel edge and round the top corners of each trigger at `rounded-t-md` (6px).
// `isolate`: a trigger stands over the moving indicator and over nothing outside the strip, a sheet opened below it least.
export const TAB_LIST: Record<TabVariant, string> = {
	default: 'isolate gap-0.5 rounded-control bg-surface-track p-0.5',
	underline: 'isolate gap-1 rounded-none border-b px-0 py-0',
	chips: 'isolate gap-1.5 rounded-none bg-transparent p-0'
};
/** Each type's appearance: roundness, fill and border only. */
export const TAB_TYPE: Record<TabVariant, string> = {
	default:
		'rounded-inset data-[state=active]:bg-surface-active data-[state=active]:inset-ring-1 data-[state=active]:inset-ring-border-active data-[state=active]:shadow-active',
	// top corners match the 6px workspace radius while the bottom edge sits flush on the active underline
	underline:
		"relative rounded-t-control rounded-b-none pb-px hover:bg-surface-hover after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full after:content-[''] data-[state=active]:after:bg-foreground",
	chips:
		'rounded-full border border-border-subtle data-[state=active]:border-foreground data-[state=active]:bg-foreground data-[state=active]:text-background'
};
/**
 * A vertical rail's additions to its type, on a wide container (`@2xl`): the same appearance stacked in a column on the
 * left, an underline on the rail's edge. A narrow container shows the rail as a horizontal strip of the same type.
 */
export const RAIL_LIST: Record<TabVariant, string> = {
	default:
		'@2xl:self-start @2xl:flex-none @2xl:w-full @2xl:p-0.5 @2xl:gap-0.5 @2xl:rounded-control',
	underline:
		'@2xl:self-stretch @2xl:flex-1 @2xl:w-full @2xl:rounded-none @2xl:border-b-0 @2xl:border-e @2xl:border-border-subtle @2xl:px-0 @2xl:py-0 @2xl:gap-0.5',
	chips:
		'@2xl:self-start @2xl:flex-none @2xl:w-full @2xl:bg-transparent @2xl:rounded-none @2xl:p-0 @2xl:gap-1.5'
};
export const RAIL_TYPE: Record<TabVariant, string> = {
	default:
		'@2xl:w-full @2xl:px-2.5 hover:bg-surface-hover data-[state=active]:hover:bg-surface-active',
	underline:
		'@2xl:w-full @2xl:rounded-s-control @2xl:rounded-e-none @2xl:ps-2.5 @2xl:pe-3 data-[state=active]:bg-surface-hover @2xl:after:inset-x-auto @2xl:after:inset-y-1 @2xl:after:end-0 @2xl:after:bottom-auto @2xl:after:h-auto @2xl:after:w-0.5 @2xl:after:rounded-full',
	chips:
		'@2xl:w-full @2xl:px-3 border-border-subtle hover:bg-surface-hover data-[state=active]:hover:bg-foreground'
};
