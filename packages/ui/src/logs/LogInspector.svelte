<!--
@component
Structured inspection pane for a single `LogViewerEntry`, displaying its badge, UTC timestamp, pivotable metadata fields, and copyable JSON payload.
-->
<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	import { create_clipboard } from '../behaviors/index.js';
	import { words_of } from '../client/context.js';
	import StructuredData from '../kinds/structured-data.svelte';
	import Icon from '../primitives/icon/iconify.svelte';
	import { cn, ui_text } from '../primitives/utils.js';
	import { msg } from '../text/messages.js';
	import { toast } from '../toast/toast.svelte.js';
	import {
		formatLogTime,
		tagOf,
		toneOf,
		type LogPivot,
		type LogTone,
		type LogViewerEntry
	} from './logs.js';

	let {
		ctx,
		entry,
		inline = false,
		can_prev = false,
		can_next = false,
		on_step,
		on_pivot,
		on_close
	}: {
		/** UI context supplying locale and formatting settings. */
		ctx: UiContext;
		/** Selected log entry to inspect. */
		entry: LogViewerEntry;
		/** Render inline below the row instead of as a docked side pane. */
		inline?: boolean;
		/** Whether a previous log entry exists for keyboard/button stepping. */
		can_prev?: boolean;
		/** Whether a next log entry exists for keyboard/button stepping. */
		can_next?: boolean;
		/** Step selection backward (`-1`) or forward (`1`). */
		on_step?: (delta: -1 | 1) => void;
		/** Pivot the parent viewer's filter bar to a clicked metadata key/value. */
		on_pivot?: (pivot: LogPivot) => void;
		/** Close the inspector pane. */
		on_close: () => void;
	} = $props();

	const t = ui_text();
	const words = $derived(words_of(ctx));
	const locale = $derived(ctx.ui.kinds.locale ?? 'en');
	const tone = $derived(toneOf(entry));
	const tag = $derived(tagOf(entry));
	const time = $derived(formatLogTime(entry.at, 'utc', locale));
	let copiedKey = $state<string | null>(null);
	const jsonText = $derived(
		entry.payload === undefined ? '' : JSON.stringify(entry.payload, null, 2)
	);
	const jsonClipboard = create_clipboard({ text: () => jsonText });
	const valueClipboard = create_clipboard({
		text: () => '',
		on_copy: (ok) => {
			if (!ok) {
				copiedKey = null;
				toast.error(msg(words, 'table.copyFailed'));
			}
		}
	});

	const TONE_BADGE: Record<LogTone, string> = {
		info: 'bg-muted text-muted-foreground',
		good: 'bg-tone-success-bg text-tone-success-text',
		warn: 'bg-tone-warning-bg text-tone-warning-text',
		error: 'bg-tone-destructive-bg text-tone-destructive-text'
	};

	function copyValue(key: string, value: string): void {
		copiedKey = key;
		void valueClipboard.copy(value);
	}
</script>

<aside
	aria-label={t('logInspector')}
	data-log-inspector
	class={cn(
		'flex min-h-0 flex-col bg-card text-xs',
		inline
			? 'border-b border-border bg-muted/25'
			: 'h-full w-[min(26rem,44%)] shrink-0 border-l border-border'
	)}
