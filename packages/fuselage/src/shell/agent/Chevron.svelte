<!-- The chevron of anything that folds: in a `details`' own summary it turns with it, anywhere else `open` turns it. -->
<script lang="ts">
	import { Icon } from '@norbital-ai/ui';

	let { open = false, class: className = 'size-3' }: { open?: boolean; class?: string } = $props();
</script>

<Icon
	name="lucide:chevron-right"
	class="shrink-0 transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none [[open]>summary_&]:rotate-90 {open
		? 'rotate-90'
		: ''} {className}"
/>
