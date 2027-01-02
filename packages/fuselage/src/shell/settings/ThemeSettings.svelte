<!--
	Settings → Organization → Appearance (`/workspace/organization/appearance`):
	Runtime workspace visual theme studio. Flat two-pane workbench (inspector rail + scoped live
	preview canvas) with zero card-on-card nesting, synced Light/Dark mode previewing, interactive
	Overview / Board / Table preview tabs, and instant live workspace updates on draft edits.
-->
<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { Effect, Schema } from 'effect';
	import { fork } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import {
		Badge,
		Button,
		Checkbox,
		Icon,
		Input,
		Spinner,
		SteadyLabel,
		toast
	} from '@norbital-ai/ui';
	import { Cluster } from '@norbital-ai/ui/layout';
	import {
		ACCENT_SWATCHES,
		DEFAULT_THEME_TOKENS,
		normalizeWorkspaceTheme,
		resolveThemeTokens,
		THEME_ACCENTS,
		THEME_PALETTES,
		THEME_PRESETS,
		THEME_RADII,
		WorkspaceThemeData,
		type ThemeAccent,
		type ThemePalette,
		type ThemeRadius,
		type WorkspaceThemeDataType
	} from '../../decl/theme.ts';
	import type { Json } from '../../decl/values.ts';
	import { applyWorkspaceTheme, previewWorkspaceTheme } from '../theme.ts';

	let {
		t,
		savedTheme,
		on_save,
		on_theme_change
	}: {
		t: (key: string) => string;
		savedTheme: WorkspaceThemeDataType | null;
		on_save: (input: { [key: string]: Json | undefined }) => Effect.Effect<Json | undefined>;
		on_theme_change?: ((theme: WorkspaceThemeDataType | null) => void) | undefined;
	} = $props();

	type TokenDef = { readonly key: string; readonly label: string };
	type TokenGroup = {
		readonly id: string;
		readonly title: string;
		readonly tokens: readonly TokenDef[];
	};

	const TOKEN_GROUPS: readonly TokenGroup[] = [
		{
			id: 'brand',
			title: 'Primary & brand',
			tokens: [
				{ key: 'primary', label: 'Primary' },
				{ key: 'primary-foreground', label: 'Primary foreground' },
				{ key: 'brand', label: 'Brand accent' },
				{ key: 'brand-foreground', label: 'Brand foreground' },
				{ key: 'ring', label: 'Focus ring' }
			]
		},
		{
			id: 'surfaces',
			title: 'Surfaces & text',
			tokens: [
				{ key: 'background', label: 'Background' },
				{ key: 'foreground', label: 'Foreground' },
				{ key: 'card', label: 'Card' },
				{ key: 'popover', label: 'Popover' },
				{ key: 'secondary', label: 'Secondary / track' },
				{ key: 'muted', label: 'Muted / lane' },
				{ key: 'muted-foreground', label: 'Muted text' },
				{ key: 'accent', label: 'Hover accent' }
			]
		},
		{
			id: 'borders',
			title: 'Borders & inputs',
			tokens: [
				{ key: 'border', label: 'Border' },
				{ key: 'input', label: 'Input border' }
			]
		},
		{
			id: 'sidebar',
			title: 'Sidebar',
			tokens: [
				{ key: 'sidebar', label: 'Sidebar surface' },
				{ key: 'sidebar-foreground', label: 'Sidebar text' },
				{ key: 'sidebar-accent', label: 'Sidebar active' },
				{ key: 'sidebar-border', label: 'Sidebar border' }
			]
		},
		{
			id: 'status',
			title: 'Status & charts',
			tokens: [
				{ key: 'destructive', label: 'Destructive' },
				{ key: 'success', label: 'Success' },
				{ key: 'warning', label: 'Warning' },
				{ key: 'info', label: 'Info' },
				{ key: 'chart-1', label: 'Chart 1' },
				{ key: 'chart-2', label: 'Chart 2' },
				{ key: 'chart-3', label: 'Chart 3' }
			]
		}
	];

	const PALETTE_META: Readonly<
		Record<
			ThemePalette,
			{ readonly label: string; readonly hint: string; readonly chips: readonly [string, string] }
		>
	> = {
		warm: { label: 'Warm', hint: 'Paper & midnight', chips: ['#fdfdfc', '#181816'] },
		neutral: { label: 'Neutral', hint: 'Slate & obsidian', chips: ['#f4f5f7', '#181a1f'] },
		crisp: { label: 'Crisp', hint: 'Pure white & black', chips: ['#ffffff', '#09090b'] }
	};

	const RADIUS_META: Readonly<
		Record<ThemeRadius, { readonly label: string; readonly px: string; readonly cls: string }>
	> = {
		sharp: { label: 'Sharp', px: '4px', cls: 'rounded-[4px]' },
		default: { label: 'Default', px: '6px', cls: 'rounded-[6px]' },
		soft: { label: 'Soft', px: '8px', cls: 'rounded-[8px]' }
	};

	const PREVIEW_BARS = [
		{ day: 'Mon', pct: 46, tone: 'chart-2' },
		{ day: 'Tue', pct: 68, tone: 'chart-1' },
		{ day: 'Wed', pct: 54, tone: 'chart-2' },
		{ day: 'Thu', pct: 92, tone: 'brand' },
		{ day: 'Fri', pct: 74, tone: 'chart-1' },
		{ day: 'Sat', pct: 38, tone: 'chart-3' },
		{ day: 'Sun', pct: 62, tone: 'chart-2' }
	] as const;

	const PREVIEW_ROWS = [
		{
			id: 'ORD-1042',
			name: 'Northwind Supply',
			status: 'Completed',
			variant: 'success' as const,
			amount: '$12,400'
		},
		{
			id: 'ORD-1043',
			name: 'Redwood Logistics',
			status: 'Needs you',
			variant: 'warning' as const,
			amount: '$8,750'
		},
		{
			id: 'ORD-1044',
			name: 'Pacific Studio',
			status: 'In progress',
			variant: 'info' as const,
			amount: '$19,200'
		},
		{
			id: 'ORD-1045',
			name: 'Summit Hardware',
			status: 'Pending',
			variant: 'outline' as const,
			amount: '$4,380'
		}
	] as const;

	const HEX_RE = /^#[0-9a-fA-F]{6}$/;

	/** Surface/chrome tokens owned by the high-level Surface palette knob. */
	const PALETTE_OVERRIDE_KEYS: readonly string[] = [
		'background',
		'foreground',
		'card',
		'card-foreground',
		'popover',
		'popover-foreground',
		'secondary',
		'secondary-foreground',
		'muted',
		'muted-foreground',
		'accent',
		'accent-foreground',
		'border',
		'input',
		'sidebar',
		'sidebar-foreground',
		'sidebar-accent',
		'sidebar-accent-foreground',
		'sidebar-border'
	];

	/** Primary/brand/chart tokens owned by the high-level Brand accent knob. */
	const ACCENT_OVERRIDE_KEYS: readonly string[] = [
		'primary',
		'primary-foreground',
		'sidebar-primary',
		'sidebar-primary-foreground',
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
		'ring',
		'sidebar-ring',
		'chart-1',
		'chart-2',
		'chart-3',
		'chart-4',
		'chart-5'
	];

	const stripKeys = (
		map: Readonly<Record<string, string>>,
		keys: readonly string[]
	): Record<string, string> => {
		const next = { ...map };
		for (const key of keys) delete next[key];
		return next;
	};

	type Draft = {
		palette: ThemePalette;
		accent: ThemeAccent;
		radius: ThemeRadius;
		light: Record<string, string>;
		dark: Record<string, string>;
	};

	const toThemeAccent = (value: string | undefined): ThemeAccent => {
		if (value === undefined) return 'orange';
		const preset = THEME_ACCENTS.find((item) => item === value);
		if (preset !== undefined) return preset;
		if (value.startsWith('#') && HEX_RE.test(value)) return `#${value.slice(1)}`;
		return 'orange';
	};

	const toDraft = (theme: WorkspaceThemeDataType | null): Draft => ({
		palette: theme?.palette ?? 'warm',
		accent: toThemeAccent(theme?.accent),
		radius: theme?.radius ?? 'default',
		light: { ...(theme?.light ?? {}) },
		dark: { ...(theme?.dark ?? {}) }
	});

	const toTheme = (d: Draft): WorkspaceThemeDataType | null =>
		normalizeWorkspaceTheme({
			palette: d.palette,
			accent: d.accent,
			radius: d.radius,
			...(Object.keys(d.light).length > 0 ? { light: d.light } : {}),
			...(Object.keys(d.dark).length > 0 ? { dark: d.dark } : {})
		});

	const initialMode = (): 'light' | 'dark' =>
		typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
			? 'dark'
			: 'light';

	let draft = $state<Draft>(toDraft(null));
	let committedTheme = $state<WorkspaceThemeDataType | null>(null);
	let customHex = $state('#1467a6');
	let inspectorTab = $state<'style' | 'tokens'>('style');
	let editMode = $state<'light' | 'dark'>(initialMode());
	let tokenSearch = $state('');
	let touched = $state(false);
	let openGroup = $state<string>('brand');

	onMount(() => {
		let lastDocDark = initialMode() === 'dark';
		const onThemeEvent = () => {
			const nextDocDark = initialMode() === 'dark';
			if (nextDocDark === lastDocDark) return;
			lastDocDark = nextDocDark;
			editMode = nextDocDark ? 'dark' : 'light';
		};
		window.addEventListener('fuselage:theme', onThemeEvent);
		return () => window.removeEventListener('fuselage:theme', onThemeEvent);
	});

	// Interactive preview widget states
	let previewTab = $state<'overview' | 'board' | 'table'>('overview');
	let previewNav = $state<'overview' | 'projects' | 'bulletin' | 'settings'>('overview');
	let previewInput = $state('Q4 Operations Plan');
	let previewNotify = $state(true);
	let previewFilter = $state('');
	let previewSelectedRow = $state<string>('ORD-1043');

	type SaveState =
		| { readonly _tag: 'idle' }
		| { readonly _tag: 'saving' }
		| { readonly _tag: 'error'; readonly message: string };
	let saveState = $state<SaveState>({ _tag: 'idle' });

	const normalizedSaved = $derived(normalizeWorkspaceTheme(committedTheme));
	const normalizedDraft = $derived(toTheme(draft));
	const isDirty = $derived(JSON.stringify(normalizedDraft) !== JSON.stringify(normalizedSaved));
	const isDefault = $derived(normalizedDraft === null && normalizedSaved === null);

	watch(
		() => savedTheme,
		(next) => {
			committedTheme = next;
			if (!touched) {
				draft = toDraft(next);
				if (next?.accent?.startsWith('#')) customHex = next.accent;
			}
		}
	);

	// Preview live in `<head>` whenever the draft changes; restore saved theme on unmount if unsaved.
	watch(
		() => normalizedDraft,
		(next) => {
			if (touched) previewWorkspaceTheme(next);
		}
	);

	onDestroy(() => {
		if (touched) applyWorkspaceTheme(normalizedSaved, { persist: false });
	});

	const activePresetId = $derived(
		THEME_PRESETS.find(
			(preset) =>
				JSON.stringify(normalizeWorkspaceTheme(preset.theme)) === JSON.stringify(normalizedDraft)
		)?.id ?? null
	);

	const resolvedModeTokens = $derived(resolveThemeTokens(normalizedDraft, editMode));

	const previewStyle = $derived(
		Object.entries(resolvedModeTokens)
			.map(([key, value]) => `--${key}:${value}`)
			.join(';')
	);

	const filteredGroups = $derived.by(() => {
		const q = tokenSearch.trim().toLowerCase();
		if (q === '') return TOKEN_GROUPS;
		return TOKEN_GROUPS.map((group) => ({
			...group,
			tokens: group.tokens.filter(
				(item) =>
					item.key.toLowerCase().includes(q) ||
					item.label.toLowerCase().includes(q) ||
					t(item.label).toLowerCase().includes(q)
			)
		})).filter((group) => group.tokens.length > 0);
	});

	const filteredPreviewRows = $derived.by(() => {
		const q = previewFilter.trim().toLowerCase();
		if (q === '') return PREVIEW_ROWS;
		return PREVIEW_ROWS.filter(
			(row) =>
				row.id.toLowerCase().includes(q) ||
				row.name.toLowerCase().includes(q) ||
				row.status.toLowerCase().includes(q)
		);
	});

	const pickerValueFor = (token: string): string => {
		const raw =
			draft[editMode][token] ??
			resolvedModeTokens[token] ??
			DEFAULT_THEME_TOKENS[editMode][token] ??
			'#888888';
		return HEX_RE.test(raw) ? raw : (DEFAULT_THEME_TOKENS[editMode][token] ?? '#888888');
	};

	const displayValueFor = (token: string): string =>
		draft[editMode][token] ??
		resolvedModeTokens[token] ??
		DEFAULT_THEME_TOKENS[editMode][token] ??
		'';

	const isTokenOverridden = (token: string): boolean => Object.hasOwn(draft[editMode], token);

	function applyPreset(presetTheme: WorkspaceThemeDataType | null): void {
		touched = true;
		saveState = { _tag: 'idle' };
		draft = toDraft(presetTheme);
		if (presetTheme?.accent?.startsWith('#')) customHex = presetTheme.accent;
	}

	function setPalette(palette: ThemePalette): void {
		touched = true;
		saveState = { _tag: 'idle' };
		draft = {
			...draft,
			palette,
			light: stripKeys(draft.light, PALETTE_OVERRIDE_KEYS),
			dark: stripKeys(draft.dark, PALETTE_OVERRIDE_KEYS)
		};
	}

	function setAccent(accent: ThemeAccent): void {
		touched = true;
		saveState = { _tag: 'idle' };
		if (accent.startsWith('#')) customHex = accent;
		draft = {
			...draft,
			accent,
			light: stripKeys(draft.light, ACCENT_OVERRIDE_KEYS),
			dark: stripKeys(draft.dark, ACCENT_OVERRIDE_KEYS)
		};
	}

	function setRadius(radius: ThemeRadius): void {
		touched = true;
		saveState = { _tag: 'idle' };
		draft = { ...draft, radius };
	}

	function setToken(token: string, raw: string): void {
		touched = true;
		saveState = { _tag: 'idle' };
		const trimmed = raw.trim();
		const nextMap = { ...draft[editMode] };
		if (trimmed === '') delete nextMap[token];
		else nextMap[token] = trimmed;
		draft = editMode === 'light' ? { ...draft, light: nextMap } : { ...draft, dark: nextMap };
	}

	function clearToken(token: string): void {
		if (!Object.hasOwn(draft[editMode], token)) return;
		touched = true;
		saveState = { _tag: 'idle' };
		const nextMap = { ...draft[editMode] };
		delete nextMap[token];
		draft = editMode === 'light' ? { ...draft, light: nextMap } : { ...draft, dark: nextMap };
	}

	function discardChanges(): void {
		touched = false;
		saveState = { _tag: 'idle' };
		draft = toDraft(normalizedSaved);
		applyWorkspaceTheme(normalizedSaved, { persist: false });
	}

	const decodeSaved = Schema.decodeUnknownOption(Schema.NullOr(WorkspaceThemeData));

	const commitTheme = Effect.fn('ThemeSettings.save')(function* (
		target: WorkspaceThemeDataType | null
	) {
		if (saveState._tag === 'saving') return;
		if (target !== null) {
			const validated = Schema.decodeUnknownOption(WorkspaceThemeData)(target);
			if (validated._tag === 'None') {
				saveState = {
					_tag: 'error',
					message: t('One or more theme token values are invalid CSS colours or lengths.')
				};
				return;
			}
		}
		saveState = { _tag: 'saving' };
		const payload: { [key: string]: Json | undefined } =
			target === null
				? { reset: true }
				: {
						reset: true,
						...(target.palette === undefined ? {} : { palette: target.palette }),
						...(target.accent === undefined ? {} : { accent: target.accent }),
						...(target.radius === undefined ? {} : { radius: target.radius }),
						...(target.light === undefined ? {} : { light: target.light }),
						...(target.dark === undefined ? {} : { dark: target.dark })
					};
		const answer = yield* on_save(payload);
		if (answer === undefined) {
			saveState = { _tag: 'error', message: t('Workspace theme could not be saved.') };
			return;
		}
		const persisted = decodeSaved(answer);
		const nextTheme = persisted._tag === 'Some' ? normalizeWorkspaceTheme(persisted.value) : target;
		committedTheme = nextTheme;
		touched = false;
		draft = toDraft(nextTheme);
		applyWorkspaceTheme(nextTheme);
		on_theme_change?.(nextTheme);
		saveState = { _tag: 'idle' };
		toast.success(
			nextTheme === null ? t('Workspace theme reset to default.') : t('Workspace theme saved.')
		);
	});

	const overriddenCount = $derived(
		Object.keys(draft.light).length + Object.keys(draft.dark).length
	);
