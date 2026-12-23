<!--
@component
A workspace's Auto-fix beside its board: the switch, how many cards its agents hold and what they have spent, and its
settings in a popover. On a phone the figures move into the popover.
-->
<script lang="ts">
	import { Button, Checkbox, Combobox, Icon, Input, Popover } from '@norbital-ai/ui';
	import { Inline } from '@norbital-ai/ui/layout';
	import { untrack } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import type { ImprovementConfig, ImprovementsBoardResponse } from '../../protocol/bulletin.ts';

	let {
		board,
		config,
		busy,
		save,
		t
	}: {
		board: ImprovementsBoardResponse;
		config: ImprovementConfig;
		busy: boolean;
		/** Changes the settings; `saved` is called once they are. */
		save: (patch: Partial<ImprovementConfig>, saved?: () => void) => void;
		t: (key: string) => string;
	} = $props();

	const phone = new MediaQuery('max-width: 47.999rem');
	/** The settings the form edits; an empty limit is none. */
	const draftOf = ({ triggers, policies, monthly_limit, task_limit }: ImprovementConfig) => ({
		triggers: { ...triggers },
		policies: [...policies],
		monthly_limit,
		task_limit
	});
	let open = $state(false);
	let draft = $state(untrack(() => draftOf(config)));
	const spent = $derived(`$${board.monthly_spent.toFixed(2)}`);
</script>

{#snippet usage()}
	<span class="text-meta tabular-nums">
		{board.active_count}/{board.max_open}
		{t('active')}
	</span>
	<span class="h-3.5 w-px bg-border" aria-hidden="true"></span>
	<span class="text-meta tabular-nums">
		{config.monthly_limit === null
			? t('{spent} / mo').replace('{spent}', spent)
			: t('{spent} / {limit} / mo')
					.replace('{spent}', spent)
					.replace('{limit}', `$${config.monthly_limit}`)}
	</span>
{/snippet}

{#snippet trigger(which: keyof ImprovementConfig['triggers'], label: string)}
	<label class="flex items-center gap-2 text-foreground">
		<Checkbox bind:checked={draft.triggers[which]} />
		<span>{label}</span>
	</label>
{/snippet}

{#snippet limit(which: 'monthly_limit' | 'task_limit', label: string, step: string)}
	<label class="flex flex-col gap-1">
		<span class="text-label">{label}</span>
		<Input
			class="h-8"
			type="number"
			min="0"
			{step}
			placeholder={t('No limit')}
			bind:value={draft[which]}
		/>
	</label>
{/snippet}

<div
	class="inline-flex min-h-8 max-w-full flex-wrap items-center gap-2 rounded-md border border-border bg-card px-2.5 text-xs max-md:gap-1 max-md:px-1"
	data-autofix-widget
>
	<button
		type="button"
		role="switch"
		aria-checked={config.enabled}
		aria-label={t('Auto-fix')}
		disabled={busy}
		onclick={() => save({ enabled: !config.enabled })}
		class="inline-flex items-center gap-2 font-medium text-foreground max-md:gap-1 outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
	>
		<span>{t('Auto-fix')}</span>
		<span
			class={[
				'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors',
				config.enabled ? 'bg-brand' : 'bg-muted-foreground/30'
			]}
		>
			<span
				class={[
					'inline-block size-3 rounded-full bg-background transition-transform',
					config.enabled ? 'translate-x-3.5' : 'translate-x-0.5'
				]}
			></span>
		</span>
		<span
			class={[
				'text-micro max-md:sr-only',
				config.enabled ? 'text-brand-text' : 'text-muted-foreground'
			]}
		>
			{config.enabled ? t('On') : t('Off')}
		</span>
	</button>
	{#if !phone.current}
		<span class="h-3.5 w-px bg-border" aria-hidden="true"></span>
		{@render usage()}
	{/if}
	<Popover.Root
		bind:open
		on_open_change={(next) => {
			if (next) draft = draftOf(config);
		}}
	>
		<Popover.Trigger>
			{#snippet child({ props })}
				<Button
					{...props}
					variant="ghost"
					class="h-6 px-1.5 text-xs max-md:size-8 max-md:p-0"
					aria-label={t('Configure')}
				>
					<Icon name="lucide:settings-2" class="size-3.5" />
					<span class="max-md:sr-only">{t('Configure')}</span>
				</Button>
			{/snippet}
		</Popover.Trigger>
		<Popover.Content align="end" class="w-[min(20rem,calc(100vw-1rem))] p-3">
			<form
				class="flex flex-col gap-3 text-xs"
				onsubmit={(event) => {
					event.preventDefault();
					save($state.snapshot(draft), () => (open = false));
				}}
			>
				<div class="flex flex-col gap-0.5">
					<h3 class="text-sm font-medium text-foreground">{t('Autonomous fixing')}</h3>
					{#if phone.current}
						<Inline gap="sm">{@render usage()}</Inline>
					{/if}
					<p class="text-meta">
						{t(
							'System agents pick up clustered issues and prepare verified changes for your review.'
						)}
					</p>
				</div>
				<div class="flex flex-col gap-1.5">
					<span class="text-label">{t('Auto-start triggers')}</span>
					{@render trigger('feedback', t('Member feedback'))}
					{@render trigger('failures', t('Failing automations and integrations (3+ failures)'))}
				</div>
				<label class="flex flex-col gap-1">
					<span class="text-label">{t('Data access (workspace policies)')}</span>
					<Combobox
						multiple
						aria-label={t('Data access (workspace policies)')}
						placeholder={t('No records: source only')}
						options={board.policies.map((policy) => ({ value: policy, label: policy }))}
						value={draft.policies}
						on_change={(next) => (draft.policies = [...next])}
					/>
				</label>
				<div class="grid grid-cols-2 gap-2">
					{@render limit('monthly_limit', t('Monthly limit (USD)'), '0.5')}
					{@render limit('task_limit', t('Per-task limit (USD)'), '0.1')}
				</div>
				<Inline gap="xs" justify="end">
					<Button type="button" variant="ghost" onclick={() => (open = false)}>
						{t('Cancel')}
					</Button>
					<Button type="submit" disabled={busy}>{t('Save')}</Button>
				</Inline>
			</form>
		</Popover.Content>
	</Popover.Root>
</div>
