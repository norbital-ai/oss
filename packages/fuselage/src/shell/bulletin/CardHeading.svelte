<!--
@component
What a card is about: its title, renamed in place, the words it was first reported in, and how widely it was.
-->
<script lang="ts">
	import { Icon } from '@norbital-ai/ui';
	import { create_inline_edit } from '@norbital-ai/ui/behaviors';
	import { Stack } from '@norbital-ai/ui/layout';
	import type { CardPart } from './card.ts';
	import { age } from './labels.ts';

	let {
		api,
		thread,
		words,
		busy,
		act,
		t
	}: CardPart & {
		/** Its first report's. */
		words: string;
	} = $props();

	const edit = create_inline_edit({
		value: () => thread.title,
		disabled: () => busy,
		commit: (_id, text) => {
			const title = text.trim();
			if (title !== '' && title !== thread.title) act((id) => api.renameImprovement(id, title));
		}
	});
	let whole = $state(false);
</script>

<Stack gap="xs">
	{#if edit.is_editing(thread.id)}
		<input
			{@attach edit.input}
			{...edit.input_attrs()}
			class="-mx-1 min-w-0 rounded-sm bg-muted px-1 text-heading text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
			aria-label={t('Cluster title')}
			maxlength={120}
		/>
	{:else}
		<div class="group flex min-w-0 items-start gap-1.5">
			<h2 class="min-w-0 text-heading break-words text-foreground">{thread.title}</h2>
			<button
				type="button"
				class="grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:opacity-100"
				aria-label={t('Rename cluster')}
				title={t('Rename cluster')}
				disabled={busy}
				onclick={() => edit.begin(thread.id, 'imperative')}
			>
				<Icon name="lucide:pencil" class="size-3.5" />
			</button>
		</div>
	{/if}
	{#if words !== '' && words.replace(/\s+/g, ' ') !== thread.title}
		<div class="flex flex-col items-start gap-1">
			<p
				class={[
					'text-sm break-words whitespace-pre-wrap text-muted-foreground',
					!whole && 'line-clamp-2 max-h-12 overflow-hidden'
				]}
			>
				{words}
			</p>
			{#if words.length > 140 || words.includes('\n')}
				<button
					type="button"
					class="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
					aria-expanded={whole}
					onclick={() => (whole = !whole)}
				>
					<Icon name={whole ? 'lucide:chevron-up' : 'lucide:chevron-down'} class="size-3" />
					{whole ? t('Show less') : t('Show full description')}
				</button>
			{/if}
		</div>
	{/if}
	<p class="text-meta">
		{#if thread.route !== null}
			<code class="font-mono">{thread.route}</code> ·{' '}
		{/if}
		{thread.report_count}
		{t(thread.report_count === 1 ? 'report' : 'reports')}
		{#if thread.reporters > 0}
			· {thread.reporters} {t(thread.reporters === 1 ? 'person' : 'people')}
		{/if}
		· {age(thread.updated_at, t)}
	</p>
</Stack>
