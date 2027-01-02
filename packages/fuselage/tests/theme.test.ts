import { describe, expect, it } from '@effect/vitest';
import { Effect, Option, Schema } from 'effect';
import {
	mergeWorkspaceTheme,
	normalizeWorkspaceTheme,
	THEME_PRESETS,
	theme_css,
	WorkspaceThemeData,
	type WorkspaceThemeDataType
} from '../src/decl/theme.ts';
import { cachedWorkspaceTheme, saveWorkspaceTheme, workspaceTheme } from '../src/engine/theme.ts';
import { decode_identity } from '../src/engine/write/pack.ts';
import type { TenantDbShape } from '../src/engine/db/tenant-db.ts';

it('keeps omitted theme defaults and emits deterministic light/dark overrides', () => {
	expect(theme_css(undefined)).toBe('');
	expect(theme_css({ palette: 'warm', accent: 'orange', radius: 'default' })).toBe('');
	expect(
		theme_css({ light: { ring: '#124c8c', primary: '#124c8c' }, dark: { primary: '#9cc4ff' } })
	).toBe(
		':root:not(.dark){--primary:#124c8c;--ring:#124c8c;}\n:root.dark,:root .dark{--primary:#9cc4ff;}\n'
	);
});

it('compiles high-level palette, accent, and radius knobs with light/dark overrides layered on top', () => {
	const css = theme_css({
		palette: 'neutral',
		accent: 'emerald',
		radius: 'sharp',
		dark: { background: '#05070a' }
	});
	expect(css).toContain(':root:not(.dark){');
	expect(css).toContain('--background:#f4f5f7;');
	expect(css).toContain('--radius:0.5rem;');
	expect(css).toContain('--brand:oklch(0.56 0.15 162);');
	expect(css).toContain('--chart-1:oklch(0.56 0.15 162);');
	expect(css).toContain(':root.dark,:root .dark{');
	// explicit dark override wins over preset
	expect(css).toContain('--background:#05070a;');
	expect(css).toContain('--brand:oklch(0.73 0.15 162);');
	expect(css).toContain('--chart-1:oklch(0.73 0.15 162);');
});

it('derives contrast-safe light and dark brand and chart-1 tokens from hex accents while keeping explicit chart-1 overrides', () => {
	const darkHex = theme_css({ accent: '#1467a6' });
	expect(darkHex).toContain('--brand:#1467a6;');
	expect(darkHex).toContain('--chart-1:#1467a6;');
	expect(darkHex).toContain('--brand-foreground:#ffffff;');
	expect(darkHex).toContain('--brand:color-mix(in oklab, #1467a6 78%, white);');
	expect(darkHex).toContain('--chart-1:color-mix(in oklab, #1467a6 78%, white);');

	const lightHex = theme_css({ accent: '#f5d042' });
	expect(lightHex).toContain('--brand:#f5d042;');
	expect(lightHex).toContain('--brand-foreground:#08090a;');

	const customChart = theme_css({ accent: '#1467a6', dark: { 'chart-1': '#22c55e' } });
	expect(customChart).toContain('--chart-1:#22c55e;');
	// Full brand-50..950 ramp follows the selected accent instead of remaining default orange.
	for (const step of ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950']) {
		expect(darkHex).toContain(`--brand-${step}:`);
	}
});

it('ships cohesive, schema-valid theme presets with distinct light and dark surface, sidebar, and primary tokens', () => {
	const compiled = new Set<string>();
	for (const preset of THEME_PRESETS) {
		if (preset.theme === null) {
			expect(theme_css(preset.theme)).toBe('');
			continue;
		}
		expect(Schema.is(WorkspaceThemeData)(preset.theme), preset.id).toBe(true);
		const css = theme_css(preset.theme);
		expect(css, preset.id).toContain(':root:not(.dark){');
		expect(css, preset.id).toContain(':root.dark,:root .dark{');
		expect(css, preset.id).toContain('--primary:');
		expect(css, preset.id).toContain('--sidebar:');
		expect(compiled.has(css), `duplicate CSS for preset ${preset.id}`).toBe(false);
		compiled.add(css);
	}
});

