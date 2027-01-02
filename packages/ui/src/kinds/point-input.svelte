<!--
@component
Edits a `point`: a compact trigger opens address suggestions and the map. Typed coordinates, a map click or marker drag,
and the browser's location also set the point.
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { Value, Point } from './kind.js';

	/**
	 * A `point` field. Typing an address geocodes it (the host's geocoder, else the keyless default) and the
	 * map and value follow the best match; typed "lat, lng" is taken as is. A pick on the map, a marker drag or "use my
	 * location" set the point and look up its address. `address` is the sibling text field's value, shown in the trigger;
	 * `on_address` receives what the box holds (`Field address="<field>"` wires both).
	 */
	export type PointInputProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The current point; anything that is not a point counts as empty. */
		value: Value;
		/** Called with the chosen point, or `null` when cleared. */
		on_change(next: Point | null): void;
		/** The sibling address text, shown in the trigger (else the looked-up address, else the coordinates). */
		address?: string | null;
		/** Called with the address typed or looked up for the point. */
		on_address?(address: string | null): void;
		/** The id on the trigger, for `<label for>`; an enclosing `FieldControl` supplies one. */
		id?: string;
		/** Muted and inert. */
		disabled?: boolean;
		/** Marks the trigger invalid. */
		invalid?: boolean;
		/** When true, hides the Clear point button in the picker popover. */
		required?: boolean;
		/** Show the map (default true). */
		map?: boolean;
	};
</script>

