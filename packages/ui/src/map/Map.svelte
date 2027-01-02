<!--
@component
A model's records placed by a `point` field on our own vector basemap (MapLibre over keyless OpenFreeMap tiles, styled
from the design tokens and following the theme), with its toolbar.

Each record is a round mark with its initial; `badge` (or the label, with `labels="always"`) hangs a pill under it.
Marks that crowd one spot draw as one accent-ringed count that splits as the map zooms in (a click zooms to it).
Hovering or focusing a mark, or a row of the optional side `list`, selects it: a floating card shows its title,
`status`, `fields` as chips and `description` (or the `card` snippet); the selected row (or the `item` snippet) is
outlined in the accent. A click on a mark or a row opens the record (or calls `on_open`).
`overlays` add computed marks and straight connections. Plan route orders up to five stops and opens road directions
in Google Maps; it does not invent road paths or travel times. The map fills its parent, down to 18rem.
@example
```svelte
<Map {ctx} of="sites" at="location" label="name" status="state" fields={['crew', 'due']} badge="open_jobs" list />
```
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { Snippet } from 'svelte';
	import type {
		ModelKey,
		FieldOf,
		PolicyFieldOf,
		PolicyModelRowOf,
		PolicyOf,
		PolicyReadModelOf,
		PolicyRecordFieldOf,
		PolicyWhereOf,
		RecordFieldOf,
		RowOf,
		WhereOf
	} from '../model/types.js';
	import type { IdIn, Toolbar } from '../model/ViewToolbar.svelte';
	/** Extra marks drawn over the rows: a labelled point, and optionally a glowing route to it from `from`. */
	export type MapOverlay = {
		lat: number;
		lng: number;
		/** The mark's label. */
		text?: string;
		/** Draws a route from here to the mark. */
		from?: { lat: number; lng: number };
	};
	/** One multi-stop colored route polyline drawn over the map (e.g. a driver's planned or live route). */
	export type MapRoute = {
		readonly id: string;
		readonly label?: string;
		readonly points: readonly {
			readonly lat: number;
			readonly lng: number;
			readonly label?: string;
			readonly sequence?: number;
		}[];
		/** CSS color for the route stroke and stop badges. Defaults to `var(--brand)`. */
		readonly color?: string;
		/** Dashed stroke for un-dispatched planned routes. */
		readonly dashed?: boolean;
	};
	/** Extra clickable pin drawn over the map (e.g. an unrouted stop or open issue). */
	export type MapPin = {
		readonly id: string;
		readonly lat: number;
		readonly lng: number;
		readonly label?: string;
		/** The mark's character, in place of its label's initial; the label then shows on hover or focus. */
		readonly badge?: string;
		readonly color?: string;
		readonly on_click?: () => void;
	};
	/** Rows of `of` with a `point` field `at`, on our basemap; a click opens the record. */
	type MapProps<C = ModelKey, Ctx extends UiContext = UiContext> = {
		/** The page context (`ctx`), passed whole. */
		ctx: Ctx;
		/** The model whose records are placed, read in the viewer's query (`default` when held, else the first named query they hold): a mark holds only that query's fields. */
		of: PolicyReadModelOf<C, PolicyOf<Ctx>>;
		/** The `point` field that places each record; rows without one are left out. */
		at: PolicyFieldOf<C, PolicyOf<Ctx>>;
		/** The author's fixed scope; the viewer's filter is ANDed under it. */
		where?: WhereOf<C> & PolicyWhereOf<C, PolicyOf<Ctx>>;
		/** The field (or relation, by its target's label) that names each point; default the record label. */
		label?: PolicyRecordFieldOf<C, PolicyOf<Ctx>>;
		/** A field shown beside the title in the card and the list (a `state` shows as its badge). */
		status?: PolicyRecordFieldOf<C, PolicyOf<Ctx>>;
		/** A count or metric hung as a pill under each mark. */
		badge?: PolicyRecordFieldOf<C, PolicyOf<Ctx>>;
		/** Fields shown as small chips in the selected record's card. */
		fields?: readonly PolicyRecordFieldOf<C, PolicyOf<Ctx>>[];
		/** A short text shown in the card under the chips. */
		description?: PolicyRecordFieldOf<C, PolicyOf<Ctx>>;
		/** A list of the places beside the map, synced with its selection. */
		list?: boolean;
		/** The selected place's floating card body, in place of its title, status, chips and description. */
		card?: Snippet<[{ row: PolicyModelRowOf<C, PolicyOf<Ctx>> }]>;
		/** A side `list` row's content, in place of its mark, title, status and badge. */
		item?: Snippet<[{ row: PolicyModelRowOf<C, PolicyOf<Ctx>> }]>;
		/** Opening a place (one that stands for another record); default its own record. */
		on_open?: (id: string) => void;
		/** Pan, zoom, selection and click-to-open. Default true; false is a static picture. */
		interactive?: boolean;
		/** Show the built-in manual Google Maps route button. Default true. */
		plan?: boolean;
		/** Allow lasso multi-selection of markers. Default true. */
		lasso?: boolean;
		/** Allow dragging record pins to update their `at` point. Default true. */
		draggable?: boolean;
		/** Called with `{ lat, lng }` when the viewer clicks empty basemap canvas (e.g. placing a pin in edit mode). */
		on_place?: (point: Point) => void;
		/** The most rows read. Default 500. */
		limit?: number;
		/** `always`: without a `badge`, each row's label hangs as the pill under its mark. */
		labels?: 'hover' | 'always';
		/** Marks the page computes (a destination, the route to it); they also widen the view to fit. */
		overlays?: readonly MapOverlay[];
		/** Multi-stop colored route polylines drawn over the map; they also widen the view to fit. */
		routes?: readonly MapRoute[];
		/** Extra clickable pins drawn over the map (e.g. unrouted stops or issues); they also widen the view to fit. */
		pins?: readonly MapPin[];
		/** The chrome (`ViewToolbar`); search and filter narrow the places. */
		toolbar?: Toolbar<RowOf<C>>;
		/** The URL parameter prefix; defaults to `of`. */
		key?: string;
		/** The view's walkthrough landmark; its New button is `<landmark>:new` and its actions menu `<landmark>:actions`. */
		landmark?: string;
	};
