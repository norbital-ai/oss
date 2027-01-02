<!--
@component
A vertical timeline for chronological series: approval logs, revision history, dated contracts/facts, change logs,
and activity streams. Each entry is an icon node on a shared rail with a header line and optional expandable or
always-visible content below.
-->
<script lang="ts" generics="T extends TimelineEntry = TimelineEntry">
	import type { Snippet } from 'svelte';
	import {
		create_roving_focus,
		disclosure_slide,
		register_shortcut_scope
	} from '../behaviors/index.js';
	import Badge from '../primitives/badge/badge.svelte';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import Icon from '../primitives/icon/icon-wrapper.svelte';
	import { ui_text } from '../primitives/utils.js';
	import { virtual_list } from '../primitives/virtual/virtual.svelte.js';
	import { TIMELINE_ICON, type TimelineEntry, type TimelineTone } from './timeline.js';

	let {
		entries,
		label,
		item,
		trailing,
		empty
	}: {
		/** Newest or oldest first, as the owner orders them. */
		entries: readonly T[];
		/** The list's accessible name. */
		label?: string;
		/** Optional body rendered under an entry's header (shown only while `expanded` when disclosure is enabled). */
		item?: Snippet<[T]>;
		/** Optional trailing controls on the entry header row, outside its pick/toggle button. */
		trailing?: Snippet<[T]>;
		/** Shown when `entries` is empty. */
		empty?: Snippet;
	} = $props();

	const TONE_CLASS: Readonly<Record<TimelineTone, string>> = {
		default: 'text-muted-foreground',
		brand: 'border-brand text-brand',
		info: 'border-tone-info-border text-tone-info-text',
		success: 'border-tone-success-border text-tone-success-text',
		warning: 'border-tone-warning-border text-tone-warning-text',
		danger: 'border-tone-destructive-border text-tone-destructive-text'
	};

	const nodeClass = (e: TimelineEntry): string => {
		if (e.status === 'active') return 'border-brand text-brand';
		if (e.status === 'changes') return 'border-tone-warning-border text-tone-warning-text';
		if (e.status === 'future') return 'border-dashed text-muted-foreground';
		if (e.tone !== undefined) return TONE_CLASS[e.tone];
		return e.current ? 'border-brand text-brand' : 'text-muted-foreground';
	};
	type TimelineRow =
		| {
				readonly kind: 'group';
				readonly key: string;
				readonly label: string;
				readonly first: boolean;
		  }
		| {
				readonly kind: 'entry';
				readonly key: string;
				readonly entry: T;
				readonly index: number;
				readonly nextEntry: T | undefined;
				readonly hasNext: boolean;
		  };

	const grouped = $derived(entries.some((entry) => entry.group !== undefined));
	const rows = $derived.by<readonly TimelineRow[]>(() => {
		if (!grouped) {
			return entries.map((entry, index) => ({
				kind: 'entry',
				key: entry.key,
				entry,
				index,
				nextEntry: entries[index + 1],
				hasNext: index < entries.length - 1
			}));
		}
		const out: TimelineRow[] = [];
		let currentGroup: string | undefined;
		let groupRun = 0;
		for (const [index, entry] of entries.entries()) {
			const label = entry.group;
			if (label !== undefined && label !== currentGroup) {
				out.push({
					kind: 'group',
					key: `group:${groupRun}:${label}`,
					label,
					first: out.length === 0
				});
				currentGroup = label;
				groupRun++;
			}
			out.push({
				kind: 'entry',
				key: entry.key,
				entry,
				index,
				nextEntry: entries[index + 1],
				hasNext: index < entries.length - 1
			});
		}
		return out;
	});

	const win = virtual_list({
		count: () => rows.length,
		key: (i) => rows[i]?.key ?? String(i),
		estimate: 56,
		threshold: 40,
		overscan: 8
	});

	const visibleRows = $derived(win.slice(rows));
	const interactiveKeys = $derived(
		visibleRows.flatMap((row) =>
			row.kind === 'entry' && row.entry.interaction !== undefined ? [row.entry.key] : []
		)
	);
	const roving = create_roving_focus({
		items: () => interactiveKeys,
		orientation: 'vertical',
		loop: false
	});

	const t = ui_text();
	register_shortcut_scope(
		'timeline',
		() => t('timelineShortcuts'),
		() =>
			interactiveKeys.length === 0
				? []
				: [
						{ keys: 'j', label: t('timelineKeyNext') },
						{ keys: 'k', label: t('timelineKeyPrev') },
						{ keys: 'Home', label: t('timelineKeyFirst') },
						{ keys: 'End', label: t('timelineKeyLast') }
					]
	);

	function onTimelineKeydown(e: KeyboardEvent): void {
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		if (
			e.target instanceof Element &&
			e.target.closest('input, textarea, select, [contenteditable]')
		)
			return;
		if (interactiveKeys.length === 0) return;

		const inTimeline =
			e.currentTarget instanceof Element &&
			document.activeElement instanceof Node &&
			e.currentTarget.contains(document.activeElement) &&
			document.activeElement !== e.currentTarget;

		if (!inTimeline) {
			if (e.key === 'j' || e.key === 'ArrowDown' || e.key === 'Home') {
				const first = interactiveKeys[0];
				if (first !== undefined) {
					e.preventDefault();
					roving.focus(first);
				}
				return;
			}
			if (e.key === 'k' || e.key === 'ArrowUp' || e.key === 'End') {
				const last = interactiveKeys.at(-1);
				if (last !== undefined) {
					e.preventDefault();
					roving.focus(last);
				}
				return;
			}
			return;
		}

		if (e.key === 'j') {
			e.preventDefault();
			roving.next();
			return;
		}
		if (e.key === 'k') {
			e.preventDefault();
			roving.prev();
			return;
		}
		roving.root_attrs().onkeydown(e);
	}