<script lang="ts">
	import Icon from '../primitives/icon/iconify.svelte';
	import { Effect, FiberHandle } from 'effect';
	import { create_listbox } from '../behaviors/index.js';
	import { attach, fork } from '../effect/index.js';
	import Input from '../primitives/input/input.svelte';
	import * as Popover from '../primitives/popover/index.js';
	import { CONTROL_ICON, SELECT_TRIGGER } from './classes.js';
	import { claimFieldControl, cn, ui_text } from '../primitives/utils.js';
	import { photon_geocoder, regionOf, type Geocoder } from './context.js';
	import { formatPoint, isPoint, parsePoint } from './kind.js';
	import PointMap from './point-map.svelte';

	let {
		ctx,
		value,
		on_change,
		address = null,
		on_address,
		id = claimFieldControl(),
		disabled = false,
		invalid = false,
		required = false,
		map = true
	}: PointInputProps = $props();
	const host = $derived(ctx.ui.kinds);
	const geocoder: Geocoder = $derived(host.geocoder ?? photon_geocoder);
	const t = ui_text();
	const uid = $props.id();
	const point = $derived(((v) => (isPoint(v) ? v : null))(value));

	type Hit = { point: Point; address: string };
	type SearchState =
		| { readonly _tag: 'idle' }
		| { readonly _tag: 'searching' }
		| { readonly _tag: 'results'; readonly hits: readonly Hit[] }
		| { readonly _tag: 'failed' };
	let text = $state(''),
		open = $state(false),
		looked = $state<string | null>(null);
	let searchInput = $state<HTMLInputElement | null>(null);
	let search = $state.raw<SearchState>({ _tag: 'idle' });
	const hits = $derived<readonly Hit[]>(search._tag === 'results' ? search.hits : []);
	const searching = $derived(search._tag === 'searching');
	const lb = create_listbox({
		id: `${uid}-places`,
		items: () => hits.map((hit, i) => ({ value: String(i), label: hit.address })),
		focus: 'virtual',
		filter: false,
		on_activate: (item) => {
			const hit = hits[Number(item.value)];
			if (hit !== undefined) choose(hit);
		}
	});
	const active = $derived(lb.active === undefined ? 0 : Number(lb.active));
	// the trigger shows the stored address, else the address last looked up for the point, else its coordinates
	const shown = $derived(address ?? looked ?? (point === null ? '' : formatPoint(point)));

	let requests: FiberHandle.FiberHandle | undefined,
		asked = 0;
	const lifetime = attach(() =>
		Effect.gen(function* () {
			requests = yield* FiberHandle.make();
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					requests = undefined;
					asked++;
				})
			);
			yield* Effect.never;
		})
	);
	const start = (work: Effect.Effect<unknown>) => {
		if (requests !== undefined) fork(FiberHandle.run(requests, work));
	};
	const reverse = (point: Point) =>
		geocoder
			.reverse?.(point)
			.pipe(Effect.catch((error) => Effect.logWarning(error).pipe(Effect.as(null)))) ??
		Effect.succeed(null);
	function typed(q: string) {
		text = q;
		looked = null;
		search = { _tag: 'idle' };
		const n = ++asked;
		const at = parsePoint(q);
		if (at !== null) {
			on_change(at);
			on_address?.(null);
			start(
				Effect.sleep(600).pipe(
					Effect.flatMap(() => reverse(at)),
					Effect.tap((name) =>
						Effect.sync(() => {
							if (n === asked && name) {
								looked = name;
								on_address?.(name);
							}
						})
					)
				)
			);
			return;
		}
		on_address?.(q.trim() === '' ? null : q);
		if (q.trim() === '') {
			on_change(null);
			start(Effect.void);
			return;
		}
		if (q.trim().length < 3) {
			start(Effect.void);
			return;
		}
		start(
			Effect.sleep(350).pipe(
				Effect.tap(() =>
					Effect.sync(() => {
						if (n === asked) search = { _tag: 'searching' };
					})
				),
				Effect.flatMap(() => {
					const region = regionOf(host.locale);
					return geocoder.search(q.trim(), region === undefined ? {} : { region });
				}),
				Effect.tap((found) =>
					Effect.sync(() => {
						if (n !== asked) return;
						const nextHits = [...found.slice(0, 5)];
						search = { _tag: 'results', hits: nextHits };
						if (nextHits[0] !== undefined) {
							lb.highlight('0');
							on_change(nextHits[0].point);
						}
					})
				),
				Effect.tapError((cause) => Effect.logWarning('Address search failed', cause)),
				Effect.catch(() =>
					Effect.sync(() => {
						if (n === asked) search = { _tag: 'failed' };
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						if (n === asked && search._tag === 'searching') search = { _tag: 'idle' };
					})
				)
			)
		);
	}
	function preview(i: number) {
		lb.highlight(String(i));
		if (hits[i]) on_change(hits[i].point);
	}
	function choose(hit: Hit) {
		asked++;
		search = { _tag: 'idle' };
		text = hit.address;
		on_change(hit.point);
		on_address?.(hit.address);
		looked = hit.address;
		open = false;
	}
	/** A point from the map or the device: set it, then name it when the geocoder can. */
	function set(p: Point) {
		const n = ++asked;
		search = { _tag: 'idle' };
		on_change(p);
		looked = null;
		text = formatPoint(p);
		start(
			reverse(p).pipe(
				Effect.tap((name) =>
					Effect.sync(() => {
						if (n !== asked || !name) return;
						looked = text = name;
						on_address?.(name);
					})
				)
			)
		);
	}
	function keys(e: KeyboardEvent) {
		if (hits.length === 0) return;
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
			lb.input_attrs(true).onkeydown(e);
			const nextHit = hits[Number(lb.active)];
			if (nextHit !== undefined) on_change(nextHit.point);
		} else if (e.key === 'Enter') {
			lb.input_attrs(true).onkeydown(e);
		} else if (e.key === 'Escape') search = { _tag: 'idle' };
	}

	const canLocate = typeof navigator !== 'undefined' && 'geolocation' in navigator;
	let locationState = $state<'idle' | 'locating' | 'denied'>('idle');
	function locate() {
		locationState = 'locating';
		const location = Effect.callback<Point, GeolocationPositionError>((resume) => {
			let cancelled = false;
			navigator.geolocation.getCurrentPosition(
				(position) => {
					if (!cancelled)
						resume(
							Effect.succeed({
								lat: Number(position.coords.latitude.toFixed(6)),
								lng: Number(position.coords.longitude.toFixed(6))
							})
						);
				},
				(error) => {
					if (!cancelled) resume(Effect.fail(error));
				},
				{ enableHighAccuracy: true, timeout: 15_000 }
			);
			return Effect.sync(() => {
				cancelled = true;
			});
		});
		start(
			location.pipe(
				Effect.tap((point) =>
					Effect.sync(() => {
						locationState = 'idle';
						set(point);
					})
				),
				Effect.tapError((cause) => Effect.logWarning('Geolocation lookup failed', cause)),
				Effect.catch(() =>
					Effect.sync(() => {
						locationState = 'denied';
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						if (locationState === 'locating') locationState = 'idle';
					})
				)
			)
		);
	}
</script>

