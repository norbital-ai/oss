import { Schema } from 'effect';

/** Semantic CSS variables shared by Fuselage's shell and application components. */
export const THEME_TOKENS = [
	'background',
	'foreground',
	'card',
	'card-foreground',
	'popover',
	'popover-foreground',
	'primary',
	'primary-foreground',
	'secondary',
	'secondary-foreground',
	'muted',
	'muted-foreground',
	'accent',
	'accent-foreground',
	'surface-canvas',
	'surface-card',
	'surface-popover',
	'surface-muted',
	'surface-subtle',
	'surface-track',
	'surface-active',
	'surface-hover',
	'surface-input',
	'surface-lane',
	'content-primary',
	'content-secondary',
	'content-tertiary',
	'border-subtle',
	'border-control',
	'border-active',
	'destructive',
	'destructive-foreground',
	'success',
	'success-foreground',
	'info',
	'info-foreground',
	'warning',
	'warning-foreground',
	'tone-success-bg',
	'tone-success-border',
	'tone-success-text',
	'tone-warning-bg',
	'tone-warning-border',
	'tone-warning-text',
	'tone-info-bg',
	'tone-info-border',
	'tone-info-text',
	'tone-destructive-bg',
	'tone-destructive-border',
	'tone-destructive-text',
	'border',
	'input',
	'ring',
	'chart-1',
	'chart-2',
	'chart-3',
	'chart-4',
	'chart-5',
	'sidebar',
	'sidebar-foreground',
	'sidebar-primary',
	'sidebar-primary-foreground',
	'sidebar-accent',
	'sidebar-accent-foreground',
	'sidebar-border',
	'sidebar-ring',
	'brand',
	'brand-foreground',
	'brand-text',
	'brand-muted',
	'brand-50',
	'brand-100',
	'brand-200',
	'brand-300',
	'brand-400',
	'brand-500',
	'brand-600',
	'brand-700',
	'brand-800',
	'brand-900',
	'brand-950',
	'font-sans',
	'font-mono',
	'radius'
] as const;

/** Curated surface palettes: `warm` (Cream/Midnight default), `neutral` (Slate/Obsidian), `crisp` (White/Black). */
export const THEME_PALETTES = ['warm', 'neutral', 'crisp'] as const;
/** Named surface palette preset (`'warm'`, `'neutral'`, or `'crisp'`). */
export type ThemePalette = (typeof THEME_PALETTES)[number];

/** Curated brand accent presets; a hex `#rrggbb` is also accepted and auto-derived for light and dark modes. */
export const THEME_ACCENTS = [
	'orange',
	'blue',
	'emerald',
	'violet',
	'rose',
	'amber',
	'teal',
	'indigo',
	'slate'
] as const;
/** Named brand accent preset. */
export type ThemeAccentPreset = (typeof THEME_ACCENTS)[number];
/** Brand accent preset name or 6-digit `#rrggbb` hex colour. */
export type ThemeAccent = ThemeAccentPreset | `#${string}`;

/** Workspace corner geometry preset: `sharp` (4px controls), `default` (6px controls), `soft` (8px controls). */
export const THEME_RADII = ['sharp', 'default', 'soft'] as const;
/** Named workspace corner radius preset (`'sharp'`, `'default'`, or `'soft'`). */
export type ThemeRadius = (typeof THEME_RADII)[number];

/** A partial theme: omitted variables keep Fuselage's defaults. Values are CSS colours, font stacks or a radius length. */
export type ThemeTokens = Partial<Record<(typeof THEME_TOKENS)[number], string>>;

/**
 * Runtime workspace visual theme kept in `sys_config` under `'theme'` and applied inline with zero FOUC.
 * High-level knobs (`palette`, `accent`, `radius`) restyle every surface and component; `light` and `dark`
 * token overrides layer cleanly on top when finer control is needed.
 */
export type WorkspaceTheme = {
	palette?: ThemePalette;
	accent?: ThemeAccent;
	radius?: ThemeRadius;
	light?: ThemeTokens;
	dark?: ThemeTokens;
};

