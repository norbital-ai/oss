<!--
	@component
	A resizable preview web view, the only place a preview shows (it is never a destination of its own). One compact
	header: what it previews, a running build's status, the device (Phone, Tablet, Desktop as icons), the caller's details
	(ⓘ) and actions (…), Reload. Below, the page sits in a device bezel on a blueprint grid, so it never reads as part of
	the app around it. The page always lays out at the chosen size in its own CSS pixels — a desktop is a desktop even in
	a narrow pane — and is scaled down to fit, as a browser's device mode does (width × height · zoom, in the corner). Its
	right and bottom edges drag to any size. A new build (`version`) reloads it; the sandbox keeps it from navigating the
	page around it; the last size is remembered on this device, but a phone always opens at Phone, without the device
	buttons, and under a coarse pointer the header wraps. Studio's preview pane and the agent panel both use it.
-->
<script lang="ts">
	import { Button, Dialog, Icon, Popover, Spinner, TabStrip } from '../primitives/index.js';
	import { Cluster, Inline, Stack } from '../layout/index.js';
	import { Option, Schema } from 'effect';
	import {
		create_resize_box,
		create_toggle_group,
		PersistedState,
		supports_top_layer,
		watch
	} from '../behaviors/index.js';
	import type { Snippet } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import type { StudioTestRun } from '@norbital-ai/host-api';
	import { elapsed_text } from './elapsed.js';
	import TestResults from './TestResults.svelte';

	let {
		src,
		tests,
		title = 'Preview',
		label,
		version,
		status,
		details,
		menu,
		expanded = $bindable(false),
		on_close,
		t = (key: string) => key
	}: {
		/** The page's address; `null` while there is nothing to show (the Tests pane opens instead). */
		src: string | null;
		/** The latest test run, shown in a Tests pane beside the preview. */
		tests?: StudioTestRun | undefined;
		/** The frame's accessible title. Default `'Preview'`. */
		title?: string;
		/** What it previews (a draft, a commit): the header reads "Preview · <label>". */
		label?: string | undefined;
		/** The build it shows: a new one reloads the frame at the same address. */
		version?: string | undefined;
		/** A running build ("Building… · 0:05"): shown beside the label with a spinner. */
		status?: string | undefined;
		/** What the preview runs (data, build, expiry): behind ⓘ. */
		details?: Snippet;
		/** The caller's actions (rebuild, live data, exit): behind …; each receives a closer for the menu. */
		menu?: Snippet<[() => void]>;
		/** Expand the same interactive frame into a modal, preserving its page state. */
		expanded?: boolean;
		/** Shows a Close button that calls it. */
		on_close?: () => void;
		/** Translates the frame's English strings (keys are the English text). Default: identity. */
		t?: (key: string) => string;
	} = $props();

	let pane = $state('preview');
	watch(
		() => src,
		(next) => {
			if (next === null) pane = 'tests';
		}
	);
	const testColor = $derived(
		tests?.state === 'running'
			? 'text-info'
			: tests?.state === 'passed'
				? 'text-success'
				: tests?.state === 'failed'
					? 'text-destructive'
					: 'text-muted-foreground'
	);
	const Size = Schema.Struct({ width: Schema.Number, height: Schema.Number });
	type Size = typeof Size.Type;
	const KEY = 'norbital.preview.size';
	const MIN = 240;
	const PRESETS = [
		{ name: 'Phone', icon: 'lucide:smartphone', size: { width: 390, height: 844 } },
		{ name: 'Tablet', icon: 'lucide:tablet', size: { width: 820, height: 1180 } },
		{ name: 'Desktop', icon: 'lucide:monitor', size: { width: 1440, height: 900 } }
	] as const;
	const DESKTOP: Size = PRESETS[2].size;

	const persistedSize = new PersistedState<Size>(KEY, DESKTOP, {
		serializer: {
			serialize: JSON.stringify,
			deserialize: (raw) =>
				Option.getOrElse(
					Schema.decodeUnknownOption(Schema.fromJsonString(Size))(raw),
					() => DESKTOP
				)
		}
	});
	function remember(next: Size): void {
		persistedSize.current = next;
	}

	const narrow = new MediaQuery('max-width: 47.999rem');
	const touch = new MediaQuery('pointer: coarse');
	// a 36px thumb floor overruns one line; a mouse keeps the line and truncates the label
	const Row = $derived(touch.current ? Cluster : Inline);
	// a phone has no device buttons to leave a remembered desktop size with
	let size = $state<Size>(narrow.current ? PRESETS[0].size : persistedSize.current);
	let frame = $state<HTMLDivElement | null>(null);
	let reloads = $state(0);
	type PreviewLoad =
		| {
				readonly kind: 'loading';
				readonly key: string;
				readonly since: number;
				readonly now: number;
		  }
		| { readonly kind: 'ready'; readonly key: string }
		| { readonly kind: 'failed'; readonly key: string; readonly message: string };
	// the frame's own load: a spinner over it until this address and build have loaded, so it never looks stuck
	const loadKey = $derived(`${reloads}:${version ?? ''}:${src}`);
	let loadState = $state.raw<PreviewLoad>({
		kind: 'loading',
		key: '',
		since: Date.now(),
		now: Date.now()
	});
	watch(
		() => loadKey,
		(key) => {
			const started = Date.now();
			// a frame that loads as it mounts has loaded before this runs
			if (loadState.key !== key) loadState = { kind: 'loading', key, since: started, now: started };
			if (src === null) return;
			const controller = new AbortController();
			let cancelled = false;
			const clock = setInterval(() => {
				if (loadState.kind === 'loading' && loadState.key === key) {
					loadState = { ...loadState, now: Date.now() };
				}
			}, 1_000);
			let retry: ReturnType<typeof setTimeout> | undefined;
			const stop = () => {
				cancelled = true;
				controller.abort();
				clearInterval(clock);
				clearTimeout(retry);
			};
			// another origin's answer cannot be read, and asking for it only fails: its frame's load is all there is to go by
			if (new URL(src, location.href).origin !== location.origin) return stop;
			// the address itself: an error status is a reason to show, except a busy host (503), which is waited out
			// with the loading card up; a redirect (the hand-off) answers nothing readable
			void fetch(src, {
				redirect: 'manual',
				credentials: 'include',
				signal: controller.signal
			}).then(
				(response) => {
					if (cancelled || key !== loadKey) return;
					if (response.status === 503) retry = setTimeout(() => reloads++, 5_000);
					else if (response.status >= 400) {
						loadState = {
							kind: 'failed',
							key,
							message: `${response.status} ${response.statusText}`.trim()
						};
					}
				},
				(error: unknown) => {
					if (cancelled || key !== loadKey) return;
					if (
						(error instanceof DOMException || error instanceof Error) &&
						error.name === 'AbortError'
					)
						return;
					loadState = {
						kind: 'failed',
						key,
						message: error instanceof Error ? error.message : String(error)
					};
				}
			);
			return stop;
		}
	);
	let menuOpen = $state(false);
	let previewShell = $state<HTMLDivElement | null>(null);
	let expandButton = $state<HTMLButtonElement | HTMLAnchorElement | null>(null);
	// The top layer keeps this same iframe alive while the native dialog owns focus and dismissal.
	$effect(() => {
		if (expanded && previewShell !== null) {
			if (supports_top_layer() && !previewShell.matches(':popover-open')) {
				previewShell.showPopover();
			}
			previewShell.focus();
		}
	});
	// the room the frame has; the page keeps its size and is drawn at `zoom` to fit it
	let roomWidth = $state(0),
		roomHeight = $state(0);
	const zoom = $derived(
		roomWidth === 0 || roomHeight === 0
			? 1
			: Math.min(1, roomWidth / size.width, roomHeight / size.height)
	);

	function choose(next: Size): void {
		size = next;
		remember(next);
	}
	const resizer = create_resize_box({
		size: () => size,
		on_change: (next) => {
			size = next;
		},
		on_commit: (final) => remember(final),
		min_width: MIN,
		min_height: MIN,
		scale: () => zoom
	});
	const dragging = $derived(resizer.dragging);
	// the room's padding and the bezel around the page: what the scaled page cannot use
	const BEZEL = 24 + 14;
	// Svelte Flow's dotted canvas: a 1px dot every 20px on the page's own background
	const GRID =
		'radial-gradient(circle, color-mix(in oklab, var(--color-muted-foreground) 45%, transparent) 1px, transparent 1px)';
	const HANDLE = 'hit-expand absolute touch-none bg-border/0 transition-colors hover:bg-primary/30';
	const activePreset = $derived(
		PRESETS.find((preset) => size.width === preset.size.width && size.height === preset.size.height)
			?.name
	);
	const deviceToggle = create_toggle_group({
		items: () => PRESETS.map((preset) => preset.name),
		mode: 'single',
		value: () => (activePreset !== undefined ? [activePreset] : []),
		on_change: (values) => {
			const picked = PRESETS.find((preset) => preset.name === values[0]);
			if (picked !== undefined) choose({ ...picked.size });
		}
	});
