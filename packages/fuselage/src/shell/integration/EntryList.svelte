<!-- A short list of entries typed one at a time: each a chip that can be removed, and the box that adds the next. -->
<script lang="ts">
	import { Button, Icon, Input } from '@norbital-ai/ui';
	import { Cluster, Stack } from '@norbital-ai/ui/layout';

	let {
		label,
		hint,
		placeholder,
		entries,
		on_change,
		disabled = false,
		name,
		t
	}: {
		label: string;
		hint?: string | undefined;
		placeholder: string;
		entries: readonly string[];
		on_change: (next: readonly string[]) => void;
		disabled?: boolean;
		/** Tells one list of a form from another (`data-entries`). */
		name: string;
		t: (key: string) => string;
	} = $props();

	let draft = $state('');

	const add = () => {
		const entry = draft.trim();
		draft = '';
		if (entry === '' || entries.some((other) => other.toLowerCase() === entry.toLowerCase()))
			return;
		on_change([...entries, entry]);
	};
</script>

<Stack gap="xs" data-entries={name}>
	<span class="text-label">{label}</span>
	{#if hint !== undefined}<p class="text-meta">{hint}</p>{/if}
	{#if entries.length > 0}
		<Cluster gap="xs">
			{#each entries as entry (entry)}
				<span
					class="inline-flex items-center gap-1 rounded-badge border border-border bg-background px-2 py-0.5 text-xs text-foreground"
					data-entry={entry}
				>
					<span>{entry}</span>
					<button
						type="button"
						{disabled}
						class="text-muted-foreground hover:text-foreground"
						aria-label={`${t('Remove')} ${entry}`}
						onclick={() => on_change(entries.filter((other) => other !== entry))}
					>
						<Icon name="lucide:x" class="size-3" />
					</button>
				</span>
			{/each}
		</Cluster>
	{/if}
	<div class="flex items-center gap-2">
		<Input
			class="h-8 flex-1"
			{disabled}
			{placeholder}
			aria-label={label}
			bind:value={draft}
			onkeydown={(event) => {
				if (event.key !== 'Enter') return;
				event.preventDefault();
				add();
			}}
		/>
		<Button
			type="button"
			variant="outline"
			disabled={disabled || draft.trim() === ''}
			onclick={add}
		>
			{t('Add')}
		</Button>
	</div>
</Stack>