</script>

<script lang="ts" generics="C extends ModelKey, Ctx extends UiContext = UiContext">
	import { Effect } from 'effect';
	import { SvelteSet } from 'svelte/reactivity';
	import {
		bind_drag,
		create_dismiss,
		create_lasso,
		Debounced,
		register_shortcut_scope,
		watch
	} from '../behaviors/index.js';
	import { onDestroy } from 'svelte';
	import type { Map as MapLibre } from 'maplibre-gl';
	import { actOutcome, notify } from '../actions/outcome.js';
	import { frozen } from '../approval/row.js';
	import { attach, fork } from '../effect/index.js';
	import type { ActionGrant } from '../kinds/context.js';
	import { format_value as show, isPoint, type Point } from '../kinds/kind.js';
	import { recordText } from '../kinds/record-text.js';
	import { basemap } from './basemap.js';
	import { matchesLock } from '../record/lock.js';
	import { open_record } from '../record/navigation.js';
	import { fuselage_of } from '../client/context.js';
	import { and } from '../filter/scope.js';
	import { label as labelOf, msg } from '../text/messages.js';
	import { listRequest, refOf, unref } from '../relations/select.js';
	import { page_of, request_json } from '../read/request.js';
	import ReadGate from '../read/ReadGate.svelte';
	import { mapped, queryState } from '../read/state.js';
	import { viewState } from '../filter/view-state.svelte.js';
	import BulkActions from '../model/BulkActions.svelte';
	import ViewToolbar from '../model/ViewToolbar.svelte';
	import SelectionBar from '../table/SelectionBar.svelte';
	import Value from '../cell/Value.svelte';
	import { Button } from '../primitives/button/index.js';
	import Combobox from '../primitives/combobox/combobox.svelte';
	import { coarsePointer, initials, noHover, ui_text } from '../primitives/utils.js';
	import { toast } from '../toast/toast.svelte.js';
	import Icon from '../primitives/icon/iconify.svelte';
	import { directions_url, MAX_ROUTE_STOPS } from './directions.js';
	import Split from '../layout/split.svelte';
	import type { Row, Values } from '../model/types.js';

	let {
		ctx,
		of,
		at,
		where,
		label,
		status,
		badge,
		fields = [],
		description,
		list = false,
		card: cardBody,
		item,
		on_open,
		interactive = true,
		plan = true,
		lasso: allowLasso = true,
		draggable: allowDrag = true,
		on_place,
		limit = 500,
		toolbar = {},
		key,
		landmark,
		labels = 'hover',
		overlays = [],
		routes = [],
		pins = []
	}: MapProps<C, Ctx> = $props();
	const fuselage = $derived(fuselage_of(ctx));
	const touchSurface = $derived(coarsePointer.current || noHover.current);
	const host = $derived(ctx.ui.kinds);
	const catalog = $derived(host.catalog ?? {});
	const view = viewState(() => ctx, {
		key: () => key ?? of,
		model: () => of,
		catalog: () => catalog,
		initial_filter: () => undefined
	});
	let q = $state('');
	const debouncedSearch = new Debounced(() => q, 300);
	onDestroy(debouncedSearch.cancel);
	const search = $derived(debouncedSearch.current.trim());
	const shown = $derived(
		[...new Set([label, status, badge, description, ...fields])].filter((f) => f !== undefined)
	);
	const page = $derived(
		queryState(
			mapped(
				fuselage.model_query(
					of,
					request_json(
						listRequest(
							host.catalog,
							of,
							{
								where: and(where, view.where, { [at]: { is_null: false } }),
								search: search || undefined,
								limit
							},
							shown
						)
					),
					'list'
				),
				(answer) => page_of(answer, of)
			)
		)
	);
	type SelectedId = RowOf<C>['id'] & IdIn<RowOf<C>>;
	const recordId = (id: RowOf<C>['id']): id is SelectedId =>
		typeof id === 'string' && id.trim() !== '';
	type Place = {
		id: SelectedId;
		lat: number;
		lng: number;
		text: string;
		row: Values;
		source: RowOf<C>;
	};
	const points: Place[] = $derived(
		page.kind === 'ready'
			? page.value.rows.flatMap((source) => {
					if (!recordId(source.id)) return [];
					const row = unref(host.catalog, of, shown, [source])[0] ?? source;
					const p = row[at];
					const text = label ? (refOf(row, label)?.text ?? show(row[label] ?? null)) : '';
					return isPoint(p)
						? [
								{
									id: source.id,
									lat: p.lat,
									lng: p.lng,
									row,
									source,
									text: text || recordText(catalog[of], row)
								}
							]
						: [];
				})
			: []
	);
	const open = (id: string) => {
		if (planning) addStop(id);
		else if (on_open) on_open(id);
		else open_record(of, id);
	};
	const initial = (text: string) => initials(text, 1) || '•';

	type MapState =
		| { readonly kind: 'loading' }
		| { readonly kind: 'ready'; readonly map: MapLibre; readonly tiles_failed: boolean }
		| { readonly kind: 'failed'; readonly cause: unknown };
	const t = ui_text();
	let mapState = $state.raw<MapState>({ kind: 'loading' });
	const map = $derived(mapState.kind === 'ready' ? mapState.map : undefined);
	const ready = $derived(mapState.kind === 'ready');
	const failed = $derived(
		mapState.kind === 'failed' || (mapState.kind === 'ready' && mapState.tiles_failed)
	);
	/** Bumped on every camera move: what reads it re-projects. */
	let frame = $state(0);
	/** The whole zoom the clusters are cut at: they change only when it does. */
	let zoom = $state(0);
	let selected = $state<string | null>(null);
	let planning = $state(false);
	let lassoMode = $state(false);
	let shiftDown = $state(false);
	const picked = new SvelteSet<SelectedId>();
	let lassoPreview = $state<ReadonlySet<string>>(new Set());
	let lassoAdditive = false;
	const lassoActive = $derived(interactive && allowLasso && (lassoMode || shiftDown));
	const placeActive = $derived(interactive && on_place !== undefined && !lassoActive && !planning);
	watch(
		() => [plan, allowLasso] as const,
		([canPlan, canLasso]) => {
			if (!canPlan && planning) planning = false;
			if (!canLasso && lassoMode) lassoMode = false;
		}
	);
	let overlayEl = $state<HTMLElement | null>(null);
	let draggingPin = $state<{
		readonly id: string;
		readonly lat: number;
		readonly lng: number;
		readonly origLat: number;
		readonly origLng: number;
	} | null>(null);
	let suppressPinClick = false;

	const exposure = $derived(catalog[of]);
	const updateGrant = $derived<ActionGrant>(
		exposure?.grants?.update ?? (exposure?.update !== undefined ? 'allow' : 'unsupported')
	);
	const canUpdatePoint = $derived(
		interactive &&
			allowDrag &&
			(updateGrant === 'allow' || updateGrant === 'conditional') &&
			(exposure?.update === undefined || exposure.update.columns.includes(at)) &&
			exposure?.readonly_fields?.[at] === undefined
	);
	function isPinDraggable(place: Place): boolean {
		if (!canUpdatePoint || lassoActive || planning) return false;
		const locks = exposure?.locks;
		if (locks !== undefined) {
			for (const lock of locks) {
				if (matchesLock(place.source, lock.where) && !(lock.except?.includes(at) ?? false)) {
					return false;
				}
			}
		}
		return !frozen(place.source);
	}

	const lasso = create_lasso({
		on_change: (keys) => {
			lassoPreview = new Set(keys);
		},
		on_commit: (keys) => {
			lassoPreview = new Set();
			if (!lassoAdditive) picked.clear();
			const byId = new Map<string, SelectedId>(points.map((p) => [p.id, p.id]));
			for (const id of keys) {
				const matched = byId.get(id);
				if (matched !== undefined) picked.add(matched);
			}
		}
	});

	watch(
		() => [map, lassoActive, draggingPin !== null, interactive] as const,
		([m, isLasso, isDragging, isInteractive]) => {
			if (m === undefined || !isInteractive) return;
			const dragPan: { disable?: () => void; enable?: () => void } | undefined = m.dragPan;
			if (dragPan === undefined) return;
			if (isLasso || isDragging) dragPan.disable?.();
			else dragPan.enable?.();
		}
	);

	function revertPinMove(id: string, revision: number | undefined, prevPoint: Point) {
		fork(
			actOutcome(
				fuselage.act({
					[`${of}.update`]: [
						{
							target: { id, ...(revision === undefined ? {} : { revision }) },
							set: { [at]: prevPoint }
						}
					]
				})
			).pipe(
				Effect.tap((outcome) =>
					Effect.sync(() => {
						if (outcome.kind === 'committed') toast.success(msg(fuselage, 'map.revertedPin'));
						else notify(fuselage, outcome);
					})
				)
			),
			(err) => toast.error(fuselage.t(err.message))
		);
	}
	function commitPinMove(source: Row, nextPoint: Point, prevPoint: Point) {
		const rev = source['revision'];
		const target = { id: source.id, ...(typeof rev === 'number' ? { revision: rev } : {}) };
		fork(
			actOutcome(
				fuselage.act({
					[`${of}.update`]: [{ target, set: { [at]: nextPoint } }]
				})
			).pipe(
				Effect.tap((outcome) =>
					Effect.sync(() => {
						if (outcome.kind === 'committed') {
							const nextRev =
								outcome.records.find((r) => r.id === source.id)?.revision ??
								(typeof rev === 'number' ? rev + 1 : undefined);
							toast.success(msg(fuselage, 'map.updatedPin'), {
								duration: 5000,
								action: {
									label: t('undo'),
									on_click: () => revertPinMove(source.id, nextRev, prevPoint)
								}
							});
						} else {
							notify(fuselage, outcome);
						}
					})
				)
			),
			(err) => toast.error(fuselage.t(err.message))
		);
	}
	function pinDrag(place: Place) {
		return bind_drag({
			threshold: 5,
			stop_propagation: true,
			capture: false,
			disabled: () => !isPinDraggable(place),
			on_start: () => {
				selected = null;
				draggingPin = {
					id: place.id,
					lat: place.lat,
					lng: place.lng,
					origLat: place.lat,
					origLng: place.lng
				};
				return true;
			},
			on_move: (sample) => {
				if (
					map === undefined ||
					overlayEl === null ||
					draggingPin === null ||
					draggingPin.id !== place.id ||
					typeof map.unproject !== 'function'
				)
					return;
				const r = overlayEl.getBoundingClientRect();
				const next = map.unproject([sample.x - r.left, sample.y - r.top]);
				draggingPin = { ...draggingPin, lat: next.lat, lng: next.lng };
			},
			on_end: (_event, canceled) => {
				const finalDrag = draggingPin;
				draggingPin = null;
				suppressPinClick = true;
				queueMicrotask(() => {
					suppressPinClick = false;
				});
				if (canceled || finalDrag === null) return;
				if (finalDrag.lat === finalDrag.origLat && finalDrag.lng === finalDrag.origLng) return;
				commitPinMove(
					place.source,
					{ lat: finalDrag.lat, lng: finalDrag.lng },
					{ lat: finalDrag.origLat, lng: finalDrag.origLng }
				);
			}
		});
	}

	register_shortcut_scope(
		'map',
		() => msg(fuselage, 'map.shortcuts'),
		() => [
			...(interactive ? [{ keys: 'shift+drag', label: msg(fuselage, 'map.keyLasso') }] : []),
			...(picked.size > 0 || selected !== null || lassoMode
				? [{ keys: 'Escape', label: msg(fuselage, 'table.clearSelection') }]
				: [])
		]
	);

	let stopIds = $state<string[]>([]);
	const stops = $derived(stopIds.flatMap((id) => points.find((p) => p.id === id) ?? []));
	const directions = $derived(directions_url(stops));
	const stopOptions = $derived(
		points.filter((p) => !stopIds.includes(p.id)).map((p) => ({ value: p.id, label: p.text }))
	);
	function addStop(id: string) {
		if (stops.length < MAX_ROUTE_STOPS && !stopIds.includes(id)) stopIds = [...stopIds, id];
	}
	function moveStop(index: number, delta: number) {
		const to = index + delta;
		if (to < 0 || to >= stopIds.length) return;
		const next = [...stopIds];
		const current = next[index];
		const target = next[to];
		if (current === undefined || target === undefined) return;
		[next[index], next[to]] = [target, current];
		stopIds = next;
	}
	watch(
		() => page,
		() => {
			if (page.kind === 'ready') {
				const valid = new Set<string>(points.map((p) => p.id));
				stopIds = stopIds.filter((id) => valid.has(id));
				for (const id of [...picked]) {
					if (!valid.has(id)) picked.delete(id);
				}
			}
		}
	);
	const card = $derived(selected === null ? undefined : points.find((p) => p.id === selected));
	let rows: HTMLElement | undefined = $state();
	const selectionDismiss = create_dismiss({
		open: () => selected !== null || picked.size > 0 || lassoMode,
		escape: true,
		outside: false,
		on_dismiss: () => {
			selected = null;
			picked.clear();
			lassoMode = false;
		}
	});

	/** A point on screen, from the world copy nearest the view's centre. */
	function xy(lat: number, lng: number): { x: number; y: number } {
		void frame;
		if (map === undefined) return { x: 0, y: 0 };
		const centre = map.getCenter().lng;
		return map.project([lng + 360 * Math.round((centre - lng) / 360), lat]);
	}
	/** Clusters: points in one 48px cell of the world at this whole zoom draw as one; from street level none. */
	type PlaceGroup =
		| { readonly kind: 'single'; readonly place: Place }
		| { readonly kind: 'cluster'; readonly places: readonly Place[] };
	const CELL = 48;
	const groups = $derived.by((): readonly PlaceGroup[] => {
		if (zoom >= 16) return points.map((place): PlaceGroup => ({ kind: 'single', place }));
		const scale = (512 * 2 ** zoom) / CELL;
		const cells = new Map<string, Place[]>();
		for (const p of points) {
			const s = Math.sin((p.lat * Math.PI) / 180);
			const key = `${Math.floor(((p.lng + 180) / 360) * scale)}:${Math.floor((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale)}`;
			const cell = cells.get(key);
			if (cell === undefined) cells.set(key, [p]);
			else cell.push(p);
		}
		return [...cells.values()].flatMap((places): PlaceGroup[] => {
			if (places.length > 1) return [{ kind: 'cluster', places }];
			const only = places[0];
			return only === undefined ? [] : [{ kind: 'single', place: only }];
		});
	});
	const centre = (group: readonly Place[]) => ({
		lat: group.reduce((s, p) => s + p.lat, 0) / group.length,
		lng: group.reduce((s, p) => s + p.lng, 0) / group.length
	});
	const bounds = (
		all: readonly { lat: number; lng: number }[]
	): [[number, number], [number, number]] => [
		[Math.min(...all.map((p) => p.lng)), Math.min(...all.map((p) => p.lat))],
		[Math.max(...all.map((p) => p.lng)), Math.max(...all.map((p) => p.lat))]
	];

	function fit() {
		const all = [...points, ...overlays, ...pins, ...routes.flatMap((r) => r.points)];
		// unanimated: an animation still running when the view unmounts writes to a removed map
		if (map !== undefined && all.length > 0)
			map.fitBounds(bounds(all), { maxZoom: 15, padding: 48, animate: false });
	}
	watch(
		() =>
			[...points, ...overlays, ...pins, ...routes.flatMap((r) => r.points)]
				.map((p) => [p.lat, p.lng])
				.join(),
		() => fit()
	);
	/** Selects a place; from the map its row scrolls into view, from the list the map pans to it when it is out of view. */
	function select(id: string, from: 'map' | 'list') {
		selected = id;
		if (from === 'map')
			rows
				?.querySelector(`[data-map-row=${JSON.stringify(id)}]`)
				?.scrollIntoView?.({ block: 'nearest' });
		const p = points.find((p) => p.id === id);
		if (
			from === 'list' &&
			map !== undefined &&
			p !== undefined &&
			!map.getBounds().contains([p.lng, p.lat])
		)
			map.easeTo({ center: [p.lng, p.lat] });
	}
	function clearSelection(id: string) {
		if (selected === id) selected = null;
	}
	const mount = attach((node: HTMLElement) =>
		Effect.gen(function* () {
			const { map: own } = yield* basemap(node, { interactive });
			let loaded = false;
			own.once('load', () => {
				loaded = true;
			});
			own.on('error', () => {
				if (!loaded && mapState.kind === 'ready' && mapState.map === own) {
					mapState = { ...mapState, tiles_failed: true };
				}
			});
			own.on('move', () => frame++);
			own.on('zoom', () => {
				const z = Math.floor(own.getZoom());
				if (z !== zoom) zoom = z;
			});
			own.on('click', (e) => {
				selected = null;
				if (placeActive && on_place !== undefined && e?.lngLat != null) {
					const wrapped = e.lngLat.wrap();
					on_place({
						lat: Number(wrapped.lat.toFixed(6)),
						lng: Number(wrapped.lng.toFixed(6))
					});
				}
			});
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					mapState = { kind: 'ready', map: own, tiles_failed: false };
					zoom = Math.floor(own.getZoom());
					fit();
				}),
				() =>
					Effect.sync(() => {
						if (mapState.kind === 'ready' && mapState.map === own) {
							mapState = { kind: 'loading' };
						}
					})
			);
			yield* Effect.never;
		}).pipe(
			Effect.tapCause(Effect.logWarning),
			Effect.catch((cause) =>
				Effect.sync(() => {
					mapState = { kind: 'failed', cause };
				})
			)
		)
	);