it('refuses unknown tokens, invalid presets, CSS injection vectors, and non-allowlisted values in both Schema and theme_css', () => {
	for (const theme of [{ palette: 'neon' }, { accent: 'purple' }, { radius: 'huge' }]) {
		expect(Schema.is(WorkspaceThemeData)(theme), JSON.stringify(theme)).toBe(false);
	}

	const invalidTokenThemes: readonly WorkspaceThemeDataType[] = [
		{ accent: '#fff' },
		{ accent: '#123456;color:red' },
		{ accent: '#123456</style>' },
		{ light: { typo: '#fff' } },
		{ light: { primary: '#fff;display:none' } },
		{ dark: { primary: '}body{display:none}' } },
		{ light: { 'font-sans': 'url(https://outside.test/font)' } },
		{ light: { 'font-sans': 'Arial, "Bad\\72Font"' } },
		{ light: { 'font-mono': 'monospace; } body { color: red' } },
		{ light: { radius: 'calc(1rem + 2px)' } },
		{ light: { radius: '1rem; color: red' } },
		{ light: { primary: 'image-set("https://evil.example/a" 1x)' } },
		{ light: { primary: 'u\\72l("https://evil.example/a")' } },
		{ light: { primary: 'cross-fade(url(https://evil.example/a), red)' } },
		{ light: { primary: 'src("https://evil.example/a")' } },
		{ light: { primary: 'var(--primary)' } },
		{ light: { primary: 'expression(alert(1))' } },
		{ dark: { primary: '#fff</style><script>alert(1)</script>' } },
		{ light: { primary: 'color-mix(in oklab, url(https://evil.example/a), white)' } },
		{ dark: { primary: '' } }
	];
	for (const theme of invalidTokenThemes) {
		expect(Schema.is(WorkspaceThemeData)(theme), JSON.stringify(theme)).toBe(false);
		// Defense-in-depth: theme_css() drops every invalid token/preset even when called on unvalidated data
		expect(theme_css(theme), JSON.stringify(theme)).toBe('');
	}

	// Mixed valid + invalid input to theme_css() keeps only allowlisted tokens
	const mixed = theme_css({
		accent: '#123456</style>',
		light: {
			primary: '#124c8c',
			secondary: 'image-set("https://evil.example/a" 1x)',
			accent: 'u\\72l("https://evil.example/a")',
			muted: 'cross-fade(red, blue)',
			border: '</style>',
			radius: '0.5rem',
			'font-sans': "'Geist Variable', Arial, sans-serif",
			'font-mono': '"JetBrains Mono", monospace'
		}
	});
	expect(mixed).toBe(
		`:root:not(.dark){--font-mono:"JetBrains Mono", monospace;--font-sans:'Geist Variable', Arial, sans-serif;--primary:#124c8c;--radius:0.5rem;}\n`
	);

	expect(
		Schema.is(WorkspaceThemeData)({
			palette: 'crisp',
			accent: '#2563eb',
			radius: 'soft',
			light: {
				primary: 'oklch(0.5 0.1 250)',
				ring: 'color-mix(in oklab, #2563eb 80%, white)',
				border: 'rgba(18, 76, 140, 0.2)',
				muted: 'transparent',
				foreground: 'currentColor',
				'surface-card': '#fafafa',
				radius: '0',
				'font-sans': 'Arial, "Segoe UI", sans-serif'
			}
		})
	).toBe(true);
});

