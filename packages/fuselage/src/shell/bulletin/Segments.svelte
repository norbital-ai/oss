<!--
@component
One choice of a few in the Bulletin's small track: a filter, the member's Open and Closed `tabs`, or (`small`) whom an
administrator writes to.
-->
<script lang="ts">
	import { Icon } from '@norbital-ai/ui';

	let {
		options,
		label,
		tabs = false,
		small = false
	}: {
		options: readonly {
			readonly label: string;
			readonly icon?: string;
			readonly count?: number;
			readonly chosen: boolean;
			readonly choose: () => void;
		}[];
		label?: string;
		tabs?: boolean;
		small?: boolean;
	} = $props();
</script>

<div
	class={[
		'items-center rounded-control bg-surface-track p-0.5 text-xs',
		small ? 'flex gap-1' : 'inline-flex h-8 gap-0.5'
	]}
	role={tabs ? 'tablist' : label === undefined ? undefined : 'group'}
	aria-label={label}
>
	{#each options as { label: name, icon, count, chosen, choose } (name)}
		<button
			type="button"
			role={tabs ? 'tab' : undefined}
			aria-selected={tabs ? chosen : undefined}
			class={[
				'rounded-inset font-medium transition-colors',
				small ? 'px-2 py-1' : 'inline-flex h-full items-center gap-1.5 px-2.5',
				!small && !tabs && 'max-md:px-1.5',
				chosen
					? 'bg-surface-active text-foreground inset-ring-1 inset-ring-border-active shadow-active'
					: 'text-content-secondary hover:text-foreground'
			]}
			onclick={choose}
		>
			{#if icon !== undefined}<Icon name={icon} class="mr-1 inline size-3" />{/if}<span>
				{name}
			</span>
			{#if count !== undefined}
				<span class="text-micro tabular-nums opacity-70">{count}</span>
			{/if}
		</button>
	{/each}
</div>
