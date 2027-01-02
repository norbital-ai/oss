<!--
@component
The right-hand interactive accent tab a list row or card carries while an open approval request (`$approval`) or an
auto-saved local draft (`$draft` / `draft`) applies to the record. Appears as a crisp 4px overlay rail at rest and
reveals a top-layer portaled interactive tab on hover (with sticky linger delay), keyboard focus, or tap without adding
any extra table column or clipping behind sticky edges.
-->
<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	import { fuselage_of } from '../client/context.js';
	import { portal } from '../behaviors/index.js';
	import { format } from '../kinds/kind.js';
	import Icon from '../primitives/icon/iconify.svelte';
	import { coarsePointer, noHover } from '../primitives/utils.js';
	import { msg } from '../text/messages.js';
	import { approvalOf, approvalText } from './row.js';
	import {
		draftMetaOf,
		resolveRowAccentState,
		type LocalDraftMeta,
		type RowAccentState
	} from '../form/local-drafts.kernel.js';

	/** How long the revealed overlay tab lingers after pointer leave so users can smoothly inspect or click actions. */
	const HOVER_STICK_MS = 650;

	let {
		ctx,
		row,
		draft = null,
		on_open,
		on_discard
	}: {
		/** The page context the state label and tooltip words come from. */
		ctx: UiContext;
		/** The row or card as read, including host `$approval` or synthetic `$draft`. */
		row: unknown;
		/** Optional auto-saved local draft metadata for an existing record row. */
		draft?: LocalDraftMeta | null;
		/** Optional handler fired when tapping the revealed draft tab body. */
		on_open?: (() => void) | undefined;
		/** Optional handler fired when discarding a local create or edit draft from the revealed tab. */
		on_discard?: (() => void) | undefined;
	} = $props();

	const fuselage = $derived(fuselage_of(ctx));
	const approval = $derived(approvalOf(row));
	const effectiveDraft = $derived(draft ?? draftMetaOf(row));
	const accent = $derived<RowAccentState | null>(resolveRowAccentState(approval, effectiveDraft));
	const canDiscard = $derived(
		on_discard !== undefined &&
			(accent === 'draft_create' || accent === 'draft_edit' || accent === 'changes_requested_draft')
	);

	let pinned = $state(false);
	let hovered = $state(false);
	let focused = $state(false);
	let rootEl = $state.raw<HTMLButtonElement | null>(null);
	let pillEl = $state.raw<HTMLDivElement | null>(null);
	let anchor = $state.raw<{ readonly top: number; readonly right: number } | null>(null);
	let leaveTimer: ReturnType<typeof setTimeout> | null = null;
	const touchSurface = $derived(coarsePointer.current || noHover.current);
	const revealed = $derived(pinned || hovered || focused);

	function cancelLeave(): void {
		if (leaveTimer !== null) {
			clearTimeout(leaveTimer);
			leaveTimer = null;
		}
	}

	function enterHover(): void {
		cancelLeave();
		hovered = true;
		measureAnchor();
	}

	function scheduleLeave(): void {
		cancelLeave();
		leaveTimer = setTimeout(() => {
			hovered = false;
			leaveTimer = null;
		}, HOVER_STICK_MS);
	}

	function measureAnchor(): void {
		if (rootEl === null || typeof window === 'undefined') {
			anchor = null;
			return;
		}
		const rect = rootEl.getBoundingClientRect();
		anchor = {
			top: rect.top + rect.height / 2,
			right: Math.max(0, window.innerWidth - rect.right)
		};
	}

	const shortLabel = $derived.by(() => {
		if (accent === null) return '';
		switch (accent) {
			case 'pending_delete':
				return msg(fuselage, 'table.pendingDelete');
			case 'pending_approval':
				return approval !== null && approval.steps.length > 1
					? msg(fuselage, 'accent.pendingApprovalStep', {
							k: approval.step + 1,
							n: approval.steps.length
						})
					: msg(fuselage, 'accent.pendingApproval');
			case 'changes_requested_draft':
				return msg(fuselage, 'draft.changesWithDraft');
			case 'changes_requested':
				return msg(fuselage, 'approval.status.ChangesRequested');
			case 'draft_create':
				return msg(fuselage, 'draft.local');
			case 'draft_edit':
				return msg(fuselage, 'draft.edit');
		}
	});

	const detailText = $derived.by(() => {
		if (accent === null) return '';
		const formattedWhen =
			effectiveDraft !== null
				? format({ kind: 'instant' }, effectiveDraft.saved_at, {
						locale: fuselage.locale,
						zone: ctx.ui.kinds.zone
					})
				: '';
		switch (accent) {
			case 'pending_delete':
			case 'pending_approval':
			case 'changes_requested':
				return approval === null ? shortLabel : approvalText(fuselage, approval);
			case 'changes_requested_draft':
				return [
					approval === null ? '' : approvalText(fuselage, approval),
					msg(fuselage, 'draft.editSavedAt', { when: formattedWhen })
				]
					.filter(Boolean)
					.join(' · ');
			case 'draft_create':
				return msg(fuselage, 'draft.savedAt', { when: formattedWhen });
			case 'draft_edit':
				return msg(fuselage, 'draft.editSavedAt', { when: formattedWhen });
		}
	});

	const iconName = $derived.by(() => {
		switch (accent) {
			case 'pending_delete':
				return 'lucide:trash-2';
			case 'pending_approval':
				return 'lucide:clock-3';
			case 'changes_requested_draft':
				return 'lucide:message-square-diff';
			case 'changes_requested':
				return 'lucide:rotate-ccw';
			case 'draft_create':
				return 'lucide:file-pen-line';
			case 'draft_edit':
				return 'lucide:pencil-line';
			default:
				return '';
		}
	});

	const railClass = $derived.by(() => {
		switch (accent) {
			case 'pending_delete':
				return 'bg-destructive';
			case 'pending_approval':
				return 'bg-warning';
			case 'changes_requested_draft':
			case 'changes_requested':
				return 'bg-primary';
			case 'draft_create':
				return 'bg-info';
			case 'draft_edit':
				return 'bg-info/80';
			default:
				return '';
		}
	});

	const tabClass = $derived.by(() => {
		switch (accent) {
			case 'pending_delete':
				return 'bg-destructive text-destructive-foreground';
			case 'pending_approval':
				return 'bg-warning text-warning-foreground';
			case 'changes_requested_draft':
				return 'bg-primary text-primary-foreground ring-1 ring-inset ring-info/70';
			case 'changes_requested':
				return 'bg-primary text-primary-foreground';
			case 'draft_create':
				return 'bg-info text-info-foreground';
			case 'draft_edit':
				return 'border border-r-0 border-dashed border-tone-info-border bg-tone-info-bg text-tone-info-text';
			default:
				return '';
		}
	});

	$effect(() => () => cancelLeave());

	$effect(() => {
		if (!revealed || typeof window === 'undefined') {
			anchor = null;
			return;
		}
		measureAnchor();
		const dismissOnScroll = () => {
			cancelLeave();
			hovered = false;
			pinned = false;
		};
		window.addEventListener('scroll', dismissOnScroll, true);
		window.addEventListener('resize', measureAnchor);
		return () => {
			window.removeEventListener('scroll', dismissOnScroll, true);
			window.removeEventListener('resize', measureAnchor);
		};
	});

	$effect(() => {
		if (!pinned || typeof window === 'undefined') return;
		const onDown = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Node)) return;
			if (rootEl?.contains(target) || pillEl?.contains(target)) return;
			pinned = false;
		};
		window.addEventListener('pointerdown', onDown, true);
		return () => window.removeEventListener('pointerdown', onDown, true);
	});
