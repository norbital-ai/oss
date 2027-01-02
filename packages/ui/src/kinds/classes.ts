import { cn } from '../primitives/utils.js';
// The one control size (owner rule): every form and toolbar control — an input, a select, a date field, a textarea's
// first line, a button beside them — is the tab strip's compact size: a 2rem box, `px-2.5`, `text-xs`, a `size-3.5`
// icon, and on coarse pointers the shared 36px touch floor and 13px text (iOS keeps 16px via base.css). There is no size prop; a caller sets width only.
export const CONTROL_SIZE =
	'h-8 min-w-0 gap-1.5 px-2.5 text-xs pointer-coarse:min-h-9 pointer-coarse:rounded-touch pointer-coarse:text-[0.8125rem]';
export const CONTROL_ICON = 'size-3.5 shrink-0 text-muted-foreground';
// The native-control look shared by field triggers (Combobox) and a bare box (the Input primitive's recipe).
export const CONTROL = `field-frame ${CONTROL_SIZE} w-full rounded-control border border-border-control bg-surface-input font-medium outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset aria-invalid:border-destructive disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-50`;
// Editable selection triggers share the input frame; read-only values render frameless text aligned with plain fields.
export const SELECT_TRIGGER = cn(
	CONTROL,
	'flex items-center justify-between text-left font-normal'
);
export const SELECT_VALUE =
	'inline-flex min-h-8 max-w-full min-w-0 items-center justify-start gap-1.5 rounded-sm text-left text-sm font-normal text-foreground select-text outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-9';
// A segmented date/time field (bits' DateField, TimeField and their range forms): the box, and one typed segment.
export const SEGMENTS = cn(CONTROL, 'flex items-center gap-0 tabular-nums');
export const SEGMENT =
	'rounded-sm px-0.5 whitespace-nowrap outline-none focus:bg-accent focus:text-accent-foreground aria-[valuetext=Empty]:text-muted-foreground data-[segment=literal]:px-0 data-[segment=literal]:text-muted-foreground';
/**
 * A code editor's height from its text alone: a line each (a long one counts by its length), one to ten. Known before
 * CodeMirror loads, so nothing around the editor moves when it does, and a longer text scrolls inside it.
 */
export const code_height = (text: string) =>
	`${
		Math.min(
			10,
			text.split('\n').reduce((lines, line) => lines + Math.max(1, Math.ceil(line.length / 64)), 0)
		) *
			1.25 +
		0.75
	}rem`;

/** Why a value is refused: one line laid over the gap under its box, so no field below it moves; its box is `relative`. */
export const PROBLEM =
	'pointer-events-none absolute top-full left-0 z-10 mt-0.5 max-w-full truncate text-xs text-destructive';
