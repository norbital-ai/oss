<script lang="ts">
	import { Combobox } from '@norbital-ai/ui';
	import type { ModelChoice } from './models.svelte.ts';

	let { models, t }: { models: ModelChoice; t: (key: string) => string } = $props();
</script>

{#if models.several}
	<Combobox
		variant="ghost"
		searchable
		class="w-auto min-w-0 max-w-[50%] text-xs text-muted-foreground"
		options={models.options}
		value={models.chosen}
		placeholder={t('Model')}
		aria-label={t('Model')}
		on_change={models.pick}
	/>
{/if}
