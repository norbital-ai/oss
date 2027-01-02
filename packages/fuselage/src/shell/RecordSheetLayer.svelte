<!--
	One layer in the shell's persistent record-sheet stack. Each layer owns its own `ui.sheet.*` registration so hidden
	parent layers keep their scroll position, active tab and unsaved draft without overwriting the active sheet's header,
	and `{#key page}` remounts only this layer's body — never the outer `<Sheet>`.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';

	export type LayerChrome = {
		readonly header: Snippet | null;
		readonly eyebrow: string | null;
		readonly name: string | null;
		readonly chrome: { tools: Snippet } | null;
	};
</script>

<script lang="ts">
	import { carried_contexts, on_page_contexts, page_contexts, RecordShell } from '@norbital-ai/ui';
	import { onDestroy } from 'svelte';
	import Carry from './Carry.svelte';
	import type { ShellPageContext } from './runtime.ts';

	let {
		ctx,
		model,
		id,
		approval,
		layer_key,
		active,
		direction,
		on_chrome,
		on_close
	}: {
		ctx: ShellPageContext;
		model: string;
		id: string;
		approval?: string | undefined;
		layer_key: string;
		active: boolean;
		/** Transition hint when this layer becomes active: `1` pushed deeper, `-1` returned via back, `0` initial open. */
		direction: -1 | 0 | 1;
		on_chrome: (key: string, next: LayerChrome) => void;
		on_close: () => void;
	} = $props();

	let header = $state<Snippet | null>(null);
	let eyebrow = $state<string | null>(null);
	let name = $state<string | null>(null);
	let chrome = $state<{ tools: Snippet } | null>(null);

	// what this layer's record finds around it: its own sheet header, no record and no tabs
	const own = new Map<unknown, unknown>([
		[Symbol.for('ui.sheet.header'), (s: Snippet | null) => (header = s)],
		[Symbol.for('ui.sheet.eyebrow'), (text: string | null) => (eyebrow = text)],
		[Symbol.for('ui.sheet.name'), (text: string | null) => (name = text)],
		[Symbol.for('ui.sheet.chrome'), (c: { tools: Snippet } | null) => (chrome = c)],
		[Symbol.for('ui.sheet.close'), () => on_close()],
		[Symbol.for('norbital.ui.tabs.level'), undefined],
		['ui.views.record', undefined]
	]);

	$effect(() => {
		on_chrome(layer_key, { header, eyebrow, name, chrome });
	});

	// the opener's contexts; else the page's (a reload or a link), which may mount after this layer: it remounts once then
	// svelte-ignore state_referenced_locally
	const carried = carried_contexts(model, id, approval);
	// svelte-ignore state_referenced_locally
	let page = $state(carried === undefined ? page_contexts(model) : undefined);
	onDestroy(
		on_page_contexts(() => {
			if (carried === undefined && page === undefined) page = page_contexts(model);
		})
	);

	let container = $state<HTMLElement | null>(null);
	let wasActive = false;
	$effect(() => {
		const isActive = active;
		const el = container;
		const dir = direction;
		if (isActive && !wasActive && dir !== 0 && el !== null && typeof el.animate === 'function') {
			const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
			if (!reduced) {
				el.animate(
					[
						{ opacity: 0.72, transform: `translate3d(${dir * 18}px, 0, 0)` },
						{ opacity: 1, transform: 'translate3d(0, 0, 0)' }
					],
					{ duration: 150, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
				);
			}
		}
		wasActive = isActive;
	});
</script>

<div
	bind:this={container}
	class="sheet-bleed flex min-h-0 flex-1 flex-col overflow-hidden"
	class:hidden={!active}
	inert={!active || undefined}
	data-record-layer={layer_key}
	data-record-layer-active={active || undefined}
>
	{#key page}
		<Carry contexts={carried ?? page} {own}>
			{#if id === 'new'}<RecordShell {ctx} of={model} mode="create" />{:else}<RecordShell
					{ctx}
					of={model}
					{id}
					{approval}
				/>{/if}
		</Carry>
	{/key}
</div>