</script>

{#if accent !== null}
	<button
		bind:this={rootEl}
		type="button"
		class={[
			'group/accent pointer-events-auto absolute flex cursor-pointer items-center outline-none [--hit-target:0px]',
			touchSurface
				? 'hit-expand top-1.5 right-1.5 size-5 justify-center rounded-full bg-card/90 shadow-xs ring-1 ring-border/60 active:scale-95'
				: 'inset-y-0 right-0 w-2.5 justify-end',
			revealed ? 'z-[20]' : 'z-[5]'
		]}
		aria-label={detailText}
		aria-expanded={revealed}
		title={detailText}
		data-approval={approval?.status}
		data-record-accent={accent}
		onmouseenter={touchSurface ? undefined : enterHover}
		onmouseleave={touchSurface ? undefined : scheduleLeave}
		onfocus={() => {
			cancelLeave();
			focused = true;
			measureAnchor();
		}}
		onblur={(e) => {
			const next = e.relatedTarget;
			if (next instanceof Node && pillEl?.contains(next)) return;
			focused = false;
		}}
		onclick={(e) => {
			e.stopPropagation();
			cancelLeave();
			pinned = !pinned;
			if (pinned) measureAnchor();
		}}
		onkeydown={(e) => {
			if (e.key === 'Escape' && (pinned || hovered)) {
				e.stopPropagation();
				cancelLeave();
				pinned = false;
				hovered = false;
			}
		}}
	>
		{#if touchSurface}
			<span
				class={[
					'pointer-events-none size-2 rounded-full transition-opacity duration-150 motion-reduce:transition-none',
					railClass,
					revealed && 'opacity-0'
				]}
				aria-hidden="true"
			></span>
		{:else}
			<span
				class={[
					'pointer-events-none absolute inset-y-0 right-0 w-1 rounded-r-sm transition-opacity duration-150 motion-reduce:transition-none',
					railClass,
					revealed && 'opacity-0'
				]}
				aria-hidden="true"
			></span>
		{/if}
	</button>
	{#if revealed && anchor !== null}
		<div {@attach portal()} class="contents">
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div
				bind:this={pillEl}
				class={[
					'pointer-events-auto fixed z-50 flex h-7 max-w-[calc(100vw-1rem)] -translate-y-1/2 items-center gap-1 rounded-l-md px-2 text-[11px] leading-none font-medium whitespace-nowrap shadow-md',
					tabClass
				]}
				style:top="{anchor.top}px"
				style:right="{anchor.right}px"
				data-accent-tab
				data-record-accent-pill={accent}
				title={detailText}
				onmouseenter={enterHover}
				onmouseleave={scheduleLeave}
			>
				{#if on_open !== undefined}
					<button
						type="button"
						class="inline-flex min-w-0 cursor-pointer items-center gap-1 bg-transparent text-inherit outline-none [--hit-target:0px] focus-visible:underline"
						onclick={(e) => {
							e.stopPropagation();
							cancelLeave();
							pinned = false;
							hovered = false;
							on_open();
						}}
					>
						<Icon icon={iconName} class="size-3 shrink-0" />
						<span class="truncate">{shortLabel}</span>
					</button>
				{:else}
					<Icon icon={iconName} class="size-3 shrink-0" />
					<span class="truncate">{shortLabel}</span>
				{/if}
				{#if canDiscard}
					<button
						type="button"
						class="hit-expand ml-0.5 -mr-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm opacity-80 transition-opacity [--hit-target:0px] hover:bg-black/15 hover:opacity-100 active:scale-95 focus-visible:ring-1 focus-visible:ring-current focus-visible:outline-none dark:hover:bg-white/15"
						aria-label={msg(fuselage, 'draft.discard')}
						title={msg(fuselage, 'draft.discard')}
						data-accent-discard
						onclick={(e) => {
							e.stopPropagation();
							cancelLeave();
							pinned = false;
							hovered = false;
							on_discard?.();
						}}
					>
						<Icon icon="lucide:trash-2" class="size-3 shrink-0" />
					</button>
				{/if}
			</div>
		</div>
	{/if}
{/if}
