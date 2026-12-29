<!--
@component
Problems as one icon with their count, and a list of them under it: however many come or go, what stands beside it stays
where it is.
-->
<script lang="ts">
	import Icon from '../primitives/icon/iconify.svelte';
	import * as Popover from '../primitives/popover/index.js';

	let {
		problems,
		summary,
		side = 'bottom',
		open = false
	}: {
		/** What is wrong, each with the name of what it is about. */
		problems: readonly {
			readonly at?: string | undefined;
			readonly label?: string | undefined;
			readonly text: string;
		}[];
		/** What the icon is called: "Problems: 2". */
		summary: string;
		side?: 'top' | 'bottom';
		open?: boolean;
	} = $props();
</script>

<Popover.Root {open}>
	<Popover.Trigger
		type="button"
		class="text-destructive hover:bg-accent focus-visible:ring-ring inline-flex h-8 items-center justify-center gap-1 rounded-sm px-1.5 text-sm font-medium tabular-nums outline-none focus-visible:ring-2"
		title={summary}
		aria-label={summary}
	>
		<Icon icon="lucide:circle-alert" class="size-4" />
		{problems.length}
		<Icon icon="lucide:chevron-down" class="size-4" />
	</Popover.Trigger>
	<Popover.Content {side} align="end" max_width={420} class="wrap-anywhere">
		<ul class="grid gap-2 text-sm" data-form-problem-list>
			{#each problems as { at, label, text } (at ?? text)}
				<li>
					{#if label}<span class="font-medium">{label}:</span>{' '}{/if}<span
						class="text-destructive">{text}</span
					>
				</li>
			{/each}
		</ul>
	</Popover.Content>
</Popover.Root>
