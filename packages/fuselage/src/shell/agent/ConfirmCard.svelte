<!-- A held call the person allows or declines: one flat surface, its answers in the header and what it would do under a hairline. -->
<script lang="ts">
	import { Button, type UiContext } from '@norbital-ai/ui';
	import { Inline } from '@norbital-ai/ui/layout';
	import { sessionScoped } from '../../protocol/schema.ts';
	import type { AgentRow } from '../../protocol/wire.ts';
	import { scopeWords } from './confirm.ts';
	import HeldCall from './HeldCall.svelte';
	import { collapseScriptTrace } from './steps.ts';

	let {
		ctx,
		call,
		approved,
		busy,
		problem,
		answer,
		t
	}: {
		ctx: UiContext;
		call: NonNullable<AgentRow['call']>;
		/** It is being carried out. */
		approved: boolean;
		busy: boolean;
		problem: string | null;
		/** `session` allows the same scope until the conversation's session ends. */
		answer: (approve: boolean, session?: boolean) => void;
		t: (key: string) => string;
	} = $props();
	const scope = $derived(scopeWords(call.scope, t));
	/** What the script had done before it paused on this call. */
	const before = $derived(collapseScriptTrace(call.pre_trace ?? []));
</script>

<div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
	<p class="text-xs font-medium text-foreground">
		{approved ? t('Approved') : t('Allow Norbius to do this?')}
	</p>
	<Inline gap="xs" align="center">
		{#if busy}<span class="text-xs text-muted-foreground" role="status">
				{approved ? t('Working on it… you can keep using the app.') : t('Saving…')}
			</span>
		{:else}
			<Button variant="ghost" class="h-7 px-2 text-xs" onclick={() => answer(false)}>
				{t('Decline')}
			</Button>
			{#if call.scope === undefined || sessionScoped(call.scope)}
				<Button
					variant="outline"
					class="h-7 px-2.5 text-xs"
					title={scope === ''
						? undefined
						: t('Allow {scope} for this session').replace('{scope}', scope)}
					onclick={() => answer(true, true)}
				>
					{t('Allow similar')}
				</Button>
			{/if}
			<Button class="h-7 px-2.5 text-xs" onclick={() => answer(true)}>{t('Approve')}</Button>
		{/if}
	</Inline>
</div>
{#if (call.pre_trace?.length ?? 0) > 0}
	<div
		class="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/60 bg-muted/25 px-3 py-1.5 text-micro text-muted-foreground"
		data-confirm-pre-trace
	>
		<span class="shrink-0 font-medium text-foreground/80">{t('Before pausing')}:</span>
		{#each before as step, i (step.key)}
			{#if i > 0}<span aria-hidden="true" class="opacity-50">→</span>{/if}
			<span class="truncate">
				{t(step.verb)}{step.target ? ` ${step.target}` : ''}{step.count > 1
					? ` ×${step.count}`
					: ''}
			</span>
		{/each}
	</div>
{/if}
<div class="border-t border-border/70"><HeldCall {ctx} {call} {t} /></div>
{#if problem !== null}<p
		class="border-t border-border/70 px-3 py-2 text-xs text-destructive"
		role="alert"
	>
		{problem}
	</p>{/if}