</script>

<svelte:window
	onkeydown={(e) => {
		if (e.key === 'Shift') shiftDown = true;
	}}
	onkeyup={(e) => {
		if (e.key === 'Shift') shiftDown = false;
	}}
	onblur={() => {
		shiftDown = false;
	}}
/>

<section
	class="@container flex h-full min-h-[min(18rem,100%)] min-w-0 flex-1 flex-col gap-2"
	{@attach ctx.ui.landmarks?.anchor(landmark)}
>
	<ViewToolbar
		{ctx}
		{landmark}
		config={toolbar}
		model={of}
		{view}
		{catalog}
		author={where}
		bind:q
		searchable={(catalog[of]?.search?.length ?? 0) > 0}
	/>
	{#snippet value(row: Values, f: string)}
		<Value
			{ctx}
			value={row[f]}
			kind={catalog[of]?.fields[f]}
			{row}
			ref={refOf(row, f)}
			name={f}
			dense
			link={false}
		/>
	{/snippet}
	{#snippet pill(p: Place)}
		{#if badge !== undefined && p.row[badge] !== null && p.row[badge] !== undefined}
			<span class="map-pill">{@render value(p.row, badge)}</span>
		{:else if badge === undefined && labels === 'always' && p.text}
			<span class="map-pill">{p.text}</span>
		{/if}
	{/snippet}
	{#snippet canvas()}
		<div
			class="relative isolate z-0 h-full min-h-72 w-full flex-1 overflow-clip rounded-lg border bg-background"
		>
			<div class={['size-full', placeActive && 'cursor-crosshair']} {@attach mount}></div>
			{#if interactive}
				<div
					class="absolute top-3 left-3 z-20 flex max-w-[calc(100%-5rem)] flex-col items-start gap-2"
				>
					<div class="flex flex-wrap gap-1">
						{#if plan}
							<Button
								variant="outline"
								size="default"
								onclick={() => {
									planning = !planning;
									if (planning) lassoMode = false;
								}}
								aria-pressed={planning}
								data-map-plan-toggle
							>
								<Icon icon="lucide:route" class="size-4" />{msg(fuselage, 'map.plan')}
							</Button>
						{/if}
						{#if allowLasso}
							<Button
								variant="outline"
								size="default"
								onclick={() => {
									lassoMode = !lassoMode;
									if (lassoMode) planning = false;
								}}
								aria-pressed={lassoMode}
								data-map-lasso-toggle
							>
								<Icon icon="lucide:box-select" class="size-4" />{msg(fuselage, 'map.select')}
							</Button>
						{/if}
						<Button
							variant="outline"
							size="icon"
							hint={msg(fuselage, 'map.fit')}
							aria-label={msg(fuselage, 'map.fit')}
							onclick={fit}><Icon icon="lucide:scan" class="size-4" /></Button
						>
					</div>
					{#if planning}
						<section
							class="w-72 max-w-full rounded-lg border bg-popover p-3 text-popover-foreground shadow-deep"
							aria-label={msg(fuselage, 'map.plan')}
							data-map-plan
						>
							<p class="mb-3 text-xs leading-relaxed text-muted-foreground">
								{msg(fuselage, 'map.planHelp', { n: MAX_ROUTE_STOPS })}
							</p>
							<ol class="mb-3 flex max-h-48 flex-col gap-1 overflow-y-auto">
								{#each stops as stop, i (stop.id)}
									<li class="flex min-w-0 items-center gap-2 text-xs" data-map-stop={stop.id}>
										<span class="w-4 shrink-0 text-brand tabular-nums">{i + 1}</span><span
											class="min-w-0 flex-1 truncate">{stop.text}</span
										>
										<Button
											variant="ghost"
											size="icon"
											disabled={i === 0}
											aria-label={msg(fuselage, 'map.moveUp', { name: stop.text })}
											onclick={() => moveStop(i, -1)}
											><Icon icon="lucide:arrow-up" class="size-3.5" /></Button
										>
										<Button
											variant="ghost"
											size="icon"
											disabled={i === stops.length - 1}
											aria-label={msg(fuselage, 'map.moveDown', { name: stop.text })}
											onclick={() => moveStop(i, 1)}
											><Icon icon="lucide:arrow-down" class="size-3.5" /></Button
										>
										<Button
											variant="ghost"
											size="icon"
											aria-label={msg(fuselage, 'map.removeStop', { name: stop.text })}
											onclick={() => (stopIds = stopIds.filter((id) => id !== stop.id))}
											><Icon icon="lucide:x" class="size-3.5" /></Button
										>
									</li>
								{/each}
							</ol>
							<Combobox
								value={null}
								options={stopOptions}
								placeholder={msg(fuselage, 'map.addStop')}
								aria-label={msg(fuselage, 'map.addStop')}
								disabled={stops.length >= MAX_ROUTE_STOPS}
								on_change={(id) => {
									if (id !== null) addStop(id);
								}}
							/>
							<div class="mt-3 flex flex-wrap items-center gap-2">
								{#if directions}<Button
										variant="default"
										size="default"
										href={directions}
										target="_blank"
										rel="noopener noreferrer"
										data-map-directions
										>{msg(fuselage, 'map.directions')}<Icon
											icon="lucide:arrow-up-right"
											class="size-3.5"
										/></Button
									>{/if}
								{#if stops.length > 0}<Button
										variant="ghost"
										size="default"
										onclick={() => (stopIds = [])}>{msg(fuselage, 'map.clear')}</Button
									>{/if}
							</div>
						</section>
					{/if}
				</div>
			{/if}
			<!-- Lasso surface sits between the basemap and interactive markers when active. -->
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div
				{@attach lasso.surface}
				onpointerdown={(e) => {
					lassoAdditive = e.shiftKey;
				}}
				class={[
					'absolute inset-0',
					lassoActive
						? 'pointer-events-auto z-[5] cursor-crosshair touch-none'
						: 'pointer-events-none'
				]}
				data-map-lasso-surface
			></div>
			<!-- Marks take the pointer; hover previews leave the pin clickable. -->
			<div
				bind:this={overlayEl}
				{@attach selectionDismiss.surface}
				class="pointer-events-none absolute inset-0 z-10 overflow-hidden"
				data-map-overlay
			>
				{#if ready}
					<svg class="absolute inset-0 size-full" aria-hidden="true">
						{#each overlays as o, i (i)}
							{#if o.from}
								{@const a = xy(o.from.lat, o.from.lng)}
								{@const b = xy(o.lat, o.lng)}
								<line class="map-route-glow" x1={a.x} y1={a.y} x2={b.x} y2={b.y} data-map-route />
								<line class="map-route" x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
							{/if}
						{/each}
						{#each routes as r (r.id)}
							{#if r.points.length >= 2}
								{@const pts = r.points
									.map((pt) => {
										const p = xy(pt.lat, pt.lng);
										return `${p.x},${p.y}`;
									})
									.join(' ')}
								{@const stroke = r.color ?? 'var(--brand)'}
								<polyline
									class="map-route-glow"
									points={pts}
									fill="none"
									style:stroke
									data-map-polyline={r.id}
								/>
								<polyline
									class="map-route"
									points={pts}
									fill="none"
									style:stroke
									stroke-dasharray={r.dashed ? '6 4' : undefined}
								/>
							{/if}
						{/each}
					</svg>
					{#each routes as r (r.id)}
						{@const stroke = r.color ?? 'var(--brand)'}
						{#each r.points as pt, idx (`${r.id}-${idx}`)}
							{#if pt.sequence !== undefined}
								{@const pos = xy(pt.lat, pt.lng)}
								<span
									class="map-at"
									style:left="{pos.x}px"
									style:top="{pos.y}px"
									data-map-route-stop="{r.id}:{pt.sequence}"
								>
									<span class="map-route-seq" style:background={stroke}>{pt.sequence}</span>
									{#if pt.label}<span class="map-pill">{pt.label}</span>{/if}
								</span>
							{/if}
						{/each}
					{/each}
					{#each pins as pin (pin.id)}
						{@const pos = xy(pin.lat, pin.lng)}
						{@const pinColor = pin.color ?? 'var(--brand)'}
						{#if pin.on_click !== undefined}
							<button
								type="button"
								disabled={!interactive}
								class="map-at map-pin"
								style:left="{pos.x}px"
								style:top="{pos.y}px"
								data-map-pin={pin.id}
								aria-label={pin.label ?? pin.badge ?? pin.id}
								onclick={(e) => {
									e.stopPropagation();
									pin.on_click?.();
								}}
							>
								<span class="map-pin-dot" style:border-color={pinColor} style:color={pinColor}
									>{pin.badge ?? initial(pin.label ?? '')}</span
								>
								{#if pin.label}<span class="map-pill" class:map-pill-quiet={pin.badge !== undefined}
										>{pin.label}</span
									>{/if}
							</button>
						{:else}
							<span
								class="map-at map-pin"
								style:left="{pos.x}px"
								style:top="{pos.y}px"
								data-map-pin={pin.id}
							>
								<span class="map-pin-dot" style:border-color={pinColor} style:color={pinColor}
									>{pin.badge ?? initial(pin.label ?? '')}</span
								>
								{#if pin.label}<span class="map-pill" class:map-pill-quiet={pin.badge !== undefined}
										>{pin.label}</span
									>{/if}
							</span>
						{/if}
					{/each}
					{#each overlays as o, i (i)}
						{@const at = xy(o.lat, o.lng)}
						<span class="map-at" style:left="{at.x}px" style:top="{at.y}px" data-map-mark>
							<span class="map-ring"></span>
							{#if o.text}<span class="map-pill">{o.text}</span>{/if}
						</span>
					{/each}
					{#each groups as group (group.kind === 'single' ? group.place.id : group.places
								.map((p) => p.id)
								.join())}
						{#if group.kind === 'cluster'}
							{@const c = centre(group.places)}
							{@const at = xy(c.lat, c.lng)}
							<button
								type="button"
								disabled={!interactive}
								class="map-at map-cluster"
								style:left="{at.x}px"
								style:top="{at.y}px"
								data-map-cluster={group.places.length}
								aria-label={group.places.map((p) => p.text).join(', ')}
								onclick={() =>
									map?.fitBounds(bounds(group.places), { padding: 64, maxZoom: 17, duration: 300 })}
							>
								{group.places.length}
							</button>
						{:else}
							{@const p = group.place}
							{@const isDragging = draggingPin?.id === p.id}
							{@const displayLat = isDragging && draggingPin !== null ? draggingPin.lat : p.lat}
							{@const displayLng = isDragging && draggingPin !== null ? draggingPin.lng : p.lng}
							{@const pos = xy(displayLat, displayLng)}
							{@const isPicked = picked.has(p.id) || lassoPreview.has(p.id)}
							{@const draggable = isPinDraggable(p)}
							<button
								type="button"
								disabled={!interactive}
								class="map-at map-point"
								style:left="{pos.x}px"
								style:top="{pos.y}px"
								data-map-point={p.id}
								data-selected={selected === p.id || undefined}
								data-picked={isPicked || undefined}
								data-dragging={isDragging || undefined}
								data-draggable={draggable || undefined}
								aria-label={p.text}
								{@attach lasso.item(p.id)}
								{@attach pinDrag(p)}
								onpointerenter={() => {
									if (!touchSurface && draggingPin === null && !lasso.active) select(p.id, 'map');
								}}
								onpointerleave={() => {
									if (!touchSurface) clearSelection(p.id);
								}}
								onfocus={() => select(p.id, 'map')}
								onblur={() => {
									if (!touchSurface) clearSelection(p.id);
								}}
								onclick={(e) => {
									if (suppressPinClick) return;
									if (e.shiftKey || e.metaKey || e.ctrlKey || lassoMode) {
										if (picked.has(p.id)) picked.delete(p.id);
										else picked.add(p.id);
										return;
									}
									if (touchSurface && selected !== p.id) {
										select(p.id, 'map');
										return;
									}
									clearSelection(p.id);
									open(p.id);
								}}
							>
								<span class="map-mark"
									>{planning && stopIds.includes(p.id)
										? stopIds.indexOf(p.id) + 1
										: initial(p.text)}</span
								>
								{@render pill(p)}
							</button>
						{/if}
					{/each}
					{#if lasso.rect !== null}
						<div
							data-map-lasso
							class="border-brand bg-brand/15 pointer-events-none absolute z-30 rounded-sm border-2 border-dashed"
							style:left="{lasso.rect.x}px"
							style:top="{lasso.rect.y}px"
							style:width="{lasso.rect.width}px"
							style:height="{lasso.rect.height}px"
						></div>
					{/if}
					{#if interactive && !planning && draggingPin === null && !lasso.active && card !== undefined}
						{@const at = xy(card.lat, card.lng)}
						{@const placeBelow = at.y < 140}
						<div
							class={[
								'bg-popover text-popover-foreground absolute flex w-[min(16rem,calc(100%-1rem))] flex-col gap-2 rounded-lg border p-3 shadow-deep',
								touchSurface ? 'pointer-events-auto z-20' : 'pointer-events-none'
							]}
							class:map-card-below={placeBelow}
							class:map-card-above={!placeBelow}
							style:left="clamp(min(8.5rem, 50%), {at.x}px, max(50%, calc(100% - 8.5rem)))"
							style:top="{at.y}px"
							data-map-card={card.id}
						>
							{#if cardBody}{@render cardBody({ row: card.source })}{:else}
								<div class="flex min-w-0 items-center gap-2">
									<span class="map-mark shrink-0">{initial(card.text)}</span>
									<span class="min-w-0 flex-1 truncate font-medium" data-map-title>{card.text}</span
									>
									{#if status !== undefined}{@render value(card.row, status)}{/if}
								</div>
								{#if fields.length > 0}
									<div class="flex flex-wrap gap-1">
										{#each fields as f (f)}
											<span
												class="rounded-badge inline-flex border items-center gap-1 px-1.5 py-0.5 text-xs"
												data-map-chip={f}
												><span class="text-muted-foreground">{labelOf(fuselage, of, f)}</span
												>{@render value(card.row, f)}</span
											>
										{/each}
									</div>
								{/if}
								{#if description !== undefined && card.row[description]}
									<p class="text-muted-foreground line-clamp-2 text-xs">
										{@render value(card.row, description)}
									</p>
								{/if}
							{/if}
							{#if touchSurface}
								<div class="flex justify-end border-t pt-2">
									<Button
										type="button"
										variant="default"
										class="h-8 px-3 text-xs"
										data-map-card-open={card.id}
										onclick={(e) => {
											e.stopPropagation();
											const targetId = card.id;
											clearSelection(targetId);
											open(targetId);
										}}
									>
										{t('open')}
									</Button>
								</div>
							{/if}
						</div>
					{/if}
				{/if}
			</div>
			{#if interactive && picked.size > 0}
				<div
					class="bg-popover/95 text-popover-foreground border-border absolute bottom-3 left-1/2 z-20 flex w-[min(38rem,calc(100%-1.5rem))] -translate-x-1/2 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs shadow-deep backdrop-blur-sm"
					data-map-selection-dock
				>
					<SelectionBar
						{ctx}
						count={picked.size}
						all={points.length > 0 && picked.size >= points.length}
						range={`${points.length}`}
						ask={{ model: of, ids: [...picked] }}
						on_page={(selectAll) => {
							if (selectAll) {
								for (const p of points) picked.add(p.id);
							} else {
								picked.clear();
							}
						}}
						on_matching={() => {
							for (const p of points) picked.add(p.id);
						}}
						on_clear={() => picked.clear()}
					>
						{#snippet actions()}
							<BulkActions
								{ctx}
								model={of}
								{catalog}
								config={toolbar}
								selected={[...picked]}
								waiting={points.filter((p) => picked.has(p.id) && frozen(p.source)).length}
								on_settled={() => picked.clear()}
							/>
						{/snippet}
					</SelectionBar>
				</div>
			{/if}
		</div>
	{/snippet}
	<ReadGate {ctx} state={page} what={labelOf(fuselage, of)}>
		{#snippet children(result)}
			<div class="flex min-h-0 flex-1 flex-col gap-1" data-view="map">
				{#if list}
					<Split ratio="wide" gap="sm" size="fill">
						{#snippet start()}{@render canvas()}{/snippet}
						{#snippet end()}
							<ul
								class="flex h-full min-h-0 flex-col gap-1 overflow-y-auto"
								bind:this={rows}
								data-map-list
							>
								{#each points as p (p.id)}
									<li>
										<button
											type="button"
											class="hover:bg-accent flex w-full min-w-0 items-center gap-2 rounded-md border border-transparent p-2 text-left text-sm data-[selected]:border-brand data-[selected]:ring-1 data-[selected]:ring-brand"
											data-map-row={p.id}
											data-selected={selected === p.id || undefined}
											onpointerenter={() => select(p.id, 'list')}
											onpointerleave={() => clearSelection(p.id)}
											onfocus={() => select(p.id, 'list')}
											onblur={() => clearSelection(p.id)}
											onclick={() => {
												clearSelection(p.id);
												open(p.id);
											}}
										>
											{#if item}{@render item({ row: p.source })}{:else}
												<span class="map-mark shrink-0">{initial(p.text)}</span>
												<span class="min-w-0 flex-1 truncate">{p.text}</span>
												{#if status !== undefined}{@render value(p.row, status)}{/if}
												{#if badge !== undefined && p.row[badge] !== null && p.row[badge] !== undefined}
													<span class="map-pill">{@render value(p.row, badge)}</span>
												{/if}
											{/if}
										</button>
									</li>
								{/each}
							</ul>
						{/snippet}
					</Split>
				{:else}
					{@render canvas()}
				{/if}
				{#if mapState.kind === 'failed'}<p
						role="alert"
						class="text-destructive text-xs"
						data-map-error="init"
					>
						{t('mapUnavailable')}
					</p>{:else if mapState.kind === 'ready' && mapState.tiles_failed}<p
						class="text-muted-foreground text-xs"
						data-map-error="tiles"
					>
						{msg(fuselage, 'map.tiles')}
					</p>{/if}
				{#if points.length === 0 && pins.length === 0 && routes.length === 0 && overlays.length === 0}<p
						class="text-muted-foreground text-sm"
						data-read="empty"
					>
						{msg(fuselage, 'map.empty')}
					</p>{/if}
				{#if failed && !list}<ul class="text-sm">
						{#each points as p (p.id)}<li>{p.text || p.id}: {p.lat}, {p.lng}</li>{/each}
					</ul>{/if}
				{#if result.next !== null}<p class="text-muted-foreground text-xs">
						{msg(fuselage, 'map.limit', { n: limit })}
					</p>{/if}
			</div>
		{/snippet}
	</ReadGate>
</section>

<style>
	/* Everything over the canvas sits at its point; the centre of a mark is the point. */
	.map-at {
		position: absolute;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.25rem;
		width: max-content;
		transform: translate(-50%, -0.875rem);
		pointer-events: auto;
		font: inherit;
	}
	span.map-at,
	.map-at:disabled {
		pointer-events: none;
	}
	/* A record: its initial on the accent tint, ringed in the accent. */
	.map-mark {
		display: grid;
		place-items: center;
		width: 1.75rem;
		height: 1.75rem;
		border-radius: 9999px;
		background: var(--brand-muted);
		color: var(--brand-text);
		border: 2px solid var(--brand);
		box-shadow: 0 0 0 3px color-mix(in oklab, var(--brand) 18%, transparent);
		font-size: 11px;
		font-weight: 590;
		transition: transform var(--motion-fast) var(--ease-out);
	}
	.map-point:focus-visible .map-mark,
	.map-point[data-selected] .map-mark,
	.map-point[data-picked] .map-mark {
		transform: scale(1.12);
		background: var(--brand);
		color: var(--brand-foreground);
		box-shadow:
			0 0 0 5px color-mix(in oklab, var(--brand) 28%, transparent),
			var(--shadow-deep);
	}
	@media (hover: hover) and (pointer: fine) {
		.map-point:hover .map-mark {
			transform: scale(1.12);
			background: var(--brand);
			color: var(--brand-foreground);
			box-shadow:
				0 0 0 5px color-mix(in oklab, var(--brand) 28%, transparent),
				var(--shadow-deep);
		}
	}
	.map-point[data-draggable] {
		cursor: grab;
	}
	.map-point[data-dragging] {
		cursor: grabbing;
		z-index: 25;
	}
	.map-point:focus-visible {
		outline: none;
	}
	/* A count or label under a mark. */
	@media (hover: hover) and (pointer: fine) {
		.map-pin:not(:hover):not(:focus-visible) .map-pill-quiet {
			display: none;
		}
	}
	.map-pill {
		display: inline-flex;
		align-items: center;
		max-width: 10rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		padding: 0.0625rem 0.5rem;
		border-radius: 9999px;
		background: var(--popover);
		color: var(--popover-foreground);
		border: 1px solid color-mix(in oklab, var(--foreground) 14%, transparent);
		box-shadow: var(--shadow-deep);
		font-size: 11px;
		font-weight: 510;
	}
	/* Crowded marks: their count in an accent ring on the popover surface. */
	.map-cluster {
		display: grid;
		place-items: center;
		min-width: 2.25rem;
		height: 2.25rem;
		padding: 0 0.5rem;
		transform: translate(-50%, -50%);
		border-radius: 9999px;
		background: var(--popover);
		color: var(--brand-text);
		border: 2px solid var(--brand);
		box-shadow:
			0 0 0 3px color-mix(in oklab, var(--brand) 14%, transparent),
			var(--shadow-deep);
		font-size: 12px;
		font-weight: 590;
		cursor: pointer;
	}
	/* A computed mark: a dashed accent ring. */
	.map-ring {
		width: 0.75rem;
		height: 0.75rem;
		margin-top: 0.5rem;
		border-radius: 9999px;
		border: 1.5px dashed var(--brand);
		background: color-mix(in oklab, var(--brand) 12%, transparent);
	}
	/* A route: a soft accent glow under a fine accent line. */
	.map-route-glow {
		stroke: var(--brand);
		stroke-width: 10;
		stroke-opacity: 0.22;
		stroke-linecap: round;
		filter: blur(2px);
	}
	.map-route {
		stroke: var(--brand);
		stroke-width: 2;
		stroke-linecap: round;
	}
	.map-route-seq {
		display: grid;
		place-items: center;
		min-width: 1.25rem;
		height: 1.25rem;
		padding: 0 0.25rem;
		border-radius: 9999px;
		color: var(--brand-foreground);
		border: 1.5px solid var(--background);
		box-shadow: var(--shadow-deep);
		font-size: 10px;
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	.map-pin-dot {
		display: grid;
		place-items: center;
		min-width: 1.5rem;
		height: 1.5rem;
		padding: 0 0.25rem;
		border-radius: 9999px;
		background: var(--popover);
		border: 2px solid var(--brand);
		box-shadow: var(--shadow-deep);
		font-size: 10px;
		font-weight: 600;
		font-variant-numeric: tabular-nums;
		transition: transform var(--motion-fast) var(--ease-out);
	}
	button.map-pin:focus-visible .map-pin-dot {
		transform: scale(1.12);
	}
	@media (hover: hover) and (pointer: fine) {
		button.map-pin:hover .map-pin-dot {
			transform: scale(1.12);
		}
	}
	/* The card floats over its point, flipped below near the top edge. */
	.map-card-above {
		transform: translate(-50%, calc(-100% - 1.5rem));
	}
	.map-card-below {
		transform: translate(-50%, 1.5rem);
	}
</style>
