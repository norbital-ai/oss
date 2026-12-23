<!-- A conversation's plan, folded to its title: the `current` one floats over the transcript, a `draft` sits in the composer's dock. -->
<script lang="ts">
	import { create_disclosure, create_dismiss, disclosure_slide } from '@norbital-ai/ui/behaviors';
	import { Button, Icon, ReadonlyMarkdown } from '@norbital-ai/ui';
	import type { AgentConversation } from '../../protocol/wire.ts';
	import Chevron from './Chevron.svelte';
	import IconButton from './IconButton.svelte';

	let { plan, place, starting, empty, running, on_revise, on_execute, on_discard, t }: {
		plan: NonNullable<AgentConversation['plan']>;
		place: 'current' | 'draft';
		starting: boolean;
		empty: boolean;
		running: boolean;
		on_revise: () => void;
		on_execute: () => void;
		on_discard: () => void;
		t: (key: string) => string;
	} = $props();
	const expanded = create_disclosure();
	const dismiss = create_dismiss({
		open: () => place === 'current' && expanded.open,
		escape: true,
		outside: true,
		on_dismiss: () => expanded.hide()
	});
	const verified = $derived(plan.status === 'verified');
	/** Its first heading, else its first line. */
	const title = $derived.by(() => {
		const lines = plan.body.split('\n').map((line) => line.trim());
		const line = lines.find((one) => /^#{1,3}\s+\S/.test(one)) ?? lines.find((one) => one !== '');
		return line?.replace(/^#+\s*/, '').trim();
	});
	const leave = (then: () => void) => () => {
		expanded.hide();
		then();
	};
</script>

{#snippet revision(name?: string)}
	<span
		class="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-tiny text-muted-foreground tabular-nums"
		title={name}>r{plan.revision}</span
	>
{/snippet}

{#if place === 'current'}
	<!-- Floating current plan pill anchored over the transcript top: 0px layout shift on open/close. -->
	<div
		class="pointer-events-none absolute inset-x-0 top-2.5 z-20 mx-auto w-full agent-column px-4"
		data-now-strip
	>
		<div
			{@attach dismiss.surface}
			class="pointer-events-auto overflow-hidden rounded-xl border border-border bg-popover/95 shadow-deep backdrop-blur"
			data-plan={plan.status}
		>
			<button
				{...expanded.trigger_attrs()}
				class="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
			>
				<Icon
					name={verified ? 'lucide:circle-check' : 'lucide:notebook-pen'}
					class="size-3.5 shrink-0 {verified ? 'text-success' : 'text-brand-text'}"
				/>
				<span class="min-w-0 flex-1 truncate font-medium text-foreground">{title || t('Plan')}</span>
				{@render revision()}
				<span class="shrink-0 text-muted-foreground"
					>{verified ? t('Verified') : t('Executing')}</span
				>
				<Chevron open={expanded.open} class="size-3.5 text-muted-foreground" />
			</button>
			{#if expanded.open}
				<div
					transition:disclosure_slide
					id={expanded.content_attrs().id}
					class="max-h-[50dvh] overflow-auto border-t border-border px-3 py-2.5 text-xs"
				>
					<ReadonlyMarkdown value={plan.body} />
					<div class="mt-2.5 flex justify-end gap-1 border-t border-border/70 pt-2">
						{#if !verified}<Button
								variant="ghost"
								class="h-7 px-2 text-xs"
								disabled={!empty}
								onclick={leave(on_revise)}>{t('Revise plan')}</Button
							>{/if}
						<Button variant="ghost" class="h-7 px-2 text-xs" onclick={leave(on_discard)}
							>{t('Delete plan')}</Button
						>
					</div>
				</div>
			{/if}
		</div>
	</div>
{:else}
	<!-- Draft plan inside the floating composer dock: flat hairline surface, zero card-in-card. -->
	<section
		class="min-w-0 text-xs"
		aria-label={t('Draft plan')}
		aria-busy={starting}
		data-draft-plan
	>
		<div class="flex items-center gap-1.5 px-2.5 py-1.5">
			<button
				{...expanded.trigger_attrs()}
				class="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-left hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
			>
				<Icon name="lucide:notebook-pen" class="size-3.5 shrink-0 text-brand-text" />
				<span class="truncate font-medium text-foreground">{title || t('Draft plan')}</span>
				<Chevron open={expanded.open} class="size-3.5 text-muted-foreground" />
			</button>
			{@render revision(`${t('Revision')} ${plan.revision}`)}
			<IconButton
				class="size-6 shrink-0"
				label={t('Delete plan')}
				title={t('Delete plan and return to Agent mode')}
				icon="lucide:trash-2"
				disabled={starting}
				onclick={on_discard}
			/>
			<Button
				class="h-6 shrink-0 px-2 text-xs"
				aria-label={starting ? t('Starting…') : t('Execute plan')}
				disabled={starting || running || !empty}
				onclick={on_execute}
				data-execute-plan
			>
				<Icon
					name={starting ? 'lucide:loader-circle' : 'lucide:play'}
					class="size-3 {starting ? 'animate-spin motion-reduce:animate-none' : ''}"
				/>
				<span aria-live="polite">{starting ? t('Starting…') : t('Execute')}</span>
			</Button>
		</div>
		{#if expanded.open}
			<div
				transition:disclosure_slide
				id={expanded.content_attrs().id}
				class="max-h-[28dvh] overflow-auto border-t border-border/70 px-3 py-2 text-xs leading-relaxed"
			>
				<ReadonlyMarkdown value={plan.body} />
			</div>
		{/if}
	</section>
{/if}

<style>
	.agent-column {
		max-width: var(--agent-column-width);
	}
</style>
