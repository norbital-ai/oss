<!--
@component
A `point` on our basemap (MapLibre over keyless vector tiles, following the theme). With `on_pick` a click or a marker
drag sets the point; without it the map is a static view. MapLibre loads only when a map mounts; a failed load or
style error leaves the rest of the field working.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import type { Map as MapLibre, Marker } from 'maplibre-gl';
	import { attach } from '../effect/index.js';
	import { basemap } from '../map/basemap.js';
	import { cn, ui_text } from '../primitives/utils.js';
	import type { Point } from './kind.js';

	let {
		value,
		on_pick,
		disabled = false,
		pan_on_touch = false,
		class: className
	}: {
		/** The coordinate pin shown on the map, or `null` when empty. */
		value: Point | null;
		/** Called when the viewer clicks the map or drops the draggable pin. */
		on_pick?(p: Point): void;
		/** Disables map interaction and dims the viewport. */
		disabled?: boolean;
		/** Allow single-finger touch drag panning (default `false` so inline form maps do not trap page scrolling). */
		pan_on_touch?: boolean;
		/** Extra classes on the map container. */
		class?: string;
	} = $props();
	const t = ui_text();
	/** Street level: where a known point is shown, and the least a value is zoomed to. */
	const STREET = 16;
	type MapState =
		| { readonly _tag: 'loading' }
		| {
				readonly _tag: 'ready';
				readonly map: MapLibre;
				readonly maplibre: typeof import('maplibre-gl');
				marker: Marker | undefined;
		  }
		| { readonly _tag: 'failed' };
	let mapState = $state.raw<MapState>({ _tag: 'loading' });
	const interactive = $derived(on_pick !== undefined && !disabled);
	const round = (lat: number, lng: number): Point => ({
		lat: Number(lat.toFixed(6)),
		lng: Number(lng.toFixed(6))
	});

	function place(p: Point | null) {
		if (mapState._tag !== 'ready') return;
		const readyState = mapState;
		const { map, maplibre } = readyState;
		if (p === null) {
			readyState.marker?.remove();
			readyState.marker = undefined;
			return;
		}
		if (readyState.marker === undefined) {
			const pin = document.createElement('span');
			pin.className =
				'grid size-11 cursor-grab place-items-center touch-none active:cursor-grabbing';
			const dot = document.createElement('span');
			dot.className =
				'block size-5 rounded-full border-2 border-background bg-brand shadow-[0_0_0_4px_color-mix(in_oklab,var(--color-brand)_25%,transparent)]';
			pin.append(dot);
			const placed = new maplibre.Marker({ element: pin, draggable: interactive })
				.setLngLat([p.lng, p.lat])
				.addTo(map);
			readyState.marker = placed;
			placed.on('dragend', () => {
				if (readyState.marker !== placed) return;
				const at = placed.getLngLat().wrap();
				on_pick?.(round(at.lat, at.lng));
			});
		} else readyState.marker.setLngLat([p.lng, p.lat]);
		// a typed or located point is always brought into view at street level; a drag within view leaves the map still
		if (map.getZoom() < STREET - 3) map.jumpTo({ center: [p.lng, p.lat], zoom: STREET });
		else if (!map.getBounds().contains([p.lng, p.lat])) map.jumpTo({ center: [p.lng, p.lat] });
	}

	const mount = attach((node: HTMLElement) =>
		Effect.gen(function* () {
			// interactive: the handlers below follow `interactive` after mount; a static map still pans its own view
			const opened = yield* basemap(node, {
				interactive: true,
				center: value === null ? [0, 20] : [value.lng, value.lat],
				zoom: value === null ? 1 : STREET
			});
			const own = opened.map;
			// ponytail: scroll zoom off, so a form still scrolls past the map; the zoom buttons and a pinch zoom it
			own.scrollZoom.disable();
			let loaded = false;
			own.once('load', () => {
				loaded = true;
			});
			own.on('error', () => {
				if (!loaded) mapState = { _tag: 'failed' };
			});
			own.on('click', (e) => {
				if (interactive) {
					const at = e.lngLat.wrap();
					on_pick?.(round(at.lat, at.lng));
				}
			});
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					if (mapState._tag !== 'failed') {
						mapState = { _tag: 'ready', map: own, maplibre: opened.maplibre, marker: undefined };
					}
				}),
				() =>
					Effect.sync(() => {
						if (mapState._tag === 'ready') mapState.marker?.remove();
						mapState = { _tag: 'loading' };
					})
			);
			yield* Effect.never;
		}).pipe(
			Effect.catch((error) =>
				Effect.logWarning(error).pipe(
					Effect.tap(() =>
						Effect.sync(() => {
							mapState = { _tag: 'failed' };
						})
					)
				)
			)
		)
	);
	$effect(() => {
		if (mapState._tag === 'ready') place(value);
	});
	$effect(() => {
		const on = interactive;
		if (mapState._tag !== 'ready') return;
		const { map, marker } = mapState;
		for (const h of [map.doubleClickZoom, map.touchZoomRotate, map.boxZoom, map.keyboard])
			if (on) h.enable();
			else h.disable();
		if (on && (pan_on_touch || !matchMedia('(pointer: coarse)').matches)) map.dragPan.enable();
		else map.dragPan.disable();
		map.touchZoomRotate.disableRotation();
		marker?.setDraggable(on);
	});
</script>

<div class="@container">
	<div
		class={cn(
			'relative isolate z-0 h-56 overflow-clip rounded-md border border-input bg-background @sm:h-64',
			disabled && 'pointer-events-none opacity-60 saturate-50',
			className
		)}
		aria-disabled={disabled || undefined}
	>
		<div class="size-full" {@attach mount} aria-label={on_pick ? t('pickOnMap') : undefined}></div>
		{#if mapState._tag === 'failed'}
			<p
				class="absolute inset-x-2 top-2 z-10 rounded-sm border border-border bg-background/95 p-2 text-xs text-muted-foreground"
			>
				{t('mapUnavailable')}
			</p>
		{/if}
	</div>
</div>
