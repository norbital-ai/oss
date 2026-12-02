<script lang="ts">
	import { create_disclosure, create_dismiss, disclosure_slide } from '@norbital-ai/ui/behaviors';
	import { Button, Icon, ReadonlyMarkdown } from '@norbital-ai/ui';
	import type { AgentConversation } from '../../protocol/wire.ts';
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
	const planState = (p: NonNullable<AgentConversation['plan']>) =>
		p.status === 'draft' ? t('Planning') : p.status === 'active' ? t('Executing') : t('Verified');
	const planTitle = (body: string) =>
		(
			body.split('\n').find((l) => /^#{1,3}\s+\S/.test(l.trim())) ??
			body.split('\n').find((l) => l.trim() !== '') ??
			''
		)
			.replace(/^#+\s*/, '')
			.trim();
</script>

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
					name={plan.status === 'verified' ? 'lucide:circle-check' : 'lucide:notebook-pen'}
					class="size-3.5 shrink-0 {plan.status === 'verified' ? 'text-success' : 'text-brand-text'}"
				/>
				<span class="min-w-0 flex-1 truncate font-medium text-foreground"
					>{planTitle(plan.body) || t('Plan')}</span
				>
				<span class="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-tiny text-muted-foreground tabular-nums"
					>r{plan.revision}</span
				>
				<span class="shrink-0 text-muted-foreground">{planState(plan)}</span>
				<Icon
					name="lucide:chevron-right"
					class="size-3.5 shrink-0 text-muted-foreground transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none {expanded.open
						? 'rotate-90'
						: ''}"
				/>
			</button>
			{#if expanded.open}
				<div
					transition:disclosure_slide
					id={expanded.content_attrs().id}
					class="max-h-[50dvh] overflow-auto border-t border-border px-3 py-2.5 text-xs"
				>
					<ReadonlyMarkdown value={plan.body} />
					<div class="mt-2.5 flex justify-end gap-1 border-t border-border/70 pt-2">
						{#if plan.status === 'active'}<Button
								variant="ghost"
								class="h-7 px-2 text-xs"
								disabled={!empty}
								onclick={() => {
									expanded.hide();
									on_revise();
								}}>{t('Revise plan')}</Button
							>{/if}
						<Button
							variant="ghost"
							class="h-7 px-2 text-xs"
							onclick={() => {
								expanded.hide();
								on_discard();
							}}
						>
							{t('Delete plan')}
						</Button>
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
				<span class="truncate font-medium text-foreground"
					>{planTitle(plan.body) || t('Draft plan')}</span
				>
				<Icon
					name="lucide:chevron-right"
					class="size-3.5 shrink-0 text-muted-foreground transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none {expanded.open
						? 'rotate-90'
						: ''}"
				/>
			</button>
			<span
				class="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-tiny text-muted-foreground tabular-nums"
				title={`${t('Revision')} ${plan.revision}`}>r{plan.revision}</span
			>
			<Button
				size="icon"
				variant="ghost"
				class="size-6 shrink-0"
				aria-label={t('Delete plan')}
				title={t('Delete plan and return to Agent mode')}
				disabled={starting}
				onclick={on_discard}
			>
				<Icon name="lucide:trash-2" class="size-3.5" />
			</Button>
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
