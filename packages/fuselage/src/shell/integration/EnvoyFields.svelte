<script lang="ts">
	import {
		Button,
		Combobox,
		Field,
		Icon,
		Input,
		SegmentedControl,
		Textarea,
		use_form,
		type UiContext
	} from '@norbital-ai/ui';
	import { Stack } from '@norbital-ai/ui/layout';

	let {
		ctx,
		policies,
		has_system1 = true,
		t,
		on_name_change,
		on_inspect_policy,
		active = false
	}: {
		ctx: UiContext;
		policies: readonly string[];
		has_system1?: boolean;
		t: (key: string) => string;
		on_name_change?: (name: string) => void;
		on_inspect_policy?: ((policy: string) => void) | undefined;
		active?: boolean;
	} = $props();

	const form = use_form();
	const currentAudience = $derived(
		form === undefined
			? 'private'
			: form.get('audience') === 'public'
				? 'public'
				: 'private'
	);
	const currentTriage = $derived(form !== undefined && form.get('triage') === true);
	const currentGroupMessages = $derived(
		form === undefined
			? 'mention_or_reply'
			: typeof form.get('group_messages') === 'string'
				? String(form.get('group_messages'))
				: 'mention_or_reply'
	);
</script>

<Field {ctx} name="name" label={t('Name')}>
	{#snippet editor(field)}
		<Input
			id={field.id}
			value={typeof field.value === 'string' ? field.value : ''}
			disabled={field.disabled}
			oninput={(event) => {
				const name = event.currentTarget.value;
				field.on_change(name === '' ? null : name);
				on_name_change?.(name);
			}}
		/>
	{/snippet}
</Field>
<Field {ctx} name="audience" label={t('Audience')} />
<Field {ctx} name="task" label={t('Instructions')}>
	{#snippet editor(field)}
		<Textarea
			id={field.id}
			rows={4}
			value={typeof field.value === 'string' ? field.value : ''}
			disabled={field.disabled}
			oninput={(event) => field.on_change(event.currentTarget.value)}
		/>
	{/snippet}
</Field>
<Field {ctx} name="policies" label={t('Policies')}>
	{#snippet editor(field)}
		{@const chosenPolicies = Array.isArray(field.value)
			? field.value.filter(
					(value): value is string => typeof value === 'string' && policies.includes(value)
				)
			: []}
		<div class="flex flex-col gap-2">
			<Combobox
				id={field.id}
				multiple
				aria-label={t('Policies')}
				placeholder={t('Choose policies')}
				options={policies.map((policy) => ({ value: policy, label: policy }))}
				value={chosenPolicies}
				on_change={field.on_change}
				disabled={field.disabled}
			/>
			{#if on_inspect_policy !== undefined && chosenPolicies.length > 0}
				<div class="flex flex-wrap gap-1.5">
					{#each chosenPolicies as policy (policy)}
						<button
							type="button"
							data-policy-chip={policy}
							onclick={() => on_inspect_policy(policy)}
							class="inline-flex items-center gap-1 rounded-badge border border-border bg-muted/50 px-2 py-0.5 font-mono text-micro text-foreground transition-colors hover:border-border-active hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
						>
							<span>{policy}</span>
							<Icon name="lucide:arrow-up-right" class="size-3 text-muted-foreground" />
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{/snippet}
</Field>

<!-- Message handling & triage (RFC 0006 §3.1) -->
<div
	class="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3.5"
	data-envoy-triage-section
>
	<span class="text-overline">{t('Message handling & triage')}</span>
	<Stack gap="md">
		<Field
			{ctx}
			name="triage"
			label={t('Smart message triage')}
			help={has_system1
				? t(
						'Uses System 1 to wait briefly for multi-line bursts, ignore unrelated group chatter, and skip marketing or automated emails. Filtered messages stay in history as context.'
					)
				: t(
						'Requires a System 1 model in Organization → Assistant to screen bursts, groups, and automated emails.'
					)}
		>
			{#snippet editor(field)}
				{@const on = field.value === true}
				{@const disabled = field.disabled || (!has_system1 && !on)}
				<button
					id={field.id}
					type="button"
					role="switch"
					aria-checked={on}
					aria-label={t('Smart message triage')}
					{disabled}
					data-envoy-triage-switch
					onclick={() => {
						const next = !on;
						field.on_change(next);
						// Preserve `sys_envoy.triage_coherence` CHECK (`triage = true OR triage_scope = 'all'`).
						if (!next) form?.set('triage_scope', 'all');
					}}
					class="inline-flex items-center gap-2 rounded-md text-xs font-medium text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
				>
					<span
						class={[
							'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
							on ? 'bg-primary' : 'bg-muted-foreground/30'
						]}
					>
						<span
							class={[
								'inline-block size-3.5 rounded-full bg-background transition-transform',
								on ? 'translate-x-4.5' : 'translate-x-1'
							]}
						></span>
					</span>
					<span>{on ? t('On') : t('Off')}</span>
				</button>
			{/snippet}
		</Field>

		<Field {ctx} name="group_messages" label={t('In group chats')}>
			{#snippet editor(field)}
				<div class="flex flex-col gap-2">
					<SegmentedControl
						label={t('In group chats')}
						value={typeof field.value === 'string' ? field.value : 'mention_or_reply'}
						disabled={field.disabled}
						on_change={(next) => field.on_change(next)}
						options={[
							{ value: 'disabled', label: t('Ignore groups') },
							{ value: 'mention_or_reply', label: t('Mentions & replies') },
							{ value: 'all', label: t('All relevant messages') }
						]}
					/>
					{#if currentGroupMessages === 'all' && !currentTriage}
						<div
							role="status"
							class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-tone-warning-border bg-tone-warning-bg px-3 py-2 text-xs text-tone-warning-text"
							data-envoy-group-warning
						>
							<span class="min-w-0 flex-1">
								{t('Without Smart triage, this envoy replies to every group message.')}
							</span>
							{#if has_system1 && !field.disabled}
								<Button
									type="button"
									variant="outline"
									class="h-7 shrink-0 px-2.5 text-xs"
									onclick={() => form?.set('triage', true)}
									data-envoy-enable-triage
								>
									{t('Turn on Smart triage')}
								</Button>
							{/if}
						</div>
					{/if}
				</div>
			{/snippet}
		</Field>

		{#if currentAudience === 'private'}
			<Field {ctx} name="dm" label={t('In direct messages')}>
				{#snippet editor(field)}
					<SegmentedControl
						label={t('In direct messages')}
						value={typeof field.value === 'string' ? field.value : 'union'}
						disabled={field.disabled}
						on_change={(next) => field.on_change(next)}
						options={[
							{ value: 'union', label: t("Combine with member's access") },
							{ value: 'envoy', label: t("Envoy's policies only") }
						]}
					/>
				{/snippet}
			</Field>
		{/if}
	</Stack>
</div>

{#if active}<Field {ctx} name="active" label={t('Active')} />{/if}