/** Partial update accepted by `ctx.settings.set_theme(...)`: `null` clears a knob or token, `reset: true` starts from defaults. */
export type WorkspaceThemeUpdate = {
	readonly palette?: ThemePalette | null;
	readonly accent?: ThemeAccent | null;
	readonly radius?: ThemeRadius | null;
	readonly light?: Partial<Record<(typeof THEME_TOKENS)[number], string | null>> | null;
	readonly dark?: Partial<Record<(typeof THEME_TOKENS)[number], string | null>> | null;
	readonly reset?: boolean;
};

/** Style element id injected into `<head>` for the active workspace's runtime theme. */
export const WORKSPACE_THEME_STYLE_ID = 'fuselage-runtime-theme';

type ModeMap = { light: ThemeTokens; dark: ThemeTokens };

const PALETTE_PRESETS: Record<ThemePalette, ModeMap> = {
	warm: { light: {}, dark: {} },
	neutral: {
		light: {
			background: '#f4f5f7',
			foreground: '#181a1f',
			card: '#ffffff',
			'card-foreground': '#181a1f',
			popover: '#ffffff',
			'popover-foreground': '#181a1f',
			primary: '#181a1f',
			'primary-foreground': '#ffffff',
			secondary: '#e8eaee',
			'secondary-foreground': '#181a1f',
			muted: '#eceef2',
			'muted-foreground': '#646b78',
			accent: '#e2e5eb',
			'accent-foreground': '#181a1f',
			border: 'oklab(0.22 -0.005 -0.014 / 0.1)',
			input: 'oklab(0.22 -0.005 -0.014 / 0.14)',
			sidebar: '#fafbfc',
			'sidebar-foreground': '#181a1f',
			'sidebar-primary': '#181a1f',
			'sidebar-primary-foreground': '#ffffff',
			'sidebar-accent': '#eceef2',
			'sidebar-accent-foreground': '#181a1f',
			'sidebar-border': 'oklab(0.22 -0.005 -0.014 / 0.1)'
		},
		dark: {
			background: '#0b0d11',
			foreground: '#f1f3f7',
			card: '#12151c',
			'card-foreground': '#f1f3f7',
			popover: '#181c25',
			'popover-foreground': '#f1f3f7',
			primary: '#ffffff',
			'primary-foreground': '#0b0d11',
			secondary: '#181c25',
			'secondary-foreground': '#cfd5e2',
			muted: '#181c25',
			'muted-foreground': '#8b93a5',
			accent: '#232936',
			'accent-foreground': '#f1f3f7',
			border: '#252b37',
			input: '#2d3443',
			sidebar: '#0d1016',
			'sidebar-foreground': '#f1f3f7',
			'sidebar-primary': '#ffffff',
			'sidebar-primary-foreground': '#0b0d11',
			'sidebar-accent': '#181c25',
			'sidebar-accent-foreground': '#f1f3f7',
			'sidebar-border': '#252b37'
		}
	},
	crisp: {
		light: {
			background: '#ffffff',
			foreground: '#09090b',
			card: '#fafafa',
			'card-foreground': '#09090b',
			popover: '#ffffff',
			'popover-foreground': '#09090b',
			primary: '#09090b',
			'primary-foreground': '#ffffff',
			secondary: '#f4f4f5',
			'secondary-foreground': '#09090b',
			muted: '#f4f4f5',
			'muted-foreground': '#71717a',
			accent: '#e4e4e7',
			'accent-foreground': '#09090b',
			border: '#e4e4e7',
			input: '#d4d4d8',
			sidebar: '#fafafa',
			'sidebar-foreground': '#09090b',
			'sidebar-primary': '#09090b',
			'sidebar-primary-foreground': '#ffffff',
			'sidebar-accent': '#f4f4f5',
			'sidebar-accent-foreground': '#09090b',
			'sidebar-border': '#e4e4e7'
		},
		dark: {
			background: '#000000',
			foreground: '#fafafa',
			card: '#09090b',
			'card-foreground': '#fafafa',
			popover: '#111113',
			'popover-foreground': '#fafafa',
			primary: '#ffffff',
			'primary-foreground': '#09090b',
			secondary: '#18181b',
			'secondary-foreground': '#d4d4d8',
			muted: '#18181b',
			'muted-foreground': '#a1a1aa',
			accent: '#27272a',
			'accent-foreground': '#fafafa',
			border: '#27272a',
			input: '#3f3f46',
			sidebar: '#050507',
			'sidebar-foreground': '#fafafa',
			'sidebar-primary': '#ffffff',
			'sidebar-primary-foreground': '#09090b',
			'sidebar-accent': '#18181b',
			'sidebar-accent-foreground': '#fafafa',
			'sidebar-border': '#27272a'
		}
	}
};

