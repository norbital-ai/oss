<script lang="ts">
	import { create_resize } from '../behaviors/index.js';

	let {
		width,
		label,
		last = false,
		on_change,
		on_commit,
		on_dragging,
		on_reset
	}: {
		width: number;
		label: string;
		last?: boolean;
		on_change: (next: number) => void;
		on_commit: (final: number) => void;
		on_dragging?: (dragging: boolean) => void;
		on_reset?: () => void;
	} = $props();

	const resize = create_resize({
		value: () => width,
		on_change: (next) => on_change(next),
		on_commit: (final) => on_commit(final),
		on_dragging: (dragging) => on_dragging?.(dragging),
		axis: 'horizontal',
		min: 64,
		step: 16,
		label: () => label
	});
	const attrs = $derived(resize.handle_attrs());
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<span
	{...attrs}
	data-column-resize
	class={[
		'group/resize absolute inset-y-0 z-10 flex w-3 cursor-col-resize touch-none justify-center select-none outline-none focus-visible:ring-2 focus-visible:ring-ring',
		last ? 'right-0' : '-right-1.5'
	]}
	onmousedown={(event) => {
		event.preventDefault();
		event.stopPropagation();
	}}
	ondragstart={(event) => {
		event.preventDefault();
		event.stopPropagation();
	}}
	onclick={(event) => event.stopPropagation()}
	ondblclick={(event) => {
		event.stopPropagation();
		on_reset?.();
	}}
	onpointerdown={(event) => {
		event.stopPropagation();
		attrs.onpointerdown(event);
	}}
>
	<span
		class="bg-muted-foreground/40 group-hover/resize:bg-brand group-data-[dragging]/resize:bg-brand my-auto h-5 w-px opacity-0 transition-opacity group-hover:opacity-100 group-hover/resize:w-0.5 group-hover/resize:opacity-100 group-data-[dragging]/resize:w-0.5 group-data-[dragging]/resize:opacity-100"
	></span>
</span>
