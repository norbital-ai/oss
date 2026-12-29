// Numeric stepping, clamping, wrapping, scale mapping, scrubbing, Intl formatting and keyboard
// step resolution — parity with `@ui-sdk/core/number` for sliders, number inputs, gauges and meters.

/** Bounds and optional step for numeric clamping and stepping. */
export type NumberRange = {
	readonly min?: number;
	readonly max?: number;
	readonly step?: number;
};

/** Options for `step_from_key`. */
export type NumberKeyOptions = {
	/** Current numeric value. */
	readonly value: number;
	/** Minimum value (default `-Infinity`). */
	readonly min?: number;
	/** Maximum value (default `Infinity`). */
	readonly max?: number;
	/** Base step increment (default `1`). */
	readonly step?: number;
	/** PageUp / PageDown or Shift multiplier step (default `step * 10`). */
	readonly large_step?: number;
	/** Layout direction (`'ltr'` default, `'rtl'` flips ArrowLeft/ArrowRight). */
	readonly dir?: 'ltr' | 'rtl';
	/** Whether reaching an edge wraps around to the opposite bound (default `false`). */
	readonly loop?: boolean;
};

/** Non-linear scale mapping between `[min, max]` and a `[0, 1]` fraction. */
export type NumberScale = {
	/** Maps a numeric value to a `[0, 1]` fraction. */
	readonly to_fraction: (value: number, min: number, max: number) => number;
	/** Maps a `[0, 1]` fraction back to a numeric value. */
	readonly from_fraction: (fraction: number, min: number, max: number) => number;
};

/** Clamps `value` into `[min, max]`. */
export function clamp(
	value: number,
	min = Number.NEGATIVE_INFINITY,
	max = Number.POSITIVE_INFINITY
): number {
	return Math.min(max, Math.max(min, value));
}

/** Counts the decimal places of a finite step number (e.g. `0.05` -> `2`, `1e-3` -> `3`). */
export function decimals_of(step: number): number {
	if (!Number.isFinite(step) || step === 0) return 0;
	const text = step.toString().toLowerCase();
	const expIdx = text.indexOf('e-');
	if (expIdx >= 0) {
		const mantissa = text.slice(0, expIdx);
		const dot = mantissa.indexOf('.');
		const fracLen = dot >= 0 ? mantissa.length - dot - 1 : 0;
		return fracLen + Number.parseInt(text.slice(expIdx + 2), 10);
	}
	const dot = text.indexOf('.');
	return dot >= 0 ? text.length - dot - 1 : 0;
}

/** Rounds `value` cleanly to `decimals` decimal places without IEEE-754 trailing drift. */
export function round_to(value: number, decimals: number): number {
	if (!Number.isFinite(value)) return value;
	const factor = 10 ** Math.max(0, Math.floor(decimals));
	const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
	return Object.is(rounded, -0) ? 0 : rounded;
}

/** Wraps `value` cyclically into `[min, max]` when finite. */
export function wrap(value: number, min: number, max: number): number {
	if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return clamp(value, min, max);
	const span = max - min;
	const mod = ((((value - min) % span) + span) % span) + min;
	return Object.is(mod, -0) ? 0 : mod;
}

/** Returns the largest step-aligned grid point `<= max` starting from `min`. */
export function max_on_grid(min: number, max: number, step: number): number {
	if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(step) || step <= 0) {
		return max;
	}
	const steps = Math.floor((max - min) / step + 1e-12);
	return round_to(min + steps * step, decimals_of(step));
}

/** Snaps `value` to the nearest `step` grid anchored at `min` (or `0`) and clamps into `[min, max]`. */
export function step_value(value: number, range: NumberRange): number {
	const min = range.min ?? Number.NEGATIVE_INFINITY;
	const max = range.max ?? Number.POSITIVE_INFINITY;
	const step = range.step;
	const clamped = clamp(value, min, max);
	if (step === undefined || !Number.isFinite(step) || step <= 0) return clamped;
	const anchor = Number.isFinite(min) ? min : 0;
	const snapped = anchor + Math.round((clamped - anchor) / step) * step;
	return clamp(round_to(snapped, decimals_of(step)), min, max);
}

/** Moves `value` by `count` steps, snapping to the step grid and either clamping or wrapping at bounds. */
export function step_by(
	value: number,
	count: number,
	range: NumberRange & { readonly loop?: boolean }
): number {
	const min = range.min ?? Number.NEGATIVE_INFINITY;
	const max = range.max ?? Number.POSITIVE_INFINITY;
	const step = range.step ?? 1;
	const raw = value + count * step;
	if (range.loop === true && Number.isFinite(min) && Number.isFinite(max) && max > min) {
		if (raw > max) return step_value(min, range);
		if (raw < min) return step_value(max, range);
	}
	return step_value(raw, range);
}

/** Computes a scrubbed value from `start` plus pointer `delta_px` at `px_per_step` sensitivity. */
export function scrub_to(
	start: number,
	deltaPx: number,
	pxPerStep: number,
	range: NumberRange
): number {
	const step = range.step ?? 1;
	const steps = pxPerStep > 0 ? deltaPx / pxPerStep : 0;
	return step_value(start + steps * step, range);
}