const accentTokens = (
	lightBrand: string,
	lightText: string,
	lightMuted: string,
	lightFg: string,
	darkBrand: string,
	darkMuted: string,
	darkFg: string
): ModeMap => ({
	light: {
		brand: lightBrand,
		'brand-500': lightBrand,
		'brand-700': lightText,
		'brand-text': lightText,
		'brand-muted': lightMuted,
		'brand-foreground': lightFg,
		'chart-1': lightBrand,
		ring: lightBrand,
		'sidebar-ring': lightBrand
	},
	dark: {
		brand: darkBrand,
		'brand-500': darkBrand,
		'brand-text': darkBrand,
		'brand-muted': darkMuted,
		'brand-foreground': darkFg,
		'chart-1': darkBrand,
		ring: darkBrand,
		'sidebar-ring': darkBrand
	}
});

const ACCENT_PRESETS: Record<ThemeAccentPreset, ModeMap> = {
	orange: { light: {}, dark: {} },
	blue: accentTokens(
		'oklch(0.58 0.19 258)',
		'oklch(0.47 0.19 260)',
		'oklch(0.95 0.03 254)',
		'#ffffff',
		'oklch(0.71 0.16 254)',
		'oklch(0.25 0.06 258)',
		'#08090a'
	),
	emerald: accentTokens(
		'oklch(0.56 0.15 162)',
		'oklch(0.45 0.14 164)',
		'oklch(0.95 0.03 162)',
		'#ffffff',
		'oklch(0.73 0.15 162)',
		'oklch(0.24 0.05 164)',
		'#08090a'
	),
	violet: accentTokens(
		'oklch(0.56 0.21 292)',
		'oklch(0.46 0.21 292)',
		'oklch(0.95 0.03 292)',
		'#ffffff',
		'oklch(0.72 0.17 292)',
		'oklch(0.25 0.07 292)',
		'#08090a'
	),
	rose: accentTokens(
		'oklch(0.58 0.21 12)',
		'oklch(0.47 0.2 12)',
		'oklch(0.96 0.03 12)',
		'#ffffff',
		'oklch(0.72 0.18 14)',
		'oklch(0.25 0.07 12)',
		'#08090a'
	),
	amber: accentTokens(
		'oklch(0.68 0.16 74)',
		'oklch(0.51 0.15 62)',
		'oklch(0.96 0.04 86)',
		'#08090a',
		'oklch(0.8 0.16 80)',
		'oklch(0.26 0.06 72)',
		'#08090a'
	),
	teal: accentTokens(
		'oklch(0.55 0.12 186)',
		'oklch(0.45 0.11 186)',
		'oklch(0.95 0.03 184)',
		'#ffffff',
		'oklch(0.74 0.13 184)',
		'oklch(0.24 0.05 186)',
		'#08090a'
	),
	indigo: accentTokens(
		'oklch(0.54 0.21 274)',
		'oklch(0.44 0.21 274)',
		'oklch(0.95 0.03 274)',
		'#ffffff',
		'oklch(0.7 0.16 274)',
		'oklch(0.25 0.07 274)',
		'#08090a'
	),
	slate: accentTokens(
		'oklch(0.42 0.03 256)',
		'oklch(0.35 0.03 256)',
		'oklch(0.94 0.01 256)',
		'#ffffff',
		'oklch(0.78 0.03 256)',
		'oklch(0.24 0.02 256)',
		'#08090a'
	)
};

