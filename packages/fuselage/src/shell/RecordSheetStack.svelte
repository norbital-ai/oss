<!--
	Inner bridge rendered inside the persistent record `<Sheet>`. Reads `<Sheet>`'s header/chrome/close contexts once,
	keeps every stacked record layer mounted (hidden when behind), and publishes only the active top layer's chrome to the
	shared sheet header.
-->
<script lang="ts">
	import { getContext, type Snippet } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import RecordSheetLayer, { type LayerChrome } from './RecordSheetLayer.svelte';
	import type { ShellPageContext } from './runtime.ts';

	let {
		ctx,
		records,
		on_close,
		on_back_label
	}: {
		ctx: ShellPageContext;
		records: readonly { readonly model: string; readonly id: string; readonly approval?: string }[];
		on_close: (depth: number) => void;
		on_back_label: (label: string | null) => void;
	} = $props();

	const toHeader = getContext<((s: Snippet | null) => void) | undefined>(
		Symbol.for('ui.sheet.header')
	);
	const toEyebrow = getContext<((text: string | null) => void) | undefined>(
		Symbol.for('ui.sheet.eyebrow')
	);
	const toName = getContext<((text: string | null) => void) | undefined>(
		Symbol.for('ui.sheet.name')
	);
	const toChrome = getContext<((c: { tools: Snippet } | null) => void) | undefined>(
		Symbol.for('ui.sheet.chrome')
	);
	const sheetClose = getContext<(() => void) | undefined>(Symbol.for('ui.sheet.close'));

	const layers = new SvelteMap<string, LayerChrome>();
	const keyOf = (
		r: { readonly model: string; readonly id: string; readonly approval?: string },
		index: number
	) => `${index}:${r.model}/${r.id}${r.approval === undefined ? '' : `@approval:${r.approval}`}`;

	const topRecord = $derived(records.at(-1));
	const parentRecord = $derived(records.length > 1 ? records.at(-2) : undefined);
	const topKey = $derived(topRecord === undefined ? null : keyOf(topRecord, records.length - 1));
	const parentKey = $derived(
		parentRecord === undefined ? null : keyOf(parentRecord, records.length - 2)
	);

	// Track stack movement direction so pushing deeper slides subtly left and popping back slides subtly right.
	let prevKey: string | null = null;
	let prevDepth = 0;
	let direction = $state<-1 | 0 | 1>(0);
	$effect.pre(() => {
		const depth = records.length;
		const key = topKey;
		if (prevKey === null) {
			direction = 0;
		} else if (key !== prevKey) {
			direction = depth < prevDepth ? -1 : 1;
		}
		prevKey = key;
		prevDepth = depth;
	});

	// Prune popped layer chrome entries and push the active top layer's chrome into `<Sheet>`.
	$effect(() => {
		const liveKeys = new Set(records.map((r, i) => keyOf(r, i)));
		for (const existing of [...layers.keys()]) {
			if (!liveKeys.has(existing)) layers.delete(existing);
		}
		const active = topKey === null ? undefined : layers.get(topKey);
		toHeader?.(active?.header ?? null);
		toEyebrow?.(active?.eyebrow ?? null);
		toName?.(active?.name ?? null);
		toChrome?.(active?.chrome ?? null);
		const parent = parentKey === null ? undefined : layers.get(parentKey);
		on_back_label(parent?.name ?? null);
	});

	function updateChrome(key: string, next: LayerChrome) {
		layers.set(key, next);
	}
</script>

{#each records as r, i (keyOf(r, i))}
	{@const k = keyOf(r, i)}
	<RecordSheetLayer
		{ctx}
		model={r.model}
		id={r.id}
		approval={r.approval}
		layer_key={k}
		active={i === records.length - 1}
		{direction}
		on_chrome={updateChrome}
		on_close={() => {
			if (records.length > 1) on_close(i);
			else if (sheetClose !== undefined) sheetClose();
			else on_close(0);
		}}
	/>
{/each}
