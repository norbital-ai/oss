<!--
	Runtime auto-processing and optional classification guidance for a conversation connection
	(`sys_integration.classifier`). Composes on top of the deterministic Listening Scope
	(`sys_integration.listen`).
-->
<script lang="ts">
	import { Textarea } from '@norbital-ai/ui';
	import { Stack } from '@norbital-ai/ui/layout';
	import {
		classifierEnabled,
		normalizeClassifierConfig,
		type ClassifierConfig
	} from '../../engine/integrations/scope.ts';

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

	const emit = (next: ClassifierConfig) => {
		on_change(normalizeClassifierConfig(next));
	};

	const setEnabled = (nextEnabled: boolean) => {
		emit({
			enabled: nextEnabled,
			...(nextEnabled && guidance !== '' ? { guidance } : {})
		});
	};

	const setGuidance = (nextText: string) => {
		emit({
			enabled: true,
			...(nextText !== '' ? { guidance: nextText } : {})
		});
	};
</script>

<Stack gap="sm" data-classifier-editor>
	<div class="flex flex-wrap items-center justify-between gap-2">
		<div class="min-w-0 flex-1">
			<p class="text-sm font-medium text-foreground">{t('Auto-process messages')}</p>
			<p class="text-meta">
				{enabled
					? t('Automatically buffers bursts, filters noise, and updates workspace records.')
					: t('Stores messages in history only without background processing.')}
			</p>
		</div>
		<div
			class="inline-flex shrink-0 rounded-md bg-surface-track p-0.5"
			role="radiogroup"
			data-classifier-mode
		>
			{#each (['on', 'off'] as const) as option (option)}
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
					onclick={() => setEnabled(option === 'on')}
				>
					{option === 'on' ? t('On') : t('Off')}
				</button>
			{/each}
		</div>
	</div>

	{#if enabled}
		<label class="flex flex-col gap-1">
			<span class="text-label">{t('Guidance')}</span>
			<Textarea
				rows={3}
				{disabled}
				value={guidance}
				placeholder={t('Optional: describe what to keep or ignore (e.g. keep project updates, orders, and defects; ignore personal chatter).')}
				oninput={(event) => setGuidance(event.currentTarget.value)}
				data-classifier-guidance
			/>
		</label>
	{/if}
</Stack>
