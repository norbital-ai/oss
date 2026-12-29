<!--
	What gets through a conversation connection (`sys_integration.classifier`), of what its Listening Scope
	(`sys_integration.listen`) takes in: words that let a message in or keep it out, then a description of the rest.
-->
<script lang="ts">
	import { Textarea } from '@norbital-ai/ui';
	import { Stack } from '@norbital-ai/ui/layout';
	import type { ClassifierConfig } from '../../decl/message-import.ts';
	import { classifierEnabled, normalizeClassifierConfig } from '../../engine/integrations/scope.ts';
	import EntryList from './EntryList.svelte';

	let {
		value,
		on_change,
		disabled = false,
		t
	}: {
		value: ClassifierConfig | null;
		on_change: (next: ClassifierConfig | null) => void;
		disabled?: boolean;
		t: (key: string) => string;
	} = $props();

	const enabled = $derived(classifierEnabled(value));
	const guidance = $derived(value?.guidance ?? '');

	const letIn = $derived(value?.let_in ?? []);
	const keepOut = $derived(value?.keep_out ?? []);

	const emit = (patch: Partial<ClassifierConfig>) =>
		on_change(
			normalizeClassifierConfig({
				enabled: true,
				guidance,
				let_in: letIn,
				keep_out: keepOut,
				...patch
			})
		);
</script>

<Stack gap="sm" data-classifier-editor>
	<div class="flex flex-wrap items-center justify-between gap-2">
		<div class="min-w-0 flex-1">
			<p class="text-sm font-medium text-foreground">{t('Auto-process messages')}</p>
			<p class="text-meta">
				{enabled
					? t('What gets through is answered and updates your records. The rest stays in Messages.')
					: t('Messages are only stored. Nothing is answered or updated.')}
			</p>
		</div>
		<div
			class="inline-flex shrink-0 rounded-md bg-surface-track p-0.5"
			role="radiogroup"
			data-classifier-mode
		>
			{#each ['on', 'off'] as const as option (option)}
				{@const active = (option === 'on') === enabled}
				<button
					type="button"
					role="radio"
					aria-checked={active}
					{disabled}
					data-classifier-option={option}
					class="rounded-badge px-2.5 py-1 text-xs font-medium transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 {active
						? 'bg-background text-foreground ring-1 ring-border'
						: 'text-muted-foreground hover:text-foreground'}"
					onclick={() => emit({ enabled: option === 'on' })}
				>
					{option === 'on' ? t('On') : t('Off')}
				</button>
			{/each}
		</div>
	</div>

	{#if enabled}
		<EntryList
			name="let-in"
			label={t('Always let through')}
			hint={t('Messages with any of these words or phrases.')}
			placeholder={t('Word or phrase')}
			entries={letIn}
			on_change={(next) => emit({ let_in: next })}
			{disabled}
			{t}
		/>
		<EntryList
			name="keep-out"
			label={t('Never let through')}
			hint={t('Even when a word above also matches.')}
			placeholder={t('Word or phrase')}
			entries={keepOut}
			on_change={(next) => emit({ keep_out: next })}
			{disabled}
			{t}
		/>
		<label class="flex flex-col gap-1">
			<span class="text-label">{t('Everything else')}</span>
			<Textarea
				rows={3}
				{disabled}
				value={guidance}
				placeholder={t(
					'Describe what should get through, for example: quotes, orders and complaints from customers. Not job applications or sales pitches.'
				)}
				oninput={(event) => emit({ guidance: event.currentTarget.value })}
				data-classifier-guidance
			/>
			<span class="text-meta">
				{guidance.trim() !== ''
					? t(
							'Norbius reads each message against this. When it is not sure, the message gets through.'
						)
					: letIn.length > 0
						? t(
								'Without a description, only messages with your words get through, and what follows them.'
							)
						: t('Without a description, everything else gets through.')}
			</span>
		</label>
	{/if}
</Stack>
