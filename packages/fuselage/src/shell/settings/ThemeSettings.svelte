<!--
	Settings → Organization → Appearance (`/workspace/organization/appearance`):
	Runtime workspace visual theme editor (inspired by tweakcn). Administrators and Norbius customize
	surface palette, brand accent, corner radius, and light/dark CSS tokens live at runtime without
	rebuilding workspace source. Edits preview instantaneously across the live workspace and restore
	cleanly if discarded or navigated away before saving.
-->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Effect, Schema } from 'effect';
	import { fork } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import {
		Badge,
		Button,
		Icon,
		Input,
		Spinner,
		SteadyLabel,
		toast
	} from '@norbital-ai/ui';
	import { Cluster, Scroll } from '@norbital-ai/ui/layout';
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
	type TokenGroup = { readonly id: string; readonly title: string; readonly tokens: readonly TokenDef[] };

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
		Record<ThemePalette, { readonly label: string; readonly hint: string; readonly chips: readonly [string, string, string] }>
	> = {
		warm: { label: 'Warm', hint: 'Paper & midnight', chips: ['#fdfdfc', '#f4f4f3', '#181816'] },
		neutral: { label: 'Neutral', hint: 'Slate & obsidian', chips: ['#f4f5f7', '#e8eaee', '#181a1f'] },
		crisp: { label: 'Crisp', hint: 'Pure white & black', chips: ['#ffffff', '#f4f4f5', '#09090b'] }
	};

	const RADIUS_META: Readonly<
		Record<ThemeRadius, { readonly label: string; readonly px: string; readonly cls: string }>
	> = {
		sharp: { label: 'Sharp', px: '4px', cls: 'rounded-[4px]' },
		default: { label: 'Default', px: '6px', cls: 'rounded-[6px]' },
		soft: { label: 'Soft', px: '10px', cls: 'rounded-[10px]' }
	};

	const HEX_RE = /^#[0-9a-fA-F]{6}$/;

	type Draft = {
		palette: ThemePalette;
		accent: ThemeAccent;
		radius: ThemeRadius;
		light: Record<string, string>;
		dark: Record<string, string>;
	};

	const toDraft = (theme: WorkspaceThemeDataType | null): Draft => ({
		palette: theme?.palette ?? 'warm',
		accent: toThemeAccent(theme?.accent),
		radius: theme?.radius ?? 'default',
		light: { ...(theme?.light ?? {}) },
		dark: { ...(theme?.dark ?? {}) }
	});

	const toThemeAccent = (value: string | undefined): ThemeAccent => {
		if (value === undefined) return 'orange';
		const preset = THEME_ACCENTS.find((item) => item === value);
		if (preset !== undefined) return preset;
		if (value.startsWith('#') && HEX_RE.test(value)) return `#${value.slice(1)}`;
		return 'orange';
	};

	const toTheme = (d: Draft): WorkspaceThemeDataType | null =>
		normalizeWorkspaceTheme({
			palette: d.palette,
			accent: d.accent,
			radius: d.radius,
			...(Object.keys(d.light).length > 0 ? { light: d.light } : {}),
			...(Object.keys(d.dark).length > 0 ? { dark: d.dark } : {})
		});

	let draft = $state<Draft>(toDraft(null));
	let customHex = $state('#1467a6');
	let editMode = $state<'light' | 'dark'>('light');
	let touched = $state(false);
	let openGroup = $state<string>('brand');

	type SaveState =
		| { readonly _tag: 'idle' }
		| { readonly _tag: 'saving' }
		| { readonly _tag: 'error'; readonly message: string };
	let saveState = $state<SaveState>({ _tag: 'idle' });

	const normalizedSaved = $derived(normalizeWorkspaceTheme(savedTheme));
	const normalizedDraft = $derived(toTheme(draft));
	const isDirty = $derived(JSON.stringify(normalizedDraft) !== JSON.stringify(normalizedSaved));
	const isDefault = $derived(normalizedDraft === null && normalizedSaved === null);

	watch(
		() => savedTheme,
		(next) => {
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
			(preset) => JSON.stringify(normalizeWorkspaceTheme(preset.theme)) === JSON.stringify(normalizedDraft)
		)?.id ?? null
	);

	const resolvedModeTokens = $derived(resolveThemeTokens(normalizedDraft, editMode));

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
		draft = { ...draft, palette };
	}

	function setAccent(accent: ThemeAccent): void {
		touched = true;
		saveState = { _tag: 'idle' };
		if (accent.startsWith('#')) customHex = accent;
		draft = { ...draft, accent };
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

	const commitTheme = Effect.fn('ThemeSettings.save')(function* (target: WorkspaceThemeDataType | null) {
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
	let previewTab = $state<'overview' | 'board' | 'activity'>('overview');
</script>

<div class="flex h-full min-h-0 flex-1 flex-col gap-3" data-theme-settings>
	<Scroll name="theme-settings" size="fill" layout="stack" gap="md">
		<div class="flex max-w-6xl flex-col gap-4">
			<!-- Preset strip -->
			<section class="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="flex flex-col gap-0.5">
						<div class="flex items-center gap-2">
							<h3 class="text-sm font-medium text-foreground">{t('Theme presets')}</h3>
							<Badge variant={normalizedDraft === null ? 'default' : 'brand'}>
								{normalizedDraft === null ? t('Default') : t('Customized')}
							</Badge>
						</div>
						<p class="text-meta">
							{t(
								'Pick a starting preset or tune surfaces, accent, radius, and CSS tokens live. Norbius can also adjust the theme on request.'
							)}
						</p>
					</div>
				</div>
				<div class="grid grid-cols-2 gap-2 sm:grid-cols-4" data-theme-presets>
					{#each THEME_PRESETS as preset (preset.id)}
						{@const active = activePresetId === preset.id}
						<button
							type="button"
							data-theme-preset={preset.id}
							aria-pressed={active}
							onclick={() => applyPreset(preset.theme)}
							class={[
								'flex cursor-pointer items-center justify-between gap-2 rounded-control border px-3 py-2 text-left text-xs font-medium transition-colors',
								active
									? 'border-brand bg-brand-muted/40 text-foreground ring-1 ring-brand/40'
									: 'border-border bg-background text-foreground hover:border-border-control hover:bg-surface-hover'
							]}
						>
							<span class="truncate">{t(preset.name)}</span>
							<span class="flex shrink-0 items-center -space-x-1" aria-hidden="true">
								{#each preset.swatches as color, i (i)}
									<span
										class="size-3.5 rounded-full border border-black/15"
										style:background-color={color}
									></span>
								{/each}
							</span>
						</button>
					{/each}
				</div>
			</section>

			<!-- Split workbench: controls + live preview -->
			<div class="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] lg:items-start">
				<!-- Left: Knobs & token editor -->
				<div class="flex min-w-0 flex-col gap-4">
					<!-- Core knobs: Palette, Accent, Radius -->
					<section class="flex flex-col gap-4 rounded-lg border border-border bg-card p-4">
						<!-- Palette -->
						<div class="flex flex-col gap-2">
							<span class="text-label">{t('Surface palette')}</span>
							<div class="grid grid-cols-3 gap-2" role="radiogroup" aria-label={t('Surface palette')}>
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
											'flex cursor-pointer flex-col gap-1.5 rounded-control border p-2.5 text-left transition-colors',
											active
												? 'border-brand bg-brand-muted/35 ring-1 ring-brand/40'
												: 'border-border bg-background hover:border-border-control'
										]}
									>
										<div class="flex items-center justify-between gap-1">
											<span class="text-xs font-medium text-foreground">{t(meta.label)}</span>
											<span class="flex items-center gap-0.5" aria-hidden="true">
												{#each meta.chips as chip, i (i)}
													<span
														class="size-3 rounded-xs border border-black/15"
														style:background-color={chip}
													></span>
												{/each}
											</span>
										</div>
										<span class="text-micro text-muted-foreground">{t(meta.hint)}</span>
									</button>
								{/each}
							</div>
						</div>

						<!-- Accent -->
						<div class="flex flex-col gap-2">
							<div class="flex flex-wrap items-center justify-between gap-2">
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
											'grid size-7 cursor-pointer place-items-center rounded-full border transition-transform hover:scale-105',
											active
												? 'border-foreground ring-2 ring-ring ring-offset-2 ring-offset-card'
												: 'border-black/15'
										]}
										style:background-color={ACCENT_SWATCHES[accent]}
									>
										{#if active}
											<Icon name="lucide:check" class="size-3.5 text-white drop-shadow-xs" />
										{/if}
									</button>
								{/each}
								<div class="ml-1 flex items-center gap-1.5 rounded-control border border-border bg-background px-2 py-1">
									<input
										type="color"
										aria-label={t('Custom accent colour')}
										value={HEX_RE.test(draft.accent) ? draft.accent : customHex}
										oninput={(event) => {
											const val = event.currentTarget.value;
											if (val.startsWith('#') && HEX_RE.test(val)) setAccent(`#${val.slice(1)}`);
										}}
										class="size-5 cursor-pointer rounded-xs border-0 bg-transparent p-0"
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
										class="w-18 bg-transparent font-mono text-xs text-foreground outline-none"
										data-theme-accent-hex
									/>
								</div>
							</div>
						</div>

						<!-- Radius -->
						<div class="flex flex-col gap-2">
							<span class="text-label">{t('Corner radius')}</span>
							<div class="grid grid-cols-3 gap-2" role="radiogroup" aria-label={t('Corner radius')}>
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
											'flex cursor-pointer items-center gap-2.5 rounded-control border px-3 py-2 text-left transition-colors',
											active
												? 'border-brand bg-brand-muted/35 ring-1 ring-brand/40'
												: 'border-border bg-background hover:border-border-control'
										]}
									>
										<span
											class={['size-5 shrink-0 border-2 border-foreground/70 bg-muted', meta.cls]}
											aria-hidden="true"
										></span>
										<span class="flex min-w-0 flex-col">
											<span class="text-xs font-medium text-foreground">{t(meta.label)}</span>
											<span class="font-mono text-micro text-muted-foreground">{meta.px}</span>
										</span>
									</button>
								{/each}
							</div>
						</div>
					</section>

					<!-- Advanced light/dark token overrides -->
					<section class="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
						<div class="flex flex-wrap items-center justify-between gap-2">
							<div class="flex flex-col gap-0.5">
								<div class="flex items-center gap-2">
									<h3 class="text-sm font-medium text-foreground">{t('Color tokens')}</h3>
									{#if overriddenCount > 0}
										<Badge variant="outline">{overriddenCount}</Badge>
									{/if}
								</div>
								<p class="text-meta">
									{t('Fine-tune semantic tokens separately for light and dark mode. Accepts hex, rgb, or oklch values.')}
								</p>
							</div>
							<div
								class="inline-flex h-8 items-center gap-0.5 rounded-control bg-surface-track p-0.5 text-xs"
								role="tablist"
								aria-label={t('Token mode')}
							>
								{#each (['light', 'dark'] as const) as mode (mode)}
									<button
										type="button"
										role="tab"
										aria-selected={editMode === mode}
										data-theme-token-mode={mode}
										onclick={() => (editMode = mode)}
										class={[
											'inline-flex h-full items-center gap-1.5 rounded-inset px-2.5 font-medium transition-colors',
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

						<div class="flex flex-col divide-y divide-border rounded-control border border-border">
							{#each TOKEN_GROUPS as group (group.id)}
								{@const expanded = openGroup === group.id}
								{@const groupOverrides = group.tokens.filter((item) => isTokenOverridden(item.key)).length}
								<div>
									<button
										type="button"
										aria-expanded={expanded}
										onclick={() => (openGroup = expanded ? '' : group.id)}
										class="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground hover:bg-surface-hover"
									>
										<span class="flex items-center gap-2">
											<span>{t(group.title)}</span>
											{#if groupOverrides > 0}
												<span class="rounded-badge bg-brand-muted px-1.5 py-0.5 font-mono text-micro text-brand-text tabular-nums">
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
										<div class="grid grid-cols-1 gap-2 border-t border-border/60 bg-background/60 p-3 sm:grid-cols-2">
											{#each group.tokens as token (token.key)}
												{@const overridden = isTokenOverridden(token.key)}
												<div class="flex items-center gap-2 rounded-control border border-border bg-card px-2 py-1.5">
													<input
														type="color"
														aria-label={`${t(token.label)} (${editMode})`}
														value={pickerValueFor(token.key)}
														oninput={(event) => setToken(token.key, event.currentTarget.value)}
														class="size-6 shrink-0 cursor-pointer rounded-xs border border-border bg-transparent p-0"
													/>
													<div class="flex min-w-0 flex-1 flex-col">
														<span class="truncate text-micro font-medium text-foreground">
															{t(token.label)}
														</span>
														<input
															type="text"
															value={displayValueFor(token.key)}
															aria-label={`--${token.key}`}
															data-theme-token={`${editMode}.${token.key}`}
															oninput={(event) => setToken(token.key, event.currentTarget.value)}
															class="w-full bg-transparent font-mono text-micro text-muted-foreground outline-none focus:text-foreground"
														/>
													</div>
													{#if overridden}
														<button
															type="button"
															title={t('Clear override')}
															aria-label={t('Clear override')}
															onclick={() => clearToken(token.key)}
															class="grid size-5 shrink-0 cursor-pointer place-items-center rounded-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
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
					</section>
				</div>

				<!-- Right: Live preview workbench -->
				<aside class="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card p-4 lg:sticky lg:top-0">
					<div class="flex items-center justify-between gap-2">
						<span class="text-sm font-medium text-foreground">{t('Live preview')}</span>
						<span class="text-micro text-muted-foreground">{t('Updates workspace live')}</span>
					</div>

					<!-- Mini chrome & tabs -->
					<div class="flex flex-col gap-3 rounded-control border border-border bg-background p-3">
						<div class="flex items-center justify-between gap-2">
							<div
								class="inline-flex h-7 items-center gap-0.5 rounded-control bg-surface-track p-0.5 text-micro"
								role="tablist"
							>
								{#each (['overview', 'board', 'activity'] as const) as item (item)}
									<button
										type="button"
										role="tab"
										aria-selected={previewTab === item}
										onclick={() => (previewTab = item)}
										class={[
											'inline-flex h-full items-center rounded-inset px-2 font-medium transition-colors',
											previewTab === item
												? 'bg-surface-active text-foreground inset-ring-1 inset-ring-border-active shadow-active'
												: 'text-content-secondary hover:text-foreground'
										]}
									>
										{t(item === 'overview' ? 'Overview' : item === 'board' ? 'Board' : 'Activity')}
									</button>
								{/each}
							</div>
							<Badge variant="outline">{t('Live')}</Badge>
						</div>

						<!-- Mini Kanban lane & card -->
						<div class="flex flex-col gap-2 rounded-control border border-border-lane bg-surface-lane p-2">
							<div class="flex items-center justify-between px-1 text-micro font-medium text-foreground">
								<span class="inline-flex items-center gap-1.5">
									<span class="size-2 rounded-full bg-info"></span>
									{t('In progress')}
								</span>
								<span class="text-muted-foreground tabular-nums">2</span>
							</div>
							<div class="flex flex-col gap-1 rounded-control border border-border bg-surface-raised p-2.5">
								<div class="flex items-center gap-1">
									<Badge variant="outline">{t('Request')}</Badge>
									<Badge variant="warning">{t('Needs you')}</Badge>
								</div>
								<span class="text-xs font-medium text-foreground">{t('Approve quarterly budget')}</span>
								<span class="text-micro text-muted-foreground">{t('Updated just now')}</span>
							</div>
						</div>

						<!-- Sample buttons & input -->
						<div class="flex flex-wrap items-center gap-1.5">
							<Button type="button">{t('Primary')}</Button>
							<Button type="button" variant="secondary">{t('Secondary')}</Button>
							<Button type="button" variant="outline">{t('Outline')}</Button>
							<Button type="button" variant="destructive">{t('Delete')}</Button>
						</div>

						<Input
							class="h-8"
							readonly
							value={t('Search records…')}
							aria-label={t('Preview input')}
						/>

						<!-- Status & chart bar swatches -->
						<div class="flex items-center gap-1.5" aria-hidden="true">
							<span class="h-2 flex-1 rounded-full bg-brand"></span>
							<span class="h-2 flex-1 rounded-full bg-success"></span>
							<span class="h-2 flex-1 rounded-full bg-warning"></span>
							<span class="h-2 flex-1 rounded-full bg-info"></span>
							<span class="h-2 flex-1 rounded-full bg-destructive"></span>
						</div>
					</div>

					<p class="text-meta">
						{t('Changes preview immediately on this screen and apply to everyone in the workspace once saved.')}
					</p>
				</aside>
			</div>

			{#if saveState._tag === 'error'}
				<p role="alert" class="text-sm text-destructive">{saveState.message}</p>
			{/if}
		</div>
	</Scroll>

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