</script>

{#if entries.length === 0}
	{#if empty}{@render empty()}{/if}
{:else}
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<ol
		class="flex flex-col"
		aria-label={label}
		data-timeline
		data-timeline-grouped={grouped || undefined}
		onkeydown={onTimelineKeydown}
	>
		{#if win.on}
			<li
				aria-hidden="true"
				class="shrink-0"
				{@attach win.anchor}
				style:height="{win.before}px"
			></li>
		{/if}
		{#each visibleRows as row (row.key)}
			{#if row.kind === 'group'}
				<li
					class={['relative flex items-center gap-2.5 pb-2', !row.first && 'pt-3']}
					data-timeline-group={row.label}
					{@attach win.measure(row.key)}
				>
					{#if !row.first}<span
							aria-hidden="true"
							class="bg-border absolute top-0 left-2.5 h-3 w-px"
						></span>{/if}
					<span aria-hidden="true" class="bg-border absolute top-5 bottom-0 left-2.5 w-px"></span>
					<span class="relative grid size-5 shrink-0 place-items-center" aria-hidden="true">
						<span class="bg-background border-border size-2 rounded-full border-2"></span>
					</span>
					<span
						class="min-w-0 truncate text-xs font-semibold text-muted-foreground"
						data-group-label>{row.label}</span
					>
				</li>
			{:else}
				{@const e = row.entry}
				{@const future =
					e.status === 'future' ||
					row.nextEntry?.status === 'future' ||
					row.nextEntry?.status === 'active'}
				{@const expand = e.interaction?.kind === 'expand' ? e.interaction : null}
				{@const pick = e.interaction?.kind === 'pick' ? e.interaction : null}
				{@const showItem = item !== undefined && (expand === null || expand.expanded)}
				<li
					class={['relative flex flex-col pb-3 last:pb-0', e.status === 'future' && 'opacity-65']}
					data-timeline-entry
					data-action={e.action}
					data-status={e.status}
					data-tone={e.tone}
					{...e.data}
					{@attach win.measure(row.key)}
				>
					{#if row.hasNext}<span
							aria-hidden="true"
							class={[
								'absolute top-6 bottom-0 left-2.5 w-px',
								future ? 'border-border border-l border-dashed' : 'bg-border'
							]}
						></span>{/if}
					<div class="flex min-w-0 items-start gap-2">
						{#if expand !== null}
							<button
								type="button"
								aria-expanded={expand.expanded ? 'true' : 'false'}
								aria-current={e.current ? 'true' : undefined}
								data-toggle
								{...roving.item_attrs(e.key)}
								{@attach roving.item(e.key)}
								class="group/entry focus-visible:ring-ring/40 flex min-w-0 flex-1 items-start gap-2.5 rounded-md text-left focus-visible:ring-2 focus-visible:outline-none"
								onclick={expand.ontoggle}
							>
								{@render node(e, expand.expanded)}
								<span
									class="group-hover/entry:bg-muted -mx-1.5 -my-0.5 min-w-0 flex-1 rounded-md px-1.5 py-0.5"
								>
									{@render header(e)}
								</span>
							</button>
						{:else if pick !== null}
							<div class="flex min-w-0 flex-1 items-start gap-2.5">
								{@render node(e, null)}
								<button
									type="button"
									aria-current={e.current ? 'true' : undefined}
									data-pick
									{...roving.item_attrs(e.key)}
									{@attach roving.item(e.key)}
									class="hover:bg-muted focus-visible:ring-ring/40 -mx-1.5 -my-0.5 min-w-0 flex-1 rounded-md px-1.5 py-0.5 text-left focus-visible:ring-2 focus-visible:outline-none"
									onclick={pick.onpick}
								>
									{@render header(e)}
								</button>
							</div>
						{:else}
							<div class="flex min-w-0 flex-1 items-start gap-2.5">
								{@render node(e, null)}
								<div class="min-w-0 flex-1">{@render header(e)}</div>
							</div>
						{/if}
						{#if trailing}<div class="shrink-0">{@render trailing(e)}</div>{/if}
					</div>
					{#if showItem}
						<!-- Align body directly with the entry header (size-5 node + gap-2.5 = 1.875rem). -->
						<div
							transition:disclosure_slide
							class="mt-2 min-w-0 ps-[1.875rem] empty:hidden"
							data-timeline-body
						>
							{@render item(e)}
						</div>
					{/if}
				</li>
			{/if}
		{/each}
		{#if win.on && win.after > 0}
			<li aria-hidden="true" class="shrink-0" style:height="{win.after}px"></li>
		{/if}
	</ol>
{/if}

{#snippet nodeGlyph(e: T)}
	{#if e.status === 'active'}<span
			class="bg-brand/30 absolute inset-0 animate-ping rounded-full motion-reduce:animate-none"
			aria-hidden="true"
		></span><span class="bg-brand size-2 rounded-full" aria-hidden="true"></span>
	{:else if e.icon !== undefined}<Icon name={e.icon} class="size-3" />
	{:else}<Glyph name={TIMELINE_ICON[e.action ?? 'step']} class="size-3" />{/if}
{/snippet}

{#snippet node(e: T, expanded: boolean | null)}
	<span
		class={[
			'bg-background relative grid size-5 shrink-0 place-items-center rounded-full border',
			nodeClass(e)
		]}
		data-timeline-node
		data-icon-action={e.action}
	>
		{#if expanded !== null}
			<span
				class="grid place-items-center group-hover/entry:hidden group-focus-visible/entry:hidden [@media(hover:none)]:hidden"
				data-step-icon
			>
				{@render nodeGlyph(e)}
			</span>
			<Glyph
				name="right"
				class={expanded
					? 'hidden size-3.5 rotate-90 transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none group-hover/entry:block group-focus-visible/entry:block [@media(hover:none)]:block'
					: 'hidden size-3.5 transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none group-hover/entry:block group-focus-visible/entry:block [@media(hover:none)]:block'}
			/>
		{:else}
			{@render nodeGlyph(e)}
		{/if}
	</span>
{/snippet}

{#snippet header(e: T)}
	{@const parts = e.line ?? []}
	{#if e.title !== undefined}
		<span class="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-0.5">
			<span
				class="text-foreground line-clamp-2 min-w-0 text-sm font-medium wrap-anywhere"
				title={e.title.length > 80 ? e.title : undefined}
				data-title>{e.title}</span
			>
			{#if parts.length > 0}<span class="text-meta min-w-0 truncate" data-line
					>{parts.join(' · ')}</span
				>{/if}
			{#if e.mark}
				{#if e.mark.variant !== undefined}<Badge
						variant={e.mark.variant}
						class="max-w-full"
						data-mark><span class="truncate">{e.mark.text}</span></Badge
					>
				{:else}<span
						class={[
							'text-meta ml-auto min-w-0 truncate',
							e.mark.warn ? 'text-tone-warning-text' : 'text-brand-text'
						]}
						data-mark>{e.mark.text}</span
					>{/if}
			{/if}
		</span>
	{:else}
		<span class="text-meta flex min-h-5 items-center gap-2">
			<span class="min-w-0 flex-1 truncate" data-line>{parts.join(' · ')}</span>
			{#if e.mark}
				{#if e.mark.variant !== undefined}<Badge
						variant={e.mark.variant}
						class="max-w-1/2"
						data-mark><span class="truncate">{e.mark.text}</span></Badge
					>
				{:else}<span
						class={[
							'max-w-1/2 truncate',
							e.mark.warn ? 'text-tone-warning-text' : 'text-brand-text'
						]}
						data-mark>{e.mark.text}</span
					>{/if}
			{/if}
		</span>
	{/if}
	{#if e.quote}<span class="text-meta block whitespace-pre-wrap wrap-anywhere italic" data-reason
			>“{e.quote}”</span
		>{/if}
	{#each e.notes ?? [] as note (note.kind)}<span
			class={['text-meta block wrap-anywhere', note.warn && 'text-tone-warning-text']}
			data-note={note.kind}>{note.text}</span
		>{/each}
{/snippet}