<div class="contents" {@attach lifetime}>
	<Popover.Root bind:open>
		<Popover.Trigger
			{id}
			{disabled}
			aria-invalid={invalid ? 'true' : undefined}
			data-point-picker
			onclick={() => {
				text = shown;
				search = { _tag: 'idle' };
			}}
			class={cn(SELECT_TRIGGER, !shown && 'text-muted-foreground')}
		>
			<Icon icon="lucide:map-pin" class={CONTROL_ICON} />
			<span class="min-w-0 flex-1 truncate">{shown || t('searchAddress')}</span>
			<Icon icon="lucide:chevrons-up-down" class="{CONTROL_ICON} selector-chevron" />
		</Popover.Trigger>
		<Popover.Content
			align="start"
			class="grid w-[min(30rem,calc(100vw-1rem))] gap-2 p-2"
			data-point-options
		>
			<div class="flex items-center gap-2">
				<div class="relative min-w-0 flex-1">
					<Icon
						icon={searching ? 'lucide:loader-circle' : 'lucide:search'}
						class={cn(
							'pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground',
							searching && 'animate-spin'
						)}
					/>
					<Input
						bind:ref={searchInput}
						type="search"
						inputmode="search"
						enterkeyhint="search"
						autocorrect="off"
						spellcheck={false}
						value={text}
						oninput={(e) => typed(e.currentTarget.value)}
						onkeydown={keys}
						placeholder={t('searchAddress')}
						autocomplete="off"
						role="combobox"
						aria-autocomplete="list"
						aria-expanded={hits.length > 0}
						aria-controls={lb.id}
						aria-activedescendant={hits.length > 0 ? lb.active_id : undefined}
						class={cn('pl-8', text !== '' && !disabled && 'pr-8')}
						{disabled}
					/>
					{#if text !== '' && !disabled}
						<button
							type="button"
							class="hit-expand absolute top-1/2 right-1.5 grid size-5 -translate-y-1/2 place-items-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
							aria-label={t('clear')}
							data-point-search-clear
							onpointerdown={(e) => e.preventDefault()}
							onclick={() => {
								asked++;
								text = '';
								search = { _tag: 'idle' };
								searchInput?.focus();
							}}
						>
							<Icon icon="lucide:x" class="size-3.5" />
						</button>
					{/if}
				</div>
				{#if canLocate}
					<button
						type="button"
						class="border-input hover:bg-accent grid size-8 shrink-0 place-items-center rounded-md border"
						onclick={locate}
						disabled={disabled || locationState === 'locating'}
						aria-label={t('useMyLocation')}
						title={t('useMyLocation')}
					>
						<Icon
							icon={locationState === 'locating' ? 'lucide:loader-circle' : 'lucide:locate-fixed'}
							class={cn('size-4', locationState === 'locating' && 'animate-spin')}
						/>
					</button>
				{/if}
			</div>
			{#if hits.length > 0}
				<ul
					id={lb.id}
					class="grid max-h-40 gap-0.5 overflow-auto rounded-md border p-1"
					role="listbox"
					data-point-suggestions
				>
					{#each hits as hit, i (`${hit.point.lat},${hit.point.lng},${hit.address}`)}
						{@const opt = lb.option_attrs(String(i))}
						<li
							id={opt.id}
							role="option"
							aria-selected={i === active}
							data-highlighted={opt['data-highlighted']}
						>
							<button
								type="button"
								class={cn(
									'flex w-full items-start gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-muted',
									i === active && 'bg-muted'
								)}
								onmousedown={(e) => e.preventDefault()}
								onmousemove={() => preview(i)}
								onclick={() => choose(hit)}
							>
								<Icon
									icon="lucide:map-pin"
									class="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
								/>
								<span class="min-w-0">{hit.address}</span>
							</button>
						</li>
					{/each}
				</ul>
			{:else if search._tag === 'failed'}<p class="text-xs text-muted-foreground">
					{t('addressSearchUnavailable')}
				</p>{/if}
			{#if map}<PointMap
					value={point}
					on_pick={set}
					{disabled}
					pan_on_touch
					class="h-48 sm:h-56"
				/>{/if}
			{#if point !== null}
				<div class="flex items-center justify-between gap-2">
					<p class="text-meta min-w-0 truncate tabular-nums">{formatPoint(point)}</p>
					{#if !required && !disabled}
						<button
							type="button"
							class="shrink-0 rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
							data-point-clear
							onclick={() => {
								asked++;
								search = { _tag: 'idle' };
								text = '';
								looked = null;
								on_change(null);
								on_address?.(null);
								open = false;
							}}
						>
							{t('clear')}
						</button>
					{/if}
				</div>
			{/if}
			{#if locationState === 'denied'}<p class="text-xs text-muted-foreground">
					{t('locationDenied')}
				</p>{/if}
		</Popover.Content>
	</Popover.Root>
</div>