/** Converts `value` in `[min, max]` to a `[0, 1]` fraction (optionally through a custom `scale`). */
export function fraction_of(value: number, min: number, max: number, scale?: NumberScale): number {
	if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return 0;
	const clamped = clamp(value, min, max);
	if (scale !== undefined) return clamp(scale.to_fraction(clamped, min, max), 0, 1);
	return clamp((clamped - min) / (max - min), 0, 1);
}

/** Converts a `[0, 1]` fraction back to a value in `[min, max]` (optionally snapped to `step` or `scale`). */
export function value_at(
	fraction: number,
	min: number,
	max: number,
	options?: { readonly step?: number; readonly scale?: NumberScale }
): number {
	const t = clamp(fraction, 0, 1);
	const raw = options?.scale ? options.scale.from_fraction(t, min, max) : min + t * (max - min);
	return options?.step !== undefined
		? step_value(raw, { min, max, step: options.step })
		: clamp(raw, min, max);
}

/**
 * Resolves the next numeric value for standard ARIA slider/spinbutton keys (`ArrowUp`, `ArrowDown`,
 * `ArrowLeft`, `ArrowRight`, `PageUp`, `PageDown`, `Home`, `End`), or `null` for unhandled keys.
 */
export function step_from_key(
	event: Pick<KeyboardEvent, 'key' | 'shiftKey'>,
	options: NumberKeyOptions
): number | null {
	const min = options.min ?? Number.NEGATIVE_INFINITY;
	const max = options.max ?? Number.POSITIVE_INFINITY;
	const step = options.step ?? 1;
	const largeStep = options.large_step ?? step * 10;
	const rtl = options.dir === 'rtl';
	const range = { min, max, step, loop: options.loop };

	switch (event.key) {
		case 'ArrowUp':
			return step_by(options.value, event.shiftKey ? largeStep / step : 1, range);
		case 'ArrowDown':
			return step_by(options.value, -(event.shiftKey ? largeStep / step : 1), range);
		case 'ArrowRight': {
			const dir = rtl ? -1 : 1;
			return step_by(options.value, dir * (event.shiftKey ? largeStep / step : 1), range);
		}
		case 'ArrowLeft': {
			const dir = rtl ? 1 : -1;
			return step_by(options.value, dir * (event.shiftKey ? largeStep / step : 1), range);
		}
		case 'PageUp':
			return step_value(options.value + largeStep, range);
		case 'PageDown':
			return step_value(options.value - largeStep, range);
		case 'Home':
			return Number.isFinite(min) ? min : null;
		case 'End':
			return Number.isFinite(max) ? max : null;
		default:
			return null;
	}
}

/** Returns whether `text` is a valid in-progress numeric entry (e.g. `""`, `"-"`, `"."`, `"-12."`). */
export function is_partial_number(text: string): boolean {
	return /^[+-]?(\d*\.?\d*)?$/.test(text.trim());
}

/** Parses a locale-formatted or plain numeric string, returning `null` when empty or invalid. */
export function parse_number(text: string, locale?: string): number | null {
	const trimmed = text.trim();
	if (trimmed === '') return null;
	let decimal = '.';
	let group = ',';
	if (locale !== undefined && typeof Intl !== 'undefined') {
		try {
			const parts = new Intl.NumberFormat(locale).formatToParts(12345.6);
			decimal = parts.find((p) => p.type === 'decimal')?.value ?? '.';
			group = parts.find((p) => p.type === 'group')?.value ?? ',';
		} catch {
			// fuselage-check:allow empty-catch -- invalid BCP 47 locale tag falls back to ASCII decimal and group separators
		}
	}
	let normalized = trimmed.replaceAll('\u00a0', '').replaceAll('\u202f', '').replaceAll(' ', '');
	if (group !== '' && group !== decimal) normalized = normalized.replaceAll(group, '');
	if (decimal !== '.') normalized = normalized.replace(decimal, '.');
	normalized = normalized.replace(/[^\d.+-]/g, '');
	if (normalized === '' || normalized === '-' || normalized === '+' || normalized === '.')
		return null;
	const parsed = Number(normalized);
	return Number.isFinite(parsed) ? parsed : null;
}

/** Formats `value` with `Intl.NumberFormat` safely across locales. */
export function format_number(
	value: number,
	locale?: string,
	options?: Intl.NumberFormatOptions
): string {
	if (!Number.isFinite(value)) return '';
	try {
		return new Intl.NumberFormat(locale, options).format(value);
	} catch {
		return String(value);
	}
}

/** Formats a numeric `[start, end]` range with `Intl.NumberFormat.formatRange`. */
export function format_number_range(
	start: number,
	end: number,
	locale?: string,
	options?: Intl.NumberFormatOptions
): string {
	if (!Number.isFinite(start) || !Number.isFinite(end)) return '';
	try {
		const fmt = new Intl.NumberFormat(locale, options);
		if ('formatRange' in fmt && typeof fmt.formatRange === 'function') {
			return fmt.formatRange(start, end);
		}
		return `${fmt.format(start)} – ${fmt.format(end)}`;
	} catch {
		return `${start} – ${end}`;
	}
}