</script>

<Dialog.Root bind:open={expanded}>
	<Dialog.ContentPrimitive
		force_mount
		prevent_scroll={expanded}
		on_close_auto_focus={(event) => {
			event.preventDefault();
			expandButton?.focus();
		}}
	>
		{#snippet child({ props })}
			<div
				{...props}
				bind:this={previewShell}
				popover={expanded && supports_top_layer() ? 'manual' : undefined}
				role={expanded ? 'dialog' : undefined}
				aria-modal={expanded ? true : undefined}
				data-preview-expanded={expanded || undefined}
				class={expanded
					? 'preview-frame fixed inset-4 z-50 m-0 flex min-h-0 min-w-0 max-w-none flex-col overflow-hidden rounded-lg border border-border bg-popover p-0 shadow-deep max-sm:inset-0 max-sm:rounded-none max-sm:border-0 max-sm:pt-[env(safe-area-inset-top,0px)] max-sm:pb-[var(--safe-bottom,0px)]'
					: 'preview-frame flex min-h-0 min-w-0 flex-1 flex-col'}
			>
				<Dialog.Title class="sr-only">{t(title)}</Dialog.Title>
				<Dialog.Description class="sr-only"
					>{t(
						'Interactive preview. Close the expanded view to return to your work.'
					)}</Dialog.Description
				>
				<Stack gap="none" size="fill">
					<TabStrip
						level={2}
						class="px-4"
						label={t('Preview panels')}
						value={pane}
						on_value_change={(value) => (pane = value)}
						items={[
							{ name: 'preview', title: t('Preview'), icon: 'lucide:monitor' },
							{
								name: 'tests',
								title:
									tests === undefined
										? t('Verify')
										: `${t('Verify')} · ${t(tests.state === 'running' ? 'Running' : tests.state === 'passed' ? 'Passed' : tests.state === 'failed' ? 'Failed' : 'Empty')}`,
								icon: 'lucide:shield-check',
								icon_class: testColor
							}
						]}
					/>
					<Row
						gap="xs"
						class="min-h-9 border-b border-border/60 px-4 text-micro text-muted-foreground pointer-coarse:min-h-9"
					>
						<strong class="min-w-0 truncate text-xs font-medium text-foreground"
							>{label ?? t('Preview')}</strong
						>
						{#if pane === 'preview'}
							{#if status !== undefined}
								<span role="status" class="inline-flex shrink-0 items-center gap-1 text-foreground"
									><Spinner class="size-3" />{status}</span
								>
							{/if}
							<span class="flex-1"></span>
							{#if !narrow.current}
								<span
									class="inline-flex shrink-0 rounded-md bg-muted/60 p-0.5"
									{...deviceToggle.root_attrs()}
									aria-label={t('Device')}
								>
									{#each PRESETS as preset (preset.name)}
										{@const on = activePreset === preset.name}
										<button
											{...deviceToggle.item_attrs(preset.name)}
											{@attach deviceToggle.item(preset.name)}
											class="hit-expand grid size-6 place-items-center rounded {on
												? 'bg-background text-foreground'
												: 'hover:text-foreground'}"
											aria-label={t(preset.name)}
											title={t(preset.name)}
										>
											<Icon name={preset.icon} class="size-3.5" />
										</button>
									{/each}
								</span>
							{/if}
							{#if details !== undefined}
								<Popover.Root>
									<Popover.Trigger
										class="hit-expand grid size-7 shrink-0 place-items-center rounded-md hover:bg-accent hover:text-foreground active:bg-accent"
										aria-label={t('Details')}
										title={t('Details')}
									>
										<Icon name="lucide:info" class="size-3.5" />
									</Popover.Trigger>
									<Popover.Content
										align="end"
										class="w-[min(18rem,calc(100vw-1rem))] p-3 text-micro text-muted-foreground"
										>{@render details()}</Popover.Content
									>
								</Popover.Root>
							{/if}
							{#if menu !== undefined}
								<Popover.Root bind:open={menuOpen}>
									<Popover.Trigger
										class="hit-expand grid size-7 shrink-0 place-items-center rounded-md hover:bg-accent hover:text-foreground active:bg-accent"
										aria-label={t('More')}
										title={t('More')}
									>
										<Icon name="lucide:ellipsis" class="size-3.5" />
									</Popover.Trigger>
									<Popover.Content
										align="end"
										class="grid w-[min(14rem,calc(100vw-1rem))] gap-0.5 p-1"
										>{@render menu(() => (menuOpen = false))}</Popover.Content
									>
								</Popover.Root>
							{/if}
							<Button
								variant="ghost"
								class="hit-expand size-7 shrink-0 p-0"
								aria-label={t('Reload')}
								title={t('Reload')}
								onclick={() => reloads++}
							>
								<Icon name="lucide:rotate-cw" class="size-3.5" />
							</Button>
						{:else}<span class="flex-1"></span>{/if}
						<Button
							bind:ref={expandButton}
							variant="ghost"
							class="hit-expand size-7 shrink-0 p-0"
							aria-label={t(expanded ? 'Collapse preview' : 'Expand preview')}
							title={t(expanded ? 'Collapse preview' : 'Expand preview')}
							onclick={() => (expanded = !expanded)}
						>
							<Icon name={expanded ? 'lucide:minimize-2' : 'lucide:maximize-2'} class="size-3.5" />
						</Button>
						{#if on_close !== undefined}
							<Button
								variant="ghost"
								class="hit-expand size-7 shrink-0 p-0"
								aria-label={t('Close preview')}
								title={t('Close preview')}
								onclick={on_close}
								data-preview-close
							>
								<Icon name={expanded ? 'lucide:x' : 'lucide:panel-right-close'} class="size-3.5" />
							</Button>
						{/if}
					</Row>
					{#if pane === 'tests'}<TestResults run={tests} {t} />{/if}
					<div
						class={pane === 'preview' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
						aria-hidden={pane !== 'preview'}
					>
						{#if src === null}
							<p class="grid min-h-40 flex-1 place-items-center p-4 text-xs text-muted-foreground">
								{t('Build a preview to view the app.')}
							</p>
						{:else}
							<!-- a canvas: the page is a device on a dotted canvas, never part of the app around it -->
							<div
								class="relative grid min-h-0 flex-1 place-items-center overflow-hidden bg-background p-3"
								style:background-image={GRID}
								style:background-size="20px 20px"
								bind:clientWidth={
									null,
									(w: number | null | undefined) => (roomWidth = Math.max(0, (w ?? 0) - BEZEL))
								}
								bind:clientHeight={
									null,
									(h: number | null | undefined) => (roomHeight = Math.max(0, (h ?? 0) - BEZEL))
								}
							>
								<!-- the bezel; inside it the box is the scaled size, the page laid out at the full size and drawn at `zoom` -->
								<div
									class="relative mx-auto w-fit rounded-lg border border-border bg-card p-1.5 shadow-deep"
								>
									<div
										bind:this={frame}
										class="relative overflow-hidden rounded-md bg-background ring-1 ring-border/60"
										style:width={`${size.width * zoom}px`}
										style:height={`${size.height * zoom}px`}
									>
										{#key loadKey}
											<iframe
												title={t(title)}
												{src}
												onload={() => {
													if (loadState.kind !== 'failed' || loadState.key !== loadKey) {
														loadState = { kind: 'ready', key: loadKey };
													}
												}}
												sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
												class="origin-top-left border-0 bg-background {dragging
													? 'pointer-events-none'
													: ''}"
												style:width={`${size.width}px`}
												style:height={`${size.height}px`}
												style:transform={zoom < 1 ? `scale(${zoom})` : undefined}
											></iframe>
										{/key}
										{#if loadState.kind !== 'ready' || loadState.key !== loadKey}
											<!-- never a blank frame: a calm card over the canvas says what is happening, or why it failed -->
											<div
												class="absolute inset-0 grid place-items-center bg-background p-4"
												style:background-image={GRID}
												style:background-size="20px 20px"
												role={loadState.kind === 'failed' ? 'alert' : 'status'}
												data-preview-loading={loadState.kind !== 'failed' || undefined}
												data-preview-failed={loadState.kind === 'failed' || undefined}
											>
												<Stack
													gap="xs"
													align="center"
													class="max-w-64 rounded-lg border border-border bg-card px-4 py-3 text-center"
												>
													{#if loadState.kind === 'failed'}
														<Icon name="lucide:circle-alert" class="size-4 text-destructive" />
														<p class="text-sm font-medium text-foreground">
															{t('The preview could not load')}
														</p>
														<p class="text-meta">{loadState.message}</p>
														<Button variant="outline" onclick={() => reloads++}>{t('Retry')}</Button
														>
													{:else}
														<Spinner class="size-4" />
														<p class="text-sm font-medium text-foreground">
															{t('Starting the preview…')}
														</p>
														<p class="text-meta">
															{label ?? t('Preview')} · {elapsed_text(
																loadState.kind === 'loading' ? loadState.now - loadState.since : 0
															)}
														</p>
													{/if}
												</Stack>
											</div>
										{/if}
									</div>
									<!-- the bezel's edges drag with a pointer or nudge with arrow keys via `create_resize_box` -->
									<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
									<span
										{...resizer.handle_attrs('x', t('Resize width'))}
										class="{HANDLE} top-0 -right-1 h-full w-2 cursor-ew-resize"
									></span>
									<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
									<span
										{...resizer.handle_attrs('y', t('Resize height'))}
										class="{HANDLE} -bottom-1 left-0 h-2 w-full cursor-ns-resize"
									></span>
									<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
									<span
										{...resizer.handle_attrs('xy', t('Resize preview'))}
										class="{HANDLE} -right-1 -bottom-1 size-3 cursor-nwse-resize"
									></span>
								</div>
								<span
									class="absolute right-2 bottom-1 font-mono text-micro text-muted-foreground tabular-nums"
									aria-live="polite"
									>{size.width} × {size.height}{#if zoom < 1}
										· {Math.round(zoom * 100)}%{/if}</span
								>
							</div>
						{/if}
					</div>
				</Stack>
			</div>
		{/snippet}
	</Dialog.ContentPrimitive>
</Dialog.Root>

<style>
	.preview-frame::backdrop {
		background: color-mix(in oklab, var(--color-background) 80%, transparent);
	}
	.preview-frame[data-preview-expanded] {
		width: auto;
		height: auto;
	}
</style>
