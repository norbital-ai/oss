<!--
@component
A card's conversation as an administrator reads it: what its agent, the administrators and whoever asked said, its
moves, and the writes its agent waits to be allowed. Team comments are never part of it.
-->
<script lang="ts">
	import { Badge, Button, Icon, Spinner, StructuredData, type UiContext } from '@norbital-ai/ui';
	import { Inline } from '@norbital-ai/ui/layout';
	import { Effect } from 'effect';
	import { questionIn, type CardPart, type PendingConfirms, type Said } from './card.ts';
	import { age, OUTCOME, type Mark } from './labels.ts';
	import StructuredQuestions from './StructuredQuestions.svelte';

	let {
		ctx,
		api,
		thread,
		said,
		confirms,
		busy,
		act,
		t
	}: CardPart & {
		ctx: UiContext;
		said: readonly Said[];
		confirms: PendingConfirms;
	} = $props();

	type Message = Exclude<Said['entry'], { readonly _tag: 'Lifecycle' }>;
	const PERSON = {
		card: 'border-border bg-muted/20',
		face: 'border-border bg-background text-muted-foreground'
	};
	const LOOK: {
		readonly [tag in Message['_tag']]: {
			readonly icon: string;
			readonly card: string;
			readonly face: string;
		};
	} = {
		Note: { icon: 'lucide:reply', ...PERSON },
		MemberReply: { icon: 'lucide:message-circle', ...PERSON },
		Steer: {
			icon: 'lucide:navigation',
			card: 'border-info/30 bg-info/5',
			face: 'border-info/40 bg-info/10 text-info'
		},
		Report: {
			icon: 'lucide:bot',
			card: 'border-border bg-card/70',
			face: 'border-border bg-background text-foreground'
		}
	};
	const markOf = (entry: Message): Mark => {
		switch (entry._tag) {
			case 'Note':
				return { label: 'Public reply', variant: 'outline' };
			case 'MemberReply':
				return { label: 'Requester', variant: 'info' };
			case 'Steer':
				return { label: entry.delivered ? 'Steered' : 'Queued guidance', variant: 'info' };
			case 'Report':
				return OUTCOME[entry.outcome];
		}
	};
	const speaker = (actor: string) =>
		actor === 'agent' ? 'Norbius' : actor === 'system' ? t('System') : actor;

	const asked = $derived(questionIn(thread, said));
	const waiting = $derived(confirms.status === 'ready' ? confirms.items : []);
	const answer = (message: string, approve: boolean) =>
		act((id) => api.confirmMessage(message, approve).pipe(Effect.andThen(api.improvement(id))));
</script>

<section
	aria-label={t('Conversation thread')}
	data-section="conversation"
	class="flex min-w-0 flex-col gap-2.5"
>
	{#if thread.held !== null}
		<p
			class="flex items-center gap-2 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-foreground"
		>
			<Icon name="lucide:info" class="size-3.5 shrink-0 text-warning" />
			<span>{thread.held}</span>
		</p>
	{/if}
	{#if confirms.status === 'error' && thread.status === 'blocked'}
		<p
			role="alert"
			class="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
		>
			{confirms.message}
		</p>
	{/if}
	{#if said.length > 0}
		<ol class="flex flex-col gap-2.5" aria-label={t('Conversation thread')}>
			{#each said as { id, actor, at, entry } (id)}
				{#if entry._tag === 'Lifecycle'}
					<li class="flex items-center justify-between gap-2 px-1 py-0.5 text-meta">
						<Inline gap="xs" class="min-w-0">
							<Icon name="lucide:activity" class="size-3 shrink-0 text-muted-foreground" />
							<span class="min-w-0 break-words">{t(entry.text)}</span>
						</Inline>
						<span class="shrink-0 tabular-nums">{age(at, t)}</span>
					</li>
				{:else}
					{@const look = LOOK[entry._tag]}
					{@const mark = markOf(entry)}
					<li class={['flex flex-col gap-1.5 rounded-md border px-3 py-2.5', look.card]}>
						<div class="flex items-center justify-between gap-2">
							<Inline gap="xs" class="min-w-0">
								<span
									class={['grid size-5 shrink-0 place-items-center rounded-full border', look.face]}
									aria-hidden="true"
								>
									<Icon name={look.icon} class="size-3" />
								</span>
								<span class="truncate text-xs font-medium text-foreground">{speaker(actor)}</span>
								<Badge variant={mark.variant}>{t(mark.label)}</Badge>
							</Inline>
							<span class="shrink-0 text-meta tabular-nums">{age(at, t)}</span>
						</div>
						<p class="text-sm break-words whitespace-pre-wrap text-foreground">{entry.text}</p>
						{#if entry._tag === 'Report' && entry.questions && entry.questions.length > 0}
							<StructuredQuestions
								{id}
								questions={entry.questions}
								active={asked === id}
								{busy}
								onSubmit={(text) => act((card) => api.steerImprovement(card, text))}
								{t}
							/>
						{/if}
					</li>
				{/if}
			{/each}
		</ol>
	{:else if waiting.length === 0}
		<div
			class="flex flex-col items-center justify-center gap-1 rounded-md border border-dashed border-border px-4 py-8 text-center"
		>
			{#if thread.status === 'working'}
				<Spinner class="mb-1 size-5 text-info" />
				<p class="text-sm font-medium text-foreground">{t('Norbius is working on this…')}</p>
				<p class="max-w-sm text-meta">
					{t('Progress and any tenant writes needing your approval will appear here.')}
				</p>
			{:else}
				<Icon name="lucide:messages-square" class="mb-1 size-5 text-muted-foreground" />
				<p class="text-sm font-medium text-foreground">{t('No conversation yet')}</p>
			{/if}
		</div>
	{/if}
	{#each waiting as confirm (confirm.id)}
		<div
			data-pending-confirm={confirm.id}
			class="overflow-hidden rounded-md border border-warning/40 bg-warning/5"
		>
			<div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
				<Inline gap="xs" class="min-w-0">
					<Icon name="lucide:shield-alert" class="size-3.5 shrink-0 text-warning" />
					<span class="text-xs font-medium text-foreground">{t('Allow Norbius to do this?')}</span>
					<Badge variant="outline" class="font-mono text-micro">{confirm.call.name}</Badge>
				</Inline>
				<Inline gap="xs">
					{#if confirm.state === 'confirm'}
						<Button
							variant="ghost"
							class="h-7 px-2 text-xs"
							disabled={busy}
							onclick={() => answer(confirm.id, false)}
						>
							{t('Decline')}
						</Button>
						<Button
							class="h-7 px-2.5 text-xs"
							disabled={busy}
							onclick={() => answer(confirm.id, true)}
						>
							{t('Approve')}
						</Button>
					{:else}
						<span
							class="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
							role="status"
						>
							<Spinner class="size-3" />{t('Applying…')}
						</span>
					{/if}
				</Inline>
			</div>
			<div class="max-h-56 overflow-auto border-t border-warning/20 bg-background/70 px-3 py-2">
				<StructuredData {ctx} value={confirm.call.input} name={confirm.call.name} frame={false} />
			</div>
		</div>
	{/each}
</section>
