<!-- A held call the person allows or declines: one flat surface, its answers in the header and what it would do under a hairline. -->
<script lang="ts">
	import { Button, type UiContext } from '@norbital-ai/ui';
	import { fork } from '@norbital-ai/ui/effect';
	import { Inline } from '@norbital-ai/ui/layout';
	import { Effect } from 'effect';
	import { sessionScoped, type HeldCall as Call } from '../../protocol/schema.ts';
	import type { CardApproval } from '../api-types.ts';
	import { ActCard } from './act-card.svelte.ts';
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
		call: Call;
		/** It is being carried out. */
		approved: boolean;
		busy: boolean;
		problem: string | null;
		answer: (approve: boolean, approval?: CardApproval) => void;
		t: (key: string) => string;
	} = $props();
	const scope = $derived(scopeWords(call.scope, t));
	const card = new ActCard();
	/** What Approve found in the card's forms: it waits for their uploads and rules first. */
	let review = $state<'idle' | 'checking' | 'invalid'>('idle');
	const held = $derived(busy || review === 'checking');
	function approve(session: boolean): void {
		review = 'checking';
		fork(
			card.review().pipe(
				Effect.map((reviewed) => {
					review = reviewed.status === 'invalid' ? 'invalid' : 'idle';
					if (reviewed.status === 'ready') answer(true, { session, edits: reviewed.edits });
				}),
				// a rule of the form that throws leaves the card answerable
				Effect.onError(() => Effect.sync(() => (review = 'idle')))
			)
		);
	}
	/** What the script had done before it paused on this call. */
	const before = $derived(collapseScriptTrace(call.pre_trace ?? []));
</script>

<!-- the answers stay in reach while a long form scrolls under them -->
<div
	class="sticky top-[var(--agent-top,0px)] z-10 -mb-px flex flex-wrap items-center justify-between gap-2 rounded-t-xl border-b border-border/70 bg-popover px-3 py-2"
	data-confirm-answers
>
	<p class="text-xs font-medium text-foreground">
		{approved ? t('Approved') : t('Allow Norbius to do this?')}
	</p>
	<Inline gap="sm" align="center">
		{#if busy}<span class="text-xs text-muted-foreground" role="status">
				{approved ? t('Working on it… you can keep using the app.') : t('Saving…')}
			</span>
		{:else}
			<Button variant="ghost" disabled={held} onclick={() => answer(false)}>
				{t('Decline')}
			</Button>
			{#if call.scope === undefined || sessionScoped(call.scope)}
				<Button
					variant="outline"
					disabled={held}
					title={scope === ''
						? undefined
						: t('Allow {scope} for this session').replace('{scope}', scope)}
					onclick={() => approve(true)}
				>
					{t('Allow similar')}
				</Button>
			{/if}
			<Button disabled={held} onclick={() => approve(false)}>
				{t('Approve')}
			</Button>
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
<div class="border-t border-border/70"><HeldCall {ctx} {call} {card} {busy} {t} /></div>
{#if review === 'invalid' || problem !== null}<p
		class="border-t border-border/70 px-3 py-2 text-xs text-destructive"
		role="alert"
	>
		{review === 'invalid' || problem === null
			? t('Correct the form before you approve it.')
			: t(problem)}
	</p>{/if}