const RADIUS_PRESETS: Record<ThemeRadius, string | undefined> = {
	sharp: '0.5rem',
	default: undefined,
	soft: '1rem'
};

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function hexLuminance(hex: string): number {
	const channel = (offset: number) => {
		const s = parseInt(hex.slice(offset, offset + 2), 16) / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function hexAccentTokens(hex: string): ModeMap {
	const fg = hexLuminance(hex) > 0.36 ? '#08090a' : '#ffffff';
	const darkBrand = `color-mix(in oklab, ${hex} 78%, white)`;
	return accentTokens(
		hex,
		`color-mix(in oklab, ${hex} 82%, black)`,
		`color-mix(in oklab, ${hex} 12%, white)`,
		fg,
		darkBrand,
		`color-mix(in oklab, ${hex} 24%, black)`,
		'#08090a'
	);
}

const allowed = new Set<string>(THEME_TOKENS);
const accentPresets = new Set<string>(THEME_ACCENTS);

const CSS_HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const CSS_RADIUS_LENGTH = /^(?:0|\d+(?:\.\d+)?(?:px|rem|em|%))$/;
const CSS_NUMBER_OR_UNIT = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:%|deg|rad|grad|turn)?$/i;
const CSS_PERCENTAGE = /^(?:\d+(?:\.\d+)?|\.\d+)%$/;
const COLOR_MIX_METHOD =
	/^in\s+(?:srgb|srgb-linear|display-p3|a98-rgb|prophoto-rgb|rec2020|lab|oklab|xyz|xyz-d50|xyz-d65|(?:hsl|hwb|lch|oklch)(?:\s+(?:shorter|longer|increasing|decreasing)\s+hue)?)$/i;
const COLOR_FUNCTIONS = new Set([
	'rgb',
	'rgba',
	'hsl',
	'hsla',
	'hwb',
	'lab',
	'lch',
	'oklab',
	'oklch'
]);
const CSS_NAMED_COLORS = new Set([
	'transparent',
	'currentcolor',
	'aliceblue',
	'antiquewhite',
	'aqua',
	'aquamarine',
	'azure',
	'beige',
	'bisque',
	'black',
	'blanchedalmond',
	'blue',
	'blueviolet',
	'brown',
	'burlywood',
	'cadetblue',
	'chartreuse',
	'chocolate',
	'coral',
	'cornflowerblue',
	'cornsilk',
	'crimson',
	'cyan',
	'darkblue',
	'darkcyan',
	'darkgoldenrod',
	'darkgray',
	'darkgreen',
	'darkgrey',
	'darkkhaki',
	'darkmagenta',
	'darkolivegreen',
	'darkorange',
	'darkorchid',
	'darkred',
	'darksalmon',
	'darkseagreen',
	'darkslateblue',
	'darkslategray',
	'darkslategrey',
	'darkturquoise',
	'darkviolet',
	'deeppink',
	'deepskyblue',
	'dimgray',
	'dimgrey',
	'dodgerblue',
	'firebrick',
	'floralwhite',
	'forestgreen',
	'fuchsia',
	'gainsboro',
	'ghostwhite',
	'gold',
	'goldenrod',
	'gray',
	'green',
	'greenyellow',
	'grey',
	'honeydew',
	'hotpink',
	'indianred',
	'indigo',
	'ivory',
	'khaki',
	'lavender',
	'lavenderblush',
	'lawngreen',
	'lemonchiffon',
	'lightblue',
	'lightcoral',
	'lightcyan',
	'lightgoldenrodyellow',
	'lightgray',
	'lightgreen',
	'lightgrey',
	'lightpink',
	'lightsalmon',
	'lightseagreen',
	'lightskyblue',
	'lightslategray',
	'lightslategrey',
	'lightsteelblue',
	'lightyellow',
	'lime',
	'limegreen',
	'linen',
	'magenta',
	'maroon',
	'mediumaquamarine',
	'mediumblue',
	'mediumorchid',
	'mediumpurple',
	'mediumseagreen',
	'mediumslateblue',
	'mediumspringgreen',
	'mediumturquoise',
	'mediumvioletred',
	'midnightblue',
	'mintcream',
	'mistyrose',
	'moccasin',
	'navajowhite',
	'navy',
	'oldlace',
	'olive',
	'olivedrab',
	'orange',
	'orangered',
	'orchid',
	'palegoldenrod',
	'palegreen',
	'paleturquoise',
	'palevioletred',
	'papayawhip',
	'peachpuff',
	'peru',
	'pink',
	'plum',
	'powderblue',
	'purple',
	'rebeccapurple',
	'red',
	'rosybrown',
	'royalblue',
	'saddlebrown',
	'salmon',
	'sandybrown',
	'seagreen',
	'seashell',
	'sienna',
	'silver',
	'skyblue',
	'slateblue',
	'slategray',
	'slategrey',
	'snow',
	'springgreen',
	'steelblue',
	'tan',
	'teal',
	'thistle',
	'tomato',
	'turquoise',
	'violet',
	'wheat',
	'white',
	'whitesmoke',
	'yellow',
	'yellowgreen'
]);

const splitTopLevel = (text: string, separator: ',' | ' '): string[] | null => {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === '(') depth++;
		else if (ch === ')') {
			depth--;
			if (depth < 0) return null;
		} else if (depth === 0) {
			const isSep = separator === ',' ? ch === ',' : /\s/.test(ch ?? '');
			if (isSep) {
				const segment = text.slice(start, i).trim();
				if (separator === ',') parts.push(segment);
				else if (segment.length > 0) parts.push(segment);
				start = i + 1;
			}
		}
	}
	if (depth !== 0) return null;
	const tail = text.slice(start).trim();
	if (separator === ',') parts.push(tail);
	else if (tail.length > 0) parts.push(tail);
	return parts;
};