>
	<header
		class="flex min-h-8 pointer-coarse:min-h-9 shrink-0 items-center justify-between gap-2 border-b border-border px-2.5"
	>
		<div class="flex min-w-0 items-center gap-1.5">
			<span
				class={cn(
					'rounded px-1.5 py-0.5 font-mono text-micro font-medium uppercase',
					TONE_BADGE[tone]
				)}
			>
				{tag}
			</span>
			<span class="truncate font-mono text-micro text-muted-foreground" title={time.title}>
				{time.iso}
			</span>
		</div>
		<div class="flex shrink-0 items-center gap-0.5">
			{#if on_step !== undefined}
				<button
					type="button"
					class="hit-expand [--hit-target:0px] grid size-6 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground active:bg-accent disabled:opacity-35"
					disabled={!can_prev}
					aria-label={t('previous')}
					title={t('previous')}
					onclick={() => on_step(-1)}
				>
					<Icon icon="lucide:chevron-up" class="size-3.5" />
				</button>
				<button
					type="button"
					class="hit-expand [--hit-target:0px] grid size-6 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground active:bg-accent disabled:opacity-35"
					disabled={!can_next}
					aria-label={t('next')}
					title={t('next')}
					onclick={() => on_step(1)}
				>
					<Icon icon="lucide:chevron-down" class="size-3.5" />
				</button>
			{/if}
			<button
				type="button"
				class="hit-expand [--hit-target:0px] grid size-6 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground active:bg-accent"
				aria-label={t('close')}
				title={t('close')}
				data-log-inspector-close
				onclick={on_close}
			>
				<Icon icon="lucide:x" class="size-3.5" />
			</button>
		</div>
	</header>

	<div class={cn('flex min-h-0 flex-1 flex-col gap-3 p-3', !inline && 'overflow-y-auto')}>
		<div
			class="rounded-sm border border-border bg-surface-subtle p-2.5 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-foreground"
		>
			{entry.message}
		</div>

		{#if entry.actions !== undefined && entry.actions.length > 0}
			<div class="flex flex-wrap items-center gap-1.5" data-log-inspector-actions>
				{#each entry.actions as action, i (i)}
					{#if action.href !== undefined}
						<a
							href={action.href}
							class="inline-flex h-7 items-center gap-1.5 rounded-sm border border-border bg-card px-2 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover active:scale-[0.98] pointer-coarse:min-h-9"
						>
							{#if action.icon}<Icon
									icon={action.icon}
									class="size-3.5 text-muted-foreground"
								/>{/if}
							<span>{action.label}</span>
						</a>
					{:else}
						<button
							type="button"
							class="inline-flex h-7 items-center gap-1.5 rounded-sm border border-border bg-card px-2 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover active:scale-[0.98] pointer-coarse:min-h-9"
							onclick={action.on_click}
						>
							{#if action.icon}<Icon
									icon={action.icon}
									class="size-3.5 text-muted-foreground"
								/>{/if}
							<span>{action.label}</span>
						</button>
					{/if}
				{/each}
			</div>
		{/if}

		{#if entry.meta !== undefined && entry.meta.length > 0}
			<dl
				class="divide-y divide-border/70 rounded-sm border border-border bg-card"
				data-log-inspector-meta
			>
				{#each entry.meta as item (item.key)}
					<div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 px-2.5 py-1.5">
						<dt class="shrink-0 text-micro text-muted-foreground">{item.label}</dt>
						<dd class="flex min-w-0 max-w-full items-center gap-1">
							<span
								class={cn('truncate text-right text-xs text-foreground', item.mono && 'font-mono')}
								title={item.value}
							>
								{item.value}
							</span>
							{#if item.copy !== undefined || item.value !== ''}
								{@const copyTarget = item.copy ?? item.value}
								<button
									type="button"
									class="hit-expand [--hit-target:0px] grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground active:bg-accent"
									aria-label={t('copy')}
									title={copiedKey === item.key && valueClipboard.copied ? t('copied') : t('copy')}
									onclick={() => copyValue(item.key, copyTarget)}
								>
									<Icon
										icon={copiedKey === item.key && valueClipboard.copied
											? 'lucide:check'
											: 'lucide:copy'}
										class="size-3"
									/>
								</button>
							{/if}
							{#if item.pivot !== undefined && on_pivot !== undefined}
								{@const pivot = item.pivot}
								{@const filterLabel = t('logFilterBy').replace(
									'{field}',
									pivot.label ?? item.label
								)}
								<button
									type="button"
									class="hit-expand [--hit-target:0px] grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground active:bg-accent"
									aria-label={filterLabel}
									title={filterLabel}
									data-log-pivot={pivot.field}
									onclick={() => on_pivot(pivot)}
								>
									<Icon icon="lucide:list-filter" class="size-3" />
								</button>
							{/if}
						</dd>
					</div>
				{/each}
			</dl>
		{/if}

		{#if entry.payload !== undefined}
			<section class="flex flex-col gap-1.5" data-log-inspector-payload>
				<div class="flex items-center justify-between">
					<h4 class="text-micro font-medium text-muted-foreground">{t('logPayload')}</h4>
					<button
						type="button"
						class="hit-expand inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-micro text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground active:bg-accent"
						onclick={() => void jsonClipboard.copy()}
					>
						<Icon icon={jsonClipboard.copied ? 'lucide:check' : 'lucide:copy'} class="size-3" />
						<span>{jsonClipboard.copied ? t('copied') : t('logCopyJson')}</span>
					</button>
				</div>
				<div class="rounded-sm border border-border bg-surface-subtle p-2">
					<StructuredData
						{ctx}
						value={entry.payload}
						mode="view"
						name={t('logPayload')}
						frame={false}
					/>
				</div>
			</section>
		{/if}
	</div>
</aside>