</script>

<div class="flex h-full min-h-0 flex-1 flex-col gap-3" data-theme-settings>
	<!-- Unified two-pane studio workbench: single outer border, zero card-on-card nesting -->
	<div
		class="flex min-h-0 flex-1 flex-col overflow-y-auto rounded-lg border border-border bg-card lg:flex-row lg:overflow-hidden"
	>
		<!-- Left inspector rail -->
		<aside
			class="flex min-w-0 flex-col border-b border-border lg:w-[21.5rem] lg:shrink-0 lg:border-r lg:border-b-0 xl:w-[23.5rem]"
		>
			<div
				class="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3.5 py-2"
			>
				<div
					class="inline-flex h-7 items-center gap-0.5 rounded-control bg-surface-track p-0.5 text-xs pointer-coarse:h-9"
					role="tablist"
					aria-label={t('Theme editor')}
				>
					<button
						type="button"
						role="tab"
						aria-selected={inspectorTab === 'style'}
						data-theme-inspector="style"
						onclick={() => (inspectorTab = 'style')}
						class={[
							'inline-flex h-full cursor-pointer items-center gap-1.5 rounded-inset px-2.5 font-medium transition-colors',
							inspectorTab === 'style'
								? 'bg-surface-active text-foreground inset-ring-1 inset-ring-border-active shadow-active'
								: 'text-content-secondary hover:text-foreground'
						]}
					>
						{t('Style')}
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={inspectorTab === 'tokens'}
						data-theme-inspector="tokens"
						onclick={() => (inspectorTab = 'tokens')}
						class={[
							'inline-flex h-full cursor-pointer items-center gap-1.5 rounded-inset px-2.5 font-medium transition-colors',
							inspectorTab === 'tokens'
								? 'bg-surface-active text-foreground inset-ring-1 inset-ring-border-active shadow-active'
								: 'text-content-secondary hover:text-foreground'
						]}
					>
						<span>{t('Color tokens')}</span>
						{#if overriddenCount > 0}
							<span class="font-mono text-micro text-muted-foreground tabular-nums">
								{overriddenCount}
							</span>
						{/if}
					</button>
				</div>
				<Badge variant={normalizedDraft === null ? 'outline' : 'brand'}>
					{normalizedDraft === null ? t('Default') : t('Customized')}
				</Badge>
			</div>

			<div class="min-h-0 flex-1 lg:overflow-y-auto">
				{#if inspectorTab === 'style'}
					<div class="flex flex-col divide-y divide-border/70">
						<!-- Presets -->
						<section class="flex flex-col gap-2.5 px-4 py-3.5">
							<span class="text-label">{t('Theme presets')}</span>
							<div class="grid grid-cols-2 gap-1.5" data-theme-presets>
								{#each THEME_PRESETS as preset (preset.id)}
									{@const active = activePresetId === preset.id}
									<button
										type="button"
										data-theme-preset={preset.id}
										aria-pressed={active}
										onclick={() => applyPreset(preset.theme)}
										class={[
											'flex cursor-pointer items-center justify-between gap-2 rounded-control border px-2.5 py-1.5 text-left text-xs font-medium transition-colors pointer-coarse:min-h-10',
											active
												? 'border-brand bg-brand-muted/45 text-foreground'
												: 'border-border bg-background/60 text-foreground hover:border-border-control hover:bg-surface-hover'
										]}
									>
										<span class="truncate">{t(preset.name)}</span>
										<span class="flex shrink-0 items-center -space-x-1" aria-hidden="true">
											{#each preset.swatches.slice(0, 3) as color, i (i)}
												<span
													class="size-3 rounded-full border border-black/15"
													style:background-color={color}
												></span>
											{/each}
										</span>
									</button>
								{/each}
							</div>
						</section>

						<!-- Surface palette -->
						<section class="flex flex-col gap-2.5 px-4 py-3.5">
							<div class="flex items-center justify-between gap-2">
								<span class="text-label">{t('Surface palette')}</span>
								<span class="text-micro text-muted-foreground">
									{t(PALETTE_META[draft.palette].hint)}
								</span>
							</div>
							<div
								class="grid grid-cols-3 gap-1.5"
								role="radiogroup"
								aria-label={t('Surface palette')}
							>
								{#each THEME_PALETTES as palette (palette)}
									{@const meta = PALETTE_META[palette]}
									{@const active = draft.palette === palette}
									<button
										type="button"
										role="radio"
										aria-checked={active}
										data-theme-palette={palette}
										onclick={() => setPalette(palette)}
										class={[
											'flex cursor-pointer items-center justify-between gap-1.5 rounded-control border px-2.5 py-2 text-left text-xs font-medium transition-colors pointer-coarse:min-h-10',
											active
												? 'border-brand bg-brand-muted/45 text-foreground'
												: 'border-border bg-background/60 text-foreground hover:border-border-control hover:bg-surface-hover'
										]}
									>
										<span class="truncate">{t(meta.label)}</span>
										<span class="flex shrink-0 items-center gap-0.5" aria-hidden="true">
											{#each meta.chips as chip, i (i)}
												<span
													class="size-2.5 rounded-xs border border-black/15"
													style:background-color={chip}
												></span>
											{/each}
										</span>
									</button>
								{/each}
							</div>
						</section>

						<!-- Brand accent -->
						<section class="flex flex-col gap-2.5 px-4 py-3.5">
							<div class="flex items-center justify-between gap-2">
								<span class="text-label">{t('Brand accent')}</span>
								<span class="font-mono text-micro text-muted-foreground">{draft.accent}</span>
							</div>
							<div class="flex flex-wrap items-center gap-2">
								{#each THEME_ACCENTS as accent (accent)}
									{@const active = draft.accent === accent}
									<button
										type="button"
										data-theme-accent={accent}
										aria-label={accent}
										aria-pressed={active}
										title={accent}
										onclick={() => setAccent(accent)}
										class={[
											'grid size-6 cursor-pointer place-items-center rounded-full border transition-transform hover:scale-105 pointer-coarse:size-9',
											active
												? 'border-foreground ring-2 ring-ring ring-offset-2 ring-offset-card'
												: 'border-black/15'
										]}
										style:background-color={ACCENT_SWATCHES[accent]}
									>
										{#if active}
											<Icon name="lucide:check" class="size-3 text-white drop-shadow-xs" />
										{/if}
									</button>
								{/each}
							</div>
							<div
								class="flex items-center gap-2 rounded-control border border-border bg-background px-2.5 py-1.5"
							>
								<input
									type="color"
									aria-label={t('Custom accent colour')}
									value={HEX_RE.test(draft.accent) ? draft.accent : customHex}
									oninput={(event) => {
										const val = event.currentTarget.value;
										if (val.startsWith('#') && HEX_RE.test(val)) setAccent(`#${val.slice(1)}`);
									}}
									class="size-4.5 shrink-0 cursor-pointer rounded-xs border-0 bg-transparent p-0"
									data-theme-accent-picker
								/>
								<input
									type="text"
									aria-label={t('Custom accent hex')}
									value={HEX_RE.test(draft.accent) ? draft.accent : customHex}
									placeholder="#1467a6"
									maxlength={7}
									oninput={(event) => {
										const val = event.currentTarget.value.trim();
										customHex = val;
										if (val.startsWith('#') && HEX_RE.test(val)) setAccent(`#${val.slice(1)}`);
									}}
									class="min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground outline-none"
									data-theme-accent-hex
								/>
							</div>
						</section>

						<!-- Corner radius -->
						<section class="flex flex-col gap-2.5 px-4 py-3.5">
							<span class="text-label">{t('Corner radius')}</span>
							<div
								class="grid grid-cols-3 gap-1.5"
								role="radiogroup"
								aria-label={t('Corner radius')}
							>
								{#each THEME_RADII as radius (radius)}
									{@const meta = RADIUS_META[radius]}
									{@const active = draft.radius === radius}
									<button
										type="button"
										role="radio"
										aria-checked={active}
										data-theme-radius={radius}
										onclick={() => setRadius(radius)}
										class={[
											'flex cursor-pointer items-center gap-2 rounded-control border px-2.5 py-2 text-left transition-colors pointer-coarse:min-h-10',
											active
												? 'border-brand bg-brand-muted/45 text-foreground'
												: 'border-border bg-background/60 text-foreground hover:border-border-control hover:bg-surface-hover'
										]}
									>
										<span
											class={['size-4 shrink-0 border-2 border-foreground/70 bg-muted', meta.cls]}
											aria-hidden="true"
										></span>
										<span class="flex min-w-0 flex-col leading-tight">
											<span class="text-xs font-medium">{t(meta.label)}</span>
											<span class="font-mono text-micro text-muted-foreground">{meta.px}</span>
										</span>
									</button>
								{/each}
							</div>
						</section>
					</div>
				{:else}
					<!-- Flat searchable token inspector (no nested cards) -->
					<div class="flex flex-col">
						<div
							class="sticky top-0 z-10 flex flex-col gap-2 border-b border-border bg-card px-4 py-3"
						>
							<div class="relative">
								<Input
									bind:value={tokenSearch}
									class="h-8 text-xs"
									placeholder={t('Filter tokens…')}
									aria-label={t('Filter tokens…')}
								/>
							</div>
							<p class="text-micro text-muted-foreground">
								{t(
									editMode === 'light'
										? 'Editing light mode tokens. Switch mode in the preview bar.'
										: 'Editing dark mode tokens. Switch mode in the preview bar.'
								)}
							</p>
						</div>

						{#if filteredGroups.length === 0}
							<p class="px-4 py-8 text-center text-meta">{t('No matching tokens')}</p>
						{:else}
							<div class="flex flex-col divide-y divide-border/70">
								{#each filteredGroups as group (group.id)}
									{@const expanded = tokenSearch.trim() !== '' || openGroup === group.id}
									{@const groupOverrides = group.tokens.filter((item) =>
										isTokenOverridden(item.key)
									).length}
									<div>
										<button
											type="button"
											aria-expanded={expanded}
											onclick={() => (openGroup = expanded ? '' : group.id)}
											class="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-surface-hover"
										>
											<span class="flex items-center gap-2">
												<span>{t(group.title)}</span>
												{#if groupOverrides > 0}
													<span
														class="rounded-badge bg-brand-muted px-1.5 py-0.5 font-mono text-micro text-brand-text tabular-nums"
													>
														{groupOverrides}
													</span>
												{/if}
											</span>
											<Icon
												name="lucide:chevron-down"
												class={expanded
													? 'size-3.5 rotate-180 text-muted-foreground transition-transform'
													: 'size-3.5 text-muted-foreground transition-transform'}
											/>
										</button>
										{#if expanded}
											<div class="flex flex-col gap-1.5 px-4 pb-3.5">
												{#each group.tokens as token (token.key)}
													{@const overridden = isTokenOverridden(token.key)}
													<div class="flex items-center gap-2">
														<input
															type="color"
															aria-label={`${t(token.label)} (${editMode})`}
															value={pickerValueFor(token.key)}
															oninput={(event) => setToken(token.key, event.currentTarget.value)}
															class="size-6 shrink-0 cursor-pointer rounded-xs border border-border bg-transparent p-0"
														/>
														<span class="min-w-0 flex-1 truncate text-xs text-foreground">
															{t(token.label)}
														</span>
														<input
															type="text"
															value={displayValueFor(token.key)}
															aria-label={`--${token.key}`}
															data-theme-token={`${editMode}.${token.key}`}
															oninput={(event) => setToken(token.key, event.currentTarget.value)}
															class={[
																'h-7 w-28 shrink-0 rounded-control border bg-background px-2 font-mono text-micro text-foreground outline-none focus:border-ring',
																overridden ? 'border-brand/60' : 'border-border'
															]}
														/>
														{#if overridden}
															<button
																type="button"
																title={t('Clear override')}
																aria-label={t('Clear override')}
																onclick={() => clearToken(token.key)}
																class="grid size-6 shrink-0 cursor-pointer place-items-center rounded-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
															>
																<Icon name="lucide:x" class="size-3" />
															</button>
														{/if}
													</div>
												{/each}
											</div>
										{/if}
									</div>
								{/each}
							</div>
						{/if}
					</div>
				{/if}
			</div>
		</aside>

		<!-- Right live preview canvas -->
		<section class="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={t('Live preview')}>
			<!-- Preview toolbar -->
			<div
				class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2"
			>
				<div
					class="inline-flex h-7 items-center gap-0.5 rounded-control bg-surface-track p-0.5 text-xs pointer-coarse:h-9"
					role="tablist"
					aria-label={t('Preview view')}
				>
					{#each ['overview', 'board', 'table'] as const as item (item)}
						<button
							type="button"
							role="tab"
							aria-selected={previewTab === item}
							data-theme-preview-tab={item}
							onclick={() => (previewTab = item)}
							class={[
								'inline-flex h-full cursor-pointer items-center rounded-inset px-2.5 font-medium transition-colors',
								previewTab === item
									? 'bg-surface-active text-foreground inset-ring-1 inset-ring-border-active shadow-active'
									: 'text-content-secondary hover:text-foreground'
							]}
						>
							{t(item === 'overview' ? 'Overview' : item === 'board' ? 'Board' : 'Table')}
						</button>
					{/each}
				</div>

				<div class="flex items-center gap-2">
					<div
						class="inline-flex h-7 items-center gap-0.5 rounded-control bg-surface-track p-0.5 text-xs pointer-coarse:h-9"
						role="tablist"
						aria-label={t('Token mode')}
					>
						{#each ['light', 'dark'] as const as mode (mode)}
							<button
								type="button"
								role="tab"
								aria-selected={editMode === mode}
								data-theme-token-mode={mode}
								onclick={() => (editMode = mode)}
								class={[
									'inline-flex h-full cursor-pointer items-center gap-1.5 rounded-inset px-2 font-medium transition-colors',
									editMode === mode
										? 'bg-surface-active text-foreground inset-ring-1 inset-ring-border-active shadow-active'
										: 'text-content-secondary hover:text-foreground'
								]}
							>
								<Icon name={mode === 'light' ? 'lucide:sun' : 'lucide:moon'} class="size-3.5" />
								<span>{t(mode === 'light' ? 'Light' : 'Dark')}</span>
							</button>
						{/each}
					</div>
				</div>
			</div>

			<!-- Scoped themed canvas: evaluates exact Light/Dark + draft tokens independently -->
			<div
				data-theme-preview={editMode}
				style={previewStyle}
				class="theme-preview-canvas min-h-0 flex-1 bg-background p-4 text-foreground lg:overflow-y-auto md:p-5"
			>
				{#if previewTab === 'overview'}
					<div class="grid grid-cols-1 gap-4 xl:grid-cols-2" data-theme-preview-view="overview">
						<!-- Widget 1: Metric & trend curve -->
						<div
							class="flex flex-col justify-between gap-3 rounded-lg border border-border bg-card p-4"
						>
							<div class="flex items-start justify-between gap-2">
								<div class="flex flex-col gap-0.5">
									<span class="text-meta">{t('Monthly volume')}</span>
									<span class="text-heading font-medium text-foreground tabular-nums">$48,920</span>
								</div>
								<Badge variant="success">+18.4%</Badge>
							</div>
							<svg viewBox="0 0 280 76" class="h-18 w-full overflow-visible" aria-hidden="true">
								<line
									x1="0"
									y1="20"
									x2="280"
									y2="20"
									stroke="var(--border)"
									stroke-dasharray="3 3"
								/>
								<line
									x1="0"
									y1="48"
									x2="280"
									y2="48"
									stroke="var(--border)"
									stroke-dasharray="3 3"
								/>
								<path
									d="M 4 58 C 40 52, 62 34, 96 40 C 130 46, 154 20, 188 26 C 222 32, 246 14, 276 10"
									fill="none"
									stroke="var(--chart-1)"
									stroke-width="2"
									stroke-linecap="round"
								/>
								<circle
									cx="4"
									cy="58"
									r="3"
									fill="var(--card)"
									stroke="var(--chart-1)"
									stroke-width="2"
								/>
								<circle
									cx="96"
									cy="40"
									r="3"
									fill="var(--card)"
									stroke="var(--chart-1)"
									stroke-width="2"
								/>
								<circle
									cx="188"
									cy="26"
									r="3"
									fill="var(--card)"
									stroke="var(--chart-1)"
									stroke-width="2"
								/>
								<circle
									cx="276"
									cy="10"
									r="3.5"
									fill="var(--brand)"
									stroke="var(--card)"
									stroke-width="1.5"
								/>
							</svg>
						</div>

						<!-- Widget 2: Sidebar surface & status tokens -->
						<div
							class="flex flex-col justify-between gap-3 rounded-lg border border-sidebar-border bg-sidebar p-3.5 text-sidebar-foreground"
						>
							<div class="flex items-center justify-between gap-2 px-1.5">
								<span class="inline-flex items-center gap-2 text-xs font-medium">
									<span class="size-2.5 rounded-full bg-brand"></span>
									<span>{t('Workspace')}</span>
								</span>
								<Badge variant="brand">{t('Live')}</Badge>
							</div>
							<nav class="flex flex-col gap-0.5" aria-label={t('Sidebar')}>
								{#each [['overview', 'Overview', 'lucide:layout-grid', null], ['projects', 'Projects', 'lucide:folder-kanban', '12'], ['bulletin', 'Bulletin', 'lucide:message-square-text', '3'], ['settings', 'Settings', 'lucide:settings', null]] as const as [id, label, icon, count] (id)}
									<button
										type="button"
										onclick={() => (previewNav = id)}
										class={[
											'flex w-full cursor-pointer items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-xs font-medium transition-colors',
											previewNav === id
												? 'bg-sidebar-accent text-sidebar-accent-foreground'
												: 'text-sidebar-foreground/75 hover:bg-sidebar-accent/60 hover:text-sidebar-foreground'
										]}
									>
										<span class="inline-flex items-center gap-2">
											<Icon name={icon} class="size-3.5 shrink-0" />
											<span>{t(label)}</span>
										</span>
										{#if count !== null}
											<span class="font-mono text-micro text-muted-foreground tabular-nums">
												{count}
											</span>
										{/if}
									</button>
								{/each}
							</nav>
						</div>

						<!-- Widget 3: Interactive form controls & button hierarchy -->
						<div class="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
							<div class="flex items-center justify-between gap-2">
								<span class="text-sm font-medium text-foreground">{t('Quick approval')}</span>
								<Badge variant="warning">{t('Needs you')}</Badge>
							</div>
							<Input
								bind:value={previewInput}
								class="h-8 text-xs"
								placeholder={t('Search records…')}
								aria-label={t('Preview input')}
							/>
							<label class="flex cursor-pointer items-center gap-2 text-xs text-foreground">
								<Checkbox bind:checked={previewNotify} />
								<span>{t('Notify team')}</span>
							</label>
							<div class="flex flex-wrap items-center gap-1.5 pt-1">
								<Button type="button" variant="brand" data-theme-preview-brand-cta>
									{t('Approve')}
								</Button>
								<Button type="button">{t('Primary')}</Button>
								<Button type="button" variant="outline">{t('Outline')}</Button>
								<Button type="button" variant="destructive">{t('Delete')}</Button>
							</div>
						</div>

						<!-- Widget 4: Bar chart & semantic tone pills -->
						<div
							class="flex flex-col justify-between gap-3 rounded-lg border border-border bg-card p-4"
						>
							<div class="flex items-center justify-between gap-2">
								<span class="text-sm font-medium text-foreground">{t('Activity')}</span>
								<div class="flex items-center gap-1">
									<Badge variant="success">{t('Done')}</Badge>
									<Badge variant="info">{t('In progress')}</Badge>
								</div>
							</div>
							<div class="grid h-24 grid-cols-7 items-end gap-2 pt-2" aria-hidden="true">
								{#each PREVIEW_BARS as bar (bar.day)}
									<div class="flex h-full flex-col items-center justify-end gap-1">
										<div class="flex w-full flex-1 items-end rounded-inset bg-muted/60 p-0.5">
											<span
												class="w-full rounded-inset transition-[height]"
												style:height={`${bar.pct}%`}
												style:background-color={`var(--${bar.tone})`}
											></span>
										</div>
										<span class="text-micro text-muted-foreground">{bar.day}</span>
									</div>
								{/each}
							</div>
						</div>
					</div>
				{:else if previewTab === 'board'}
					<!-- Live Kanban board preview -->
					<div class="grid grid-cols-1 gap-3 sm:grid-cols-2" data-theme-preview-view="board">
						<div
							class="flex flex-col gap-2 rounded-control border border-border-lane bg-surface-lane p-2.5"
						>
							<div
								class="flex items-center justify-between px-1.5 text-xs font-medium text-foreground"
							>
								<span class="inline-flex items-center gap-1.5">
									<span class="size-2 rounded-full bg-info"></span>
									{t('In progress')}
								</span>
								<span class="font-mono text-micro text-muted-foreground tabular-nums">2</span>
							</div>
							<div
								class="flex flex-col gap-1.5 rounded-control border border-border bg-surface-raised p-3"
							>
								<div class="flex items-center justify-between gap-1.5">
									<div class="flex items-center gap-1">
										<span class="font-mono text-micro text-muted-foreground">#12</span>
										<Badge variant="outline">{t('Request')}</Badge>
									</div>
									<Badge variant="warning">{t('Needs you')}</Badge>
								</div>
								<span class="text-sm leading-snug font-medium text-foreground">
									{t('Approve quarterly budget')}
								</span>
								<span class="text-micro text-muted-foreground">{t('Updated just now')}</span>
							</div>
							<div
								class="flex flex-col gap-1.5 rounded-control border border-border bg-surface-raised p-3"
							>
								<div class="flex items-center gap-1">
									<span class="font-mono text-micro text-muted-foreground">#14</span>
									<Badge variant="brand">{t('Live')}</Badge>
								</div>
								<span class="text-sm leading-snug font-medium text-foreground">
									{t('Review supplier quotes')}
								</span>
								<span class="text-micro text-muted-foreground">2h</span>
							</div>
						</div>

						<div
							class="flex flex-col gap-2 rounded-control border border-border-lane bg-surface-lane p-2.5"
						>
							<div
								class="flex items-center justify-between px-1.5 text-xs font-medium text-foreground"
							>
								<span class="inline-flex items-center gap-1.5">
									<span class="size-2 rounded-full bg-success"></span>
									{t('Completed')}
								</span>
								<span class="font-mono text-micro text-muted-foreground tabular-nums">1</span>
							</div>
							<div
								class="flex flex-col gap-1.5 rounded-control border border-border bg-surface-raised p-3"
							>
								<div class="flex items-center justify-between gap-1.5">
									<span class="font-mono text-micro text-muted-foreground">#9</span>
									<Badge variant="success">{t('Done')}</Badge>
								</div>
								<span class="text-sm leading-snug font-medium text-foreground">
									{t('Publish weekly digest')}
								</span>
								<span class="text-micro text-muted-foreground">1d</span>
							</div>
						</div>
					</div>
				{:else}
					<!-- Live Table preview -->
					<div class="flex flex-col gap-3" data-theme-preview-view="table">
						<div class="flex flex-wrap items-center justify-between gap-2">
							<Input
								bind:value={previewFilter}
								class="h-8 max-w-60 text-xs"
								placeholder={t('Search records…')}
								aria-label={t('Search records…')}
							/>
							<Button type="button" variant="brand" data-theme-preview-brand-cta>
								{t('Approve')}
							</Button>
						</div>
						<div class="overflow-hidden rounded-lg border border-border bg-card">
							<div
								class="grid grid-cols-[5.5rem_minmax(0,1fr)_auto_5.5rem] items-center gap-2 border-b border-border bg-muted/40 px-3 py-2 text-micro font-medium text-muted-foreground"
							>
								<span>ID</span>
								<span>{t('Name')}</span>
								<span>{t('Status')}</span>
								<span class="text-right">{t('Amount')}</span>
							</div>
							<div class="divide-y divide-border/70">
								{#each filteredPreviewRows as row (row.id)}
									<button
										type="button"
										onclick={() => (previewSelectedRow = row.id)}
										class={[
											'grid w-full cursor-pointer grid-cols-[5.5rem_minmax(0,1fr)_auto_5.5rem] items-center gap-2 px-3 py-2.5 text-left text-xs transition-colors',
											previewSelectedRow === row.id
												? 'bg-brand-muted/35 text-foreground'
												: 'hover:bg-surface-hover'
										]}
									>
										<span class="font-mono text-micro text-muted-foreground tabular-nums">
											{row.id}
										</span>
										<span class="truncate font-medium text-foreground">{row.name}</span>
										<Badge variant={row.variant}>{t(row.status)}</Badge>
										<span class="text-right font-mono text-xs text-foreground tabular-nums">
											{row.amount}
										</span>
									</button>
								{/each}
							</div>
						</div>
					</div>
				{/if}
			</div>
		</section>
	</div>

	{#if saveState._tag === 'error'}
		<p role="alert" class="shrink-0 text-sm text-destructive">{saveState.message}</p>
	{/if}

	<Cluster gap="sm" justify="between" class="shrink-0 border-t border-border pt-3">
		<Button
			type="button"
			variant="outline"
			disabled={isDefault || saveState._tag === 'saving'}
			onclick={() => fork(commitTheme(null))}
			data-theme-reset-default
		>
			{t('Reset to default')}
		</Button>
		<Cluster gap="sm">
			{#if isDirty}
				<Button
					type="button"
					variant="ghost"
					disabled={saveState._tag === 'saving'}
					onclick={discardChanges}
					data-theme-discard
				>
					{t('Discard')}
				</Button>
			{/if}
			<Button
				type="button"
				variant="brand"
				disabled={!isDirty || saveState._tag === 'saving'}
				onclick={() => fork(commitTheme(normalizedDraft))}
				data-theme-save
			>
				{#if saveState._tag === 'saving'}<Spinner class="size-3.5" />{/if}
				<SteadyLabel
					text={saveState._tag === 'saving' ? t('Saving…') : t('Save')}
					other={saveState._tag === 'saving' ? t('Save') : t('Saving…')}
				/>
			</Button>
		</Cluster>
	</Cluster>
</div>

<style>
	/* Scoped Light/Dark token baselines so the live preview reflects the selected mode and draft
	   overrides independently of the outer workspace's current dark/light class. */
	[data-theme-preview='light'] {
		color-scheme: light;
		--radius: 0.75rem;
		--background: #fdfdfc;
		--foreground: #181816;
		--card: #ffffff;
		--card-foreground: #181816;
		--popover: #ffffff;
		--popover-foreground: #181816;
		--primary: #181816;
		--primary-foreground: #fdfdfc;
		--secondary: #efefee;
		--secondary-foreground: #181816;
		--muted: #f4f4f3;
		--muted-foreground: #60615f;
		--accent: #e9e9e8;
		--accent-foreground: #181816;
		--destructive: #cf2d56;
		--destructive-foreground: oklch(0.99 0 0);
		--success: #1f8a65;
		--success-foreground: oklch(0.99 0 0);
		--info: oklch(0.55 0.15 250);
		--info-foreground: oklch(0.99 0 0);
		--warning: oklch(0.75 0.12 80);
		--warning-foreground: oklch(0.3 0.05 80);
		--border: oklab(0.205 0.001 0.005 / 0.1);
		--input: oklab(0.205 0.001 0.005 / 0.14);
		--brand-50: oklch(0.985 0.02 52);
		--brand-100: oklch(0.964 0.045 50);
		--brand-200: oklch(0.926 0.082 49);
		--brand-300: oklch(0.864 0.128 48);
		--brand-400: oklch(0.786 0.161 47);
		--brand-500: oklch(0.696 0.185 46.5);
		--brand-600: oklch(0.622 0.187 44.5);
		--brand-700: oklch(0.544 0.165 42.5);
		--brand-800: oklch(0.455 0.136 40.5);
		--brand-900: oklch(0.391 0.11 38.5);
		--brand-950: oklch(0.274 0.07 36);
		--brand: var(--brand-500);
		--brand-foreground: #08090a;
		--brand-text: #b9440a;
		--brand-muted: #fff4ec;
		--product-icon-accent: var(--brand);
		--ring: var(--brand-text);
		--sidebar: #fafaf9;
		--sidebar-foreground: #181816;
		--sidebar-primary: #181816;
		--sidebar-primary-foreground: #fdfdfc;
		--sidebar-accent: #efefee;
		--sidebar-accent-foreground: #181816;
		--sidebar-border: oklab(0.205 0.001 0.005 / 0.09);
		--sidebar-ring: var(--ring);
		--chart-1: oklch(0.646 0.222 41.116);
		--chart-2: oklch(0.6 0.118 184.704);
		--chart-3: oklch(0.398 0.07 227.392);
		--chart-4: oklch(0.828 0.189 84.429);
		--chart-5: oklch(0.769 0.188 70.08);
		--surface-canvas: var(--background);
		--surface-card: var(--card);
		--surface-popover: var(--popover);
		--surface-muted: var(--muted);
		--surface-subtle: color-mix(in oklab, var(--muted) 65%, var(--card));
		--surface-track: var(--secondary);
		--surface-active: var(--popover);
		--surface-hover: color-mix(in oklab, var(--foreground) 4%, transparent);
		--surface-input: var(--card);
		--surface-lane: var(--muted);
		--surface-raised: var(--popover);
		--surface-table-header: var(--card);
		--surface-weekend: var(--muted);
		--surface-event-chip: var(--secondary);
		--content-primary: var(--foreground);
		--content-secondary: var(--muted-foreground);
		--content-tertiary: color-mix(in oklab, var(--muted-foreground) 94%, var(--background));
		--border-subtle: color-mix(in oklab, var(--border) 70%, transparent);
		--border-control: var(--input);
		--border-active: var(--border);
		--border-lane: transparent;
		--shadow-active: 0 1px 2px rgb(24 24 22 / 0.08);
		--shadow-deep-value: 0 8px 26px -6px rgb(24 24 22 / 0.1), 0 2px 6px -1px rgb(24 24 22 / 0.05);
		--ring-destructive: color-mix(in oklab, var(--destructive) 20%, transparent);
		--tone-success-bg: color-mix(in oklab, var(--success) 10%, transparent);
		--tone-success-border: color-mix(in oklab, var(--success) 38%, transparent);
		--tone-success-text: var(--success);
		--tone-warning-bg: color-mix(in oklab, var(--warning) 14%, transparent);
		--tone-warning-border: color-mix(in oklab, var(--warning) 48%, transparent);
		--tone-warning-text: var(--warning-foreground);
		--tone-info-bg: color-mix(in oklab, var(--info) 10%, transparent);
		--tone-info-border: color-mix(in oklab, var(--info) 38%, transparent);
		--tone-info-text: var(--info);
		--tone-destructive-bg: color-mix(in oklab, var(--destructive) 10%, transparent);
		--tone-destructive-border: color-mix(in oklab, var(--destructive) 42%, transparent);
		--tone-destructive-text: var(--destructive);
		--tone-neutral-bg: var(--muted);
		--tone-neutral-border: var(--border);
		--tone-neutral-text: var(--muted-foreground);
	}

	[data-theme-preview='dark'] {
		color-scheme: dark;
		--radius: 0.75rem;
		--background: #08090a;
		--foreground: #f7f8f8;
		--card: #0f1011;
		--card-foreground: #f7f8f8;
		--popover: #161718;
		--popover-foreground: #f7f8f8;
		--primary: #ffffff;
		--primary-foreground: #08090a;
		--secondary: #161718;
		--secondary-foreground: #d0d6e0;
		--muted: #161718;
		--muted-foreground: #8a8f98;
		--accent: #23252a;
		--accent-foreground: #f7f8f8;
		--destructive: #ff6369;
		--destructive-foreground: #08090a;
		--success: #3fb950;
		--success-foreground: #08090a;
		--info: #4cc9d9;
		--info-foreground: #08090a;
		--warning: #d29922;
		--warning-foreground: #08090a;
		--border: #23252a;
		--input: #2a2c30;
		--brand-50: oklch(0.985 0.02 52);
		--brand-100: oklch(0.964 0.045 50);
		--brand-200: oklch(0.926 0.082 49);
		--brand-300: oklch(0.864 0.128 48);
		--brand-400: oklch(0.786 0.161 47);
		--brand-500: oklch(0.78 0.19 52);
		--brand-600: oklch(0.622 0.187 44.5);
		--brand-700: oklch(0.544 0.165 42.5);
		--brand-800: oklch(0.455 0.136 40.5);
		--brand-900: oklch(0.391 0.11 38.5);
		--brand-950: oklch(0.274 0.07 36);
		--brand: oklch(0.78 0.19 52);
		--brand-foreground: #08090a;
		--brand-text: var(--brand);
		--brand-muted: oklch(0.26 0.06 48);
		--product-icon-accent: var(--brand);
		--ring: var(--brand);
		--sidebar: #0a0b0c;
		--sidebar-foreground: #f7f8f8;
		--sidebar-primary: #ffffff;
		--sidebar-primary-foreground: #08090a;
		--sidebar-accent: #161718;
		--sidebar-accent-foreground: #f7f8f8;
		--sidebar-border: #23252a;
		--sidebar-ring: var(--brand);
		--chart-1: #ff8e24;
		--chart-2: #4cc9d9;
		--chart-3: #8b5cf6;
		--chart-4: #3fb950;
		--chart-5: #eb5757;
		--surface-canvas: var(--background);
		--surface-card: var(--card);
		--surface-popover: var(--popover);
		--surface-muted: var(--muted);
		--surface-subtle: color-mix(in oklab, var(--muted) 65%, var(--card));
		--surface-track: color-mix(in oklab, var(--foreground) 8%, transparent);
		--surface-active: var(--background);
		--surface-hover: color-mix(in oklab, var(--foreground) 4%, transparent);
		--surface-input: color-mix(in oklab, var(--input) 30%, transparent);
		--surface-lane: color-mix(in oklab, var(--muted) 40%, transparent);
		--surface-raised: var(--card);
		--surface-table-header: var(--muted);
		--surface-weekend: color-mix(in oklab, var(--muted) 25%, transparent);
		--surface-event-chip: color-mix(in oklab, var(--muted) 60%, transparent);
		--content-primary: var(--foreground);
		--content-secondary: var(--muted-foreground);
		--content-tertiary: color-mix(in oklab, var(--muted-foreground) 94%, var(--background));
		--border-subtle: color-mix(in oklab, var(--border) 70%, transparent);
		--border-control: var(--input);
		--border-active: transparent;
		--border-lane: transparent;
		--shadow-active: 0 1px 2px rgb(0 0 0 / 0.28);
		--shadow-deep-value: 0 12px 32px rgb(0 0 0 / 0.45);
		--ring-destructive: color-mix(in oklab, var(--destructive) 40%, transparent);
		--tone-success-bg: color-mix(in oklab, var(--success) 22%, transparent);
		--tone-success-border: color-mix(in oklab, var(--success) 45%, transparent);
		--tone-success-text: var(--success);
		--tone-warning-bg: color-mix(in oklab, var(--warning) 22%, transparent);
		--tone-warning-border: color-mix(in oklab, var(--warning) 45%, transparent);
		--tone-warning-text: var(--warning);
		--tone-info-bg: color-mix(in oklab, var(--info) 22%, transparent);
		--tone-info-border: color-mix(in oklab, var(--info) 45%, transparent);
		--tone-info-text: var(--info);
		--tone-destructive-bg: color-mix(in oklab, var(--destructive) 20%, transparent);
		--tone-destructive-border: color-mix(in oklab, var(--destructive) 55%, transparent);
		--tone-destructive-text: var(--destructive);
		--tone-neutral-bg: var(--muted);
		--tone-neutral-border: var(--border);
		--tone-neutral-text: var(--muted-foreground);
	}
</style>