const isValidColorMixStop = (raw: string, depth: number): boolean => {
	const parts = splitTopLevel(raw.trim(), ' ');
	if (parts === null || parts.length === 0 || parts.length > 2) return false;
	if (parts.length === 1) return isValidCssColor(parts[0] ?? '', depth + 1);
	const [first = '', second = ''] = parts;
	return (
		(isValidCssColor(first, depth + 1) && CSS_PERCENTAGE.test(second)) ||
		(CSS_PERCENTAGE.test(first) && isValidCssColor(second, depth + 1))
	);
};

const isValidCssColor = (raw: string, depth = 0): boolean => {
	if (depth > 3) return false;
	const text = raw.trim();
	if (text.length === 0 || text.length > 512) return false;
	if (/[\\"';{}@<>\u0000-\u001f\u007f]/.test(text) || text.includes('/*')) return false;
	if (CSS_HEX_COLOR.test(text)) return true;
	const lower = text.toLowerCase();
	if (CSS_NAMED_COLORS.has(lower)) return true;
	const open = text.indexOf('(');
	if (open <= 0 || !text.endsWith(')')) return false;
	const fn = lower.slice(0, open);
	const inner = text.slice(open + 1, -1).trim();
	if (inner.length === 0) return false;
	if (fn === 'color-mix') {
		const args = splitTopLevel(inner, ',');
		if (args === null || args.length !== 3) return false;
		const [method = '', stop1 = '', stop2 = ''] = args;
		return (
			COLOR_MIX_METHOD.test(method) &&
			isValidColorMixStop(stop1, depth) &&
			isValidColorMixStop(stop2, depth)
		);
	}
	if (!COLOR_FUNCTIONS.has(fn)) return false;
	if (/[()]/.test(inner)) return false;
	const slashParts = inner.split('/');
	if (slashParts.length > 2) return false;
	const channels = (slashParts[0] ?? '')
		.split(/[\s,]+/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	const alpha =
		slashParts.length === 2
			? (slashParts[1] ?? '')
					.trim()
					.split(/\s+/)
					.filter((part) => part.length > 0)
			: [];
	if (slashParts.length === 2) {
		if (channels.length !== 3 || alpha.length !== 1) return false;
	} else if (channels.length !== 3 && channels.length !== 4) {
		return false;
	}
	const isChannel = (token: string) =>
		token.toLowerCase() === 'none' || CSS_NUMBER_OR_UNIT.test(token);
	return channels.every(isChannel) && alpha.every(isChannel);
};

const FONT_QUOTED_DOUBLE = /^"[A-Za-z0-9 _.-]+"$/;
const FONT_QUOTED_SINGLE = /^'[A-Za-z0-9 _.-]+'$/;
const FONT_UNQUOTED = /^[A-Za-z_-][A-Za-z0-9 _-]*$/;

const isValidFontFamily = (raw: string): boolean => {
	const text = raw.trim();
	if (text.length === 0 || text.length > 512) return false;
	if (/[\\();{}@<>:!\u0000-\u001f\u007f]/.test(text) || text.includes('/*')) return false;
	const families = text.split(',').map((part) => part.trim());
	if (families.length === 0) return false;
	return families.every(
		(item) =>
			FONT_UNQUOTED.test(item) || FONT_QUOTED_DOUBLE.test(item) || FONT_QUOTED_SINGLE.test(item)
	);
};

const isValidThemeToken = (key: string, raw: string): boolean => {
	if (!allowed.has(key) || raw.length > 512) return false;
	const text = raw.trim();
	if (text.length === 0) return false;
	if (key === 'radius') return CSS_RADIUS_LENGTH.test(text);
	if (key === 'font-sans' || key === 'font-mono') return isValidFontFamily(text);
	return isValidCssColor(text);
};

const tokens = Schema.Record(Schema.String, Schema.String).check(
	Schema.makeFilter((values) =>
		Object.entries(values).every(([key, val]) => isValidThemeToken(key, val))
	)
);
const tokensUpdate = Schema.Record(Schema.String, Schema.NullOr(Schema.String)).check(
	Schema.makeFilter((values) =>
		Object.entries(values).every(([key, val]) => val === null || isValidThemeToken(key, val))
	)
);
const AccentSchema = Schema.String.check(
	Schema.makeFilter((text) => accentPresets.has(text) || HEX_COLOR.test(text))
);

/** Validated runtime theme stored in `sys_config` under `'theme'`, never arbitrary declarations or remote resources. */
export const WorkspaceThemeData = Schema.Struct({
	palette: Schema.optionalKey(Schema.Literals(THEME_PALETTES)),
	accent: Schema.optionalKey(AccentSchema),
	radius: Schema.optionalKey(Schema.Literals(THEME_RADII)),
	light: Schema.optionalKey(tokens),
	dark: Schema.optionalKey(tokens)
});
export type WorkspaceThemeDataType = typeof WorkspaceThemeData.Type;

/** Validated input to `set_theme` (partial merge; `null` clears a knob or token, `reset: true` starts from defaults). */
export const SetThemeInput = Schema.Struct({
	palette: Schema.optionalKey(Schema.NullOr(Schema.Literals(THEME_PALETTES))),
	accent: Schema.optionalKey(Schema.NullOr(AccentSchema)),
	radius: Schema.optionalKey(Schema.NullOr(Schema.Literals(THEME_RADII))),
	light: Schema.optionalKey(Schema.NullOr(tokensUpdate)),
	dark: Schema.optionalKey(Schema.NullOr(tokensUpdate)),
	reset: Schema.optionalKey(Schema.Boolean)
});
export type SetThemeInput = typeof SetThemeInput.Type;

/** Baseline light/dark token values matching `@norbital-ai/ui/base.css` defaults for the Appearance editor pickers. */
export const DEFAULT_THEME_TOKENS: Readonly<
	Record<'light' | 'dark', Readonly<Record<string, string>>>
> = {
	light: {
		background: '#fdfdfc',
		foreground: '#181816',
		card: '#ffffff',
		'card-foreground': '#181816',
		popover: '#ffffff',
		'popover-foreground': '#181816',
		primary: '#181816',
		'primary-foreground': '#fdfdfc',
		secondary: '#efefee',
		'secondary-foreground': '#181816',
		muted: '#f4f4f3',
		'muted-foreground': '#60615f',
		accent: '#e9e9e8',
		'accent-foreground': '#181816',
		border: '#e5e5e3',
		input: '#dcdcd9',
		ring: '#b9440a',
		brand: '#f06a24',
		'brand-foreground': '#08090a',
		sidebar: '#fafaf9',
		'sidebar-foreground': '#181816',
		'sidebar-accent': '#efefee',
		'sidebar-border': '#e8e8e6',
		destructive: '#cf2d56',
		success: '#1f8a65',
		warning: '#d6a43e',
		info: '#3d7be0',
		'chart-1': '#e8682b',
		'chart-2': '#2a9d8f',
		'chart-3': '#2f5d73',
		'chart-4': '#e6b84c',
		'chart-5': '#e89b3c',
		radius: '0.75rem'
	},
	dark: {
		background: '#08090a',
		foreground: '#f7f8f8',
		card: '#0f1011',
		'card-foreground': '#f7f8f8',
		popover: '#161718',
		'popover-foreground': '#f7f8f8',
		primary: '#f7f8f8',
		'primary-foreground': '#08090a',
		secondary: '#161718',
		'secondary-foreground': '#d0d6e0',
		muted: '#161718',
		'muted-foreground': '#8a8f98',
		accent: '#23252a',
		'accent-foreground': '#f7f8f8',
		border: '#23252a',
		input: '#2a2c30',
		ring: '#f06a24',
		brand: '#f06a24',
		'brand-foreground': '#08090a',
		sidebar: '#0a0b0c',
		'sidebar-foreground': '#f7f8f8',
		'sidebar-accent': '#161718',
		'sidebar-border': '#23252a',
		destructive: '#e5486e',
		success: '#2ca97c',
		warning: '#e0b354',
		info: '#5b95f0',
		'chart-1': '#f07c41',
		'chart-2': '#3bb3a5',
		'chart-3': '#5487a1',
		'chart-4': '#ecc466',
		'chart-5': '#eea852',
		radius: '0.75rem'
	}
};

/** Representative hex swatch colours for the 9 curated accent presets. */
export const ACCENT_SWATCHES: Readonly<Record<ThemeAccentPreset, string>> = {
	orange: '#ea6c28',
	blue: '#2563eb',
	emerald: '#059669',
	violet: '#7c3aed',
	rose: '#e11d48',
	amber: '#d97706',
	teal: '#0d9488',
	indigo: '#4f46e5',
	slate: '#475569'
};

/** Curated starter presets for Organization → Appearance (inspired by tweakcn). */
export const THEME_PRESETS: readonly {
	readonly id: string;
	readonly name: string;
	readonly swatches: readonly [string, string, string, string];
	readonly theme: WorkspaceThemeDataType | null;
}[] = [
	{
		id: 'default',
		name: 'Warm Paper',
		swatches: ['#fdfdfc', '#f4f4f3', '#ea6c28', '#181816'],
		theme: null
	},
	{
		id: 'slate',
		name: 'Slate',
		swatches: ['#f4f5f7', '#e8eaee', '#475569', '#181a1f'],
		theme: { palette: 'neutral', accent: 'slate', radius: 'default' }
	},
	{
		id: 'crisp',
		name: 'Crisp Mono',
		swatches: ['#ffffff', '#f4f4f5', '#09090b', '#09090b'],
		theme: { palette: 'crisp', accent: 'slate', radius: 'sharp' }
	},
	{
		id: 'ocean',
		name: 'Ocean Blue',
		swatches: ['#f4f5f7', '#ffffff', '#1467a6', '#181a1f'],
		theme: {
			palette: 'neutral',
			accent: '#1467a6',
			light: { primary: '#1467a6', 'primary-foreground': '#ffffff' },
			dark: { primary: '#3b8fd4', 'primary-foreground': '#0b0e13' }
		}
	},
	{
		id: 'forest',
		name: 'Forest',
		swatches: ['#fdfdfc', '#f4f4f3', '#059669', '#181816'],
		theme: { palette: 'warm', accent: 'emerald', radius: 'default' }
	},
	{
		id: 'indigo',
		name: 'Indigo Studio',
		swatches: ['#f4f5f7', '#ffffff', '#4f46e5', '#181a1f'],
		theme: { palette: 'neutral', accent: 'indigo', radius: 'soft' }
	},
	{
		id: 'rose',
		name: 'Rose Editorial',
		swatches: ['#fdfdfc', '#f4f4f3', '#e11d48', '#181816'],
		theme: { palette: 'warm', accent: 'rose', radius: 'soft' }
	},
	{
		id: 'amber',
		name: 'Amber Ledger',
		swatches: ['#fdfdfc', '#f4f4f3', '#d97706', '#181816'],
		theme: { palette: 'warm', accent: 'amber', radius: 'sharp' }
	}
];

const cleanTokens = (
	record: Readonly<Record<string, string>> | undefined
): Record<string, string> | undefined => {
	if (record === undefined) return undefined;
	const entries = Object.entries(record)
		.map(([k, v]) => [k, v.trim()] as const)
		.filter(([k, v]) => isValidThemeToken(k, v))
		.sort(([a], [b]) => a.localeCompare(b));
	return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

/** Canonical form of a runtime theme: drops default-equivalent knobs and empty maps; returns `null` for pure default. */
export function normalizeWorkspaceTheme(
	theme: WorkspaceThemeDataType | null | undefined
): WorkspaceThemeDataType | null {
	if (theme === null || theme === undefined) return null;
	const palette =
		theme.palette !== undefined && theme.palette !== 'warm' ? theme.palette : undefined;
	const accent = theme.accent !== undefined && theme.accent !== 'orange' ? theme.accent : undefined;
	const radius =
		theme.radius !== undefined && theme.radius !== 'default' ? theme.radius : undefined;
	const light = cleanTokens(theme.light);
	const dark = cleanTokens(theme.dark);
	if (
		palette === undefined &&
		accent === undefined &&
		radius === undefined &&
		light === undefined &&
		dark === undefined
	)
		return null;
	return {
		...(palette === undefined ? {} : { palette }),
		...(accent === undefined ? {} : { accent }),
		...(radius === undefined ? {} : { radius }),
		...(light === undefined ? {} : { light }),
		...(dark === undefined ? {} : { dark })
	};
}

const mergeModeTokens = (
	base: Readonly<Record<string, string>> | undefined,
	patch: Readonly<Record<string, string | null>> | null | undefined
): Record<string, string> | undefined => {
	if (patch === null) return undefined;
	if (patch === undefined) return base === undefined ? undefined : { ...base };
	const out: Record<string, string> = { ...(base ?? {}) };
	for (const [k, v] of Object.entries(patch)) {
		if (v === null) delete out[k];
		else out[k] = v;
	}
	return Object.keys(out).length === 0 ? undefined : out;
};

/** Applies a `set_theme` update to the stored runtime theme and returns the canonical result (`null` = default). */
export function mergeWorkspaceTheme(
	current: WorkspaceThemeDataType | null,
	patch: SetThemeInput
): WorkspaceThemeDataType | null {
	const base = patch.reset === true ? null : current;
	const palette = patch.palette === null ? undefined : (patch.palette ?? base?.palette);
	const accent = patch.accent === null ? undefined : (patch.accent ?? base?.accent);
	const radius = patch.radius === null ? undefined : (patch.radius ?? base?.radius);
	const light = mergeModeTokens(base?.light, patch.light);
	const dark = mergeModeTokens(base?.dark, patch.dark);
	return normalizeWorkspaceTheme({
		...(palette === undefined ? {} : { palette }),
		...(accent === undefined ? {} : { accent }),
		...(radius === undefined ? {} : { radius }),
		...(light === undefined ? {} : { light }),
		...(dark === undefined ? {} : { dark })
	});
}

const isAccentPreset = (value: string): value is ThemeAccentPreset => accentPresets.has(value);

/** Resolves the CSS variable overrides emitted for one color mode (`light` or `dark`). */
export function resolveThemeTokens(
	theme: WorkspaceThemeDataType | null | undefined,
	mode: 'light' | 'dark'
): Record<string, string> {
	if (theme === null || theme === undefined) return {};
	const out: Record<string, string> = {};
	const radius =
		theme.radius !== undefined && Object.hasOwn(RADIUS_PRESETS, theme.radius)
			? RADIUS_PRESETS[theme.radius]
			: undefined;
	if (radius !== undefined) out['radius'] = radius;
	if (theme.palette !== undefined && Object.hasOwn(PALETTE_PRESETS, theme.palette))
		Object.assign(out, PALETTE_PRESETS[theme.palette][mode]);
	if (theme.accent !== undefined) {
		if (isAccentPreset(theme.accent)) {
			Object.assign(out, ACCENT_PRESETS[theme.accent][mode]);
		} else if (HEX_COLOR.test(theme.accent)) {
			Object.assign(out, hexAccentTokens(theme.accent)[mode]);
		}
	}
	const explicit = theme[mode];
	if (explicit !== undefined) {
		for (const [key, raw] of Object.entries(explicit)) {
			if (typeof raw !== 'string') continue;
			const trimmed = raw.trim();
			if (isValidThemeToken(key, trimmed)) out[key] = trimmed;
		}
	}
	return out;
}

/** Stable, workspace-local CSS; variables inherit into portals and respect the viewer's light/dark choice. */
export function theme_css(theme: WorkspaceThemeDataType | null | undefined): string {
	if (theme === null || theme === undefined) return '';
	return (['light', 'dark'] as const)
		.map((mode) => {
			const values = resolveThemeTokens(theme, mode);
			const entries = Object.entries(values)
				.filter(([name, val]) => isValidThemeToken(name, val))
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
			if (entries.length === 0) return '';
			return `${mode === 'light' ? ':root:not(.dark)' : ':root.dark,:root .dark'}{${entries
				.map(([name, val]) => `--${name}:${val};`)
				.join('')}}\n`;
		})
		.join('');
}
