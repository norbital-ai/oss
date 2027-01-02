<script lang="ts">
	import { Cluster } from '../../layout/index.js';
	import { cn, type WithElementRef } from '../utils.js';
	import type { HTMLAttributes } from 'svelte/elements';

	let {
		ref = $bindable(null),
		class: className,
		children,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLDivElement>> = $props();
</script>

<!-- Actions trail the footer and wrap when the dialog is too narrow for one row; on narrow screens they stack full-width with primary on top. -->
<Cluster
	justify="end"
	gap="sm"
	class={cn('max-sm:flex-col-reverse max-sm:items-stretch max-sm:[&>*]:w-full', className)}
	{...restProps}
	{@attach (node: HTMLDivElement) => {
		ref = node;
		return () => (ref = null);
	}}
>
	{@render children?.()}
</Cluster>