describe('runtime workspace theme storage, caching, merging and seed validation', () => {
	it('normalizes default-equivalent themes to null and merges partial set_theme updates cleanly', () => {
		expect(normalizeWorkspaceTheme(null)).toBeNull();
		expect(
			normalizeWorkspaceTheme({ palette: 'warm', accent: 'orange', radius: 'default' })
		).toBeNull();
		expect(normalizeWorkspaceTheme({ light: {}, dark: {} })).toBeNull();

		const step1 = mergeWorkspaceTheme(null, { palette: 'neutral', accent: '#1467a6' });
		expect(step1).toEqual({ palette: 'neutral', accent: '#1467a6' });

		const step2 = mergeWorkspaceTheme(step1, {
			light: { primary: '#1467a6', 'primary-foreground': '#ffffff' }
		});
		expect(step2).toEqual({
			palette: 'neutral',
			accent: '#1467a6',
			light: { primary: '#1467a6', 'primary-foreground': '#ffffff' }
		});

		// Setting a token or knob to null clears just that key
		const step3 = mergeWorkspaceTheme(step2, {
			light: { 'primary-foreground': null },
			palette: null
		});
		expect(step3).toEqual({
			accent: '#1467a6',
			light: { primary: '#1467a6' }
		});

		// reset: true clears everything back to default (null)
		expect(mergeWorkspaceTheme(step3, { reset: true })).toBeNull();
		// reset: true + fields atomically replaces without stale keys
		expect(mergeWorkspaceTheme(step3, { reset: true, palette: 'crisp', radius: 'sharp' })).toEqual({
			palette: 'crisp',
			radius: 'sharp'
		});
	});

	it.effect(
		'caches theme CSS in memory and invalidates immediately on local sys_config writes',
		() =>
			Effect.gen(function* () {
				const kv = new Map<string, string>();
				let reads = 0;
				let writes = 0;
				const db: Pick<TenantDbShape, 'one' | 'write' | 'configWrites'> = {
					configWrites: () => writes,
					one: (schema, statement) =>
						Effect.sync(() => {
							reads++;
							const text = typeof statement === 'string' ? statement : statement.text;
							if (!text.includes("key = 'theme'")) return Option.none();
							const raw = kv.get('theme');
							return raw === undefined
								? Option.none()
								: Option.some(Schema.decodeUnknownSync(schema)({ value: raw }));
						}),
					write: (statement) =>
						Effect.sync(() => {
							writes++;
							const text = typeof statement === 'string' ? statement : statement.text;
							const params = typeof statement === 'string' ? [] : statement.params;
							if (text.startsWith('DELETE')) kv.delete('theme');
							else if (typeof params[0] === 'string') kv.set('theme', params[0]);
							return { rows: [], affected: 1 };
						})
				};

				// Empty start: 1 read, cached on second call
				expect(yield* cachedWorkspaceTheme(db)).toEqual({ theme: null, css: '' });
				expect(yield* cachedWorkspaceTheme(db)).toEqual({ theme: null, css: '' });
				expect(reads).toBe(1);

				// Save theme: configWrites() increments -> instant cache invalidation on next read
				const saved = yield* saveWorkspaceTheme(db, { palette: 'neutral', accent: '#1467a6' });
				expect(saved).toEqual({ palette: 'neutral', accent: '#1467a6' });
				const hit = yield* cachedWorkspaceTheme(db);
				expect(hit.theme).toEqual({ palette: 'neutral', accent: '#1467a6' });
				expect(hit.css).toContain('--brand:#1467a6;');
				expect(reads).toBe(2);
				// Repeated reads hit RAM cache with zero DB queries
				expect((yield* cachedWorkspaceTheme(db)).css).toBe(hit.css);
				expect(reads).toBe(2);

				// Reset to default removes the sys_config row and clears cached CSS immediately
				expect(yield* saveWorkspaceTheme(db, null)).toBeNull();
				expect(yield* workspaceTheme(db)).toBeNull();
				expect(yield* cachedWorkspaceTheme(db)).toEqual({ theme: null, css: '' });
			})
	);

	it('allows seeding sys_config strictly for key "theme" and rejects secrets or invalid theme JSON', () => {
		const stubManifest = { models: {}, policies: {}, integrations: {} };
		const validTheme = JSON.stringify({ palette: 'neutral', accent: '#1467a6' });
		const decoded = decode_identity(stubManifest, {
			sys_config: [{ key: 'theme', value: validTheme }]
		});
		expect(decoded['sys_config']).toEqual([{ key: 'theme', value: validTheme }]);

		expect(() =>
			decode_identity(stubManifest, {
				sys_config: [{ key: 'session', value: '"stolen"' }]
			})
		).toThrow(/only theme may be seeded/);

		expect(() =>
			decode_identity(stubManifest, {
				sys_config: [
					{ key: 'theme', value: JSON.stringify({ light: { primary: 'url(http://evil)' } }) }
				]
			})
		).toThrow(/invalid 'theme' theme JSON/);
	});
});
