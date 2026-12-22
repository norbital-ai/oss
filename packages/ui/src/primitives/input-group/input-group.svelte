<!--
@component
A single bordered control frame joining a leading label or prefix and/or trailing suffix onto a primary control
(`Combobox`, `Input`, `TimeInput`, `TimeRangeInput`). Several controls placed in it (a unit, then its picker) share that
one frame, parted by a hairline; a picker's panel hangs from the frame's edge and is never narrower than it. While one
picker is open its neighbours take the panel over: by a mouse moved onto them, a press, or Left and Right.

@example
<InputGroup label="Region" for="price-book-group">
	<Combobox id="price-book-group" options={groups} value={group} on_change={(v) => (group = v)} />
</InputGroup>
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import type { WithElementRef } from '../utils.js';

	/** Props for `InputGroup`: a leading label/prefix and/or trailing suffix joined flush onto one control. */
	export type InputGroupProps = Omit<
		WithElementRef<HTMLAttributes<HTMLDivElement>, HTMLDivElement>,
		'children' | 'prefix'
	> & {
		/** Leading label text joined onto the control; renders `<label for>` when `for` is set. */
		label?: string;
		/** Control id linked to `label`, for `<label for>`. */
		for?: string;
		/** Leading affix text or snippet (e.g. a protocol prefix or icon). */
		prefix?: string | Snippet;
		/** Trailing affix text or snippet (e.g. a unit or domain suffix). */
		suffix?: string | Snippet;
		/** The primary control (`Combobox`, `Input`, `TimeInput`, `TimeRangeInput`), or several that read as one. */
		children: Snippet;
		/** Marks the group invalid. */
		invalid?: boolean;
	};
</script>

<script lang="ts">
	import { create_joined_selector, set_joined_selector } from '../../behaviors/index.js';
	import { cn } from '../utils.js';

	let {
		ref = $bindable(null),
		label,
		for: htmlFor,
		prefix,
		suffix,
		children,
		invalid = false,
		class: className,
		...restProps
	}: InputGroupProps = $props();

	const joined = create_joined_selector(() => ref);
	set_joined_selector(joined);

	const ADDON =
		'text-label flex shrink-0 items-center gap-1.5 bg-surface-muted/70 px-2.5 whitespace-nowrap select-none group-has-[:disabled]/input-group:opacity-50';
</script>

<div
	bind:this={ref}
	data-slot="input-group"
	data-state={joined.state.kind}
	data-invalid={invalid ? 'true' : undefined}
	class={cn(
		'group/input-group inline-flex h-8 pointer-coarse:h-11 max-w-full min-w-0 items-stretch overflow-clip rounded-control border border-border-control bg-surface-input shadow-xs',
		// one ring for the whole group while the focus is in it or in a panel it opened; an outline, so that no label or
		// segment fill paints over it
		'-outline-offset-4 focus-within:outline-3 data-[state=open]:outline-3',
		invalid
			? 'border-destructive outline-ring-destructive'
			: 'outline-ring/50 focus-within:border-ring data-[state=open]:border-ring has-aria-invalid:border-destructive! has-aria-invalid:outline-ring-destructive',
		className
	)}
	{...restProps}
>
	{#if label !== undefined}
		{#if htmlFor !== undefined}
			<label
				for={htmlFor}
				data-slot="input-group-addon"
				class={cn(
					ADDON,
					'cursor-pointer border-r border-border-control group-has-[:disabled]/input-group:cursor-not-allowed'
				)}
			>
				{label}
			</label>
		{:else}
			<span data-slot="input-group-addon" class={cn(ADDON, 'border-r border-border-control')}>
				{label}
			</span>
		{/if}
	{/if}
	{#if prefix !== undefined}
		<span data-slot="input-group-addon" class={cn(ADDON, 'border-r border-border-control')}>
			{#if typeof prefix === 'string'}{prefix}{:else}{@render prefix()}{/if}
		</span>
	{/if}
	<div data-slot="input-group-control" class="flex min-w-0 flex-1 items-center">
		{@render children()}
	</div>
	{#if suffix !== undefined}
		<span data-slot="input-group-addon" class={cn(ADDON, 'border-l border-border-control')}>
			{#if typeof suffix === 'string'}{suffix}{:else}{@render suffix()}{/if}
		</span>
	{/if}
</div>
