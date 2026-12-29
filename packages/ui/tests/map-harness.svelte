<script lang="ts">
	import type { UiContext } from '../src/client/contract.js';
	import { Layer, ManagedRuntime } from 'effect';
	import { onDestroy } from 'svelte';
	import Map, { type MapOverlay, type MapPin, type MapRoute } from '../src/map/Map.svelte';
	import type { ViewFuselage } from '../src/client/contract.ts';
	import type { Point } from '../src/kinds/kind.js';
	import { mount_edge } from '../src/effect/index.ts';
	let {
		fuselage,
		card = false,
		plan = true,
		lasso = true,
		on_place,
		routes = [],
		pins = []
	}: {
		fuselage: ViewFuselage;
		card?: boolean;
		plan?: boolean;
		lasso?: boolean;
		on_place?: (point: Point) => void;
		routes?: readonly MapRoute[];
		pins?: readonly MapPin[];
	} = $props();
	onDestroy(mount_edge(ManagedRuntime.make(Layer.empty)));
	const ctx: UiContext = {
		ui: {
			get fuselage() {
				return fuselage;
			},
			kinds: {
				catalog: {
					places: {
						record_label: 'record.name',
						label: ['name'],
						fields: {
							name: { kind: 'text' },
							position: { kind: 'point' },
							stage: { kind: 'text' },
							crew: { kind: 'number' },
							note: { kind: 'text' }
						}
					}
				}
			}
		}
	};
	let overlays = $state<MapOverlay[]>([
		{ lat: 1, lng: 2, text: 'Initial destination', from: { lat: 0, lng: 0 } }
	]);
	let labels = $state<'hover' | 'always'>('hover');
	let interactive = $state(true);
	export function change_overlay(): void {
		const first = overlays[0];
		if (first === undefined || first.from === undefined)
			throw new Error('Missing fixture overlay.');
		first.lat = 3;
		first.lng = 4;
		first.text = 'Updated destination';
		first.from.lat = 5;
		first.from.lng = 6;
	}
	export function always_label(): void {
		labels = 'always';
	}
	export function disable_clicks(): void {
		interactive = false;
	}
</script>

{#if card}
	<Map
		{ctx}
		of="places"
		at="position"
		label="name"
		status="stage"
		fields={['crew']}
		description="note"
		badge="crew"
		list
		toolbar={false}
	/>
{:else}
	<Map
		{ctx}
		of="places"
		at="position"
		label="name"
		{overlays}
		{routes}
		{pins}
		{labels}
		{interactive}
		{plan}
		{lasso}
		{on_place}
		toolbar={false}
	/>
{/if}
