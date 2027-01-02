<!--
@component
The page's toasts, above a record sheet’s actions, otherwise at the bottom. Mount one, in the shell.
-->
<script lang="ts">
	import type { Attachment } from 'svelte/attachments';
	import { bind_drag, create_velocity_tracker } from '../behaviors/index.js';
	import ReadonlyMarkdown from '../editors/readonly-markdown.svelte';
	import Icon from '../primitives/icon/iconify.svelte';
	import { watchKeyboard } from '../primitives/sheet/keyboard.js';
	import { cn, ui_text } from '../primitives/utils.js';
	import { dismiss, pause, resume, toasts, type ToastTone } from './toast.svelte.js';

	const TOAST_MD_CLASS =
		'text-muted-foreground mt-0.5 max-h-48 overflow-y-auto text-xs leading-relaxed [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_h1]:my-1 [&_h1]:text-xs [&_h1]:font-semibold [&_h2]:my-1 [&_h2]:text-xs [&_h2]:font-semibold [&_h3]:my-1 [&_h3]:text-xs [&_h3]:font-semibold [&_h4]:my-1 [&_h4]:text-xs [&_h4]:font-semibold [&_p]:my-1 [&_ul]:my-1 [&_ul]:pl-4 [&_ol]:my-1 [&_ol]:pl-4 [&_li]:my-0.5 [&_table]:my-1.5 [&_table]:rounded [&_table]:border [&_table]:border-border/70 [&_table]:text-[11px] [&_table]:leading-4 [&_thead]:bg-muted/60 [&_th]:px-1.5 [&_th]:py-1 [&_th]:font-medium [&_th]:text-muted-foreground [&_th]:whitespace-nowrap [&_td]:px-1.5 [&_td]:py-1 [&_td]:align-top [&_tr]:border-b [&_tr]:border-border/50 [&_tbody_tr:last-child]:border-b-0 [&_:not(pre)>code]:inline-block [&_:not(pre)>code]:rounded-full [&_:not(pre)>code]:border [&_:not(pre)>code]:border-border [&_:not(pre)>code]:bg-muted [&_:not(pre)>code]:px-1.5 [&_:not(pre)>code]:py-0 [&_:not(pre)>code]:font-sans [&_:not(pre)>code]:text-[10px] [&_:not(pre)>code]:leading-4 [&_:not(pre)>code]:font-medium [&_:not(pre)>code]:text-foreground [&_a]:break-all [&_a]:text-primary [&_a]:underline [&_a]:underline-offset-2';

	function onDescriptionClick(event: MouseEvent): void {
		const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
		if (!(anchor instanceof HTMLAnchorElement)) return;
		const href = anchor.getAttribute('href');
		if (!href || href === '#') return;
		try {
			const parsed = new URL(href, location.origin);
			if (parsed.origin !== location.origin) {
				event.preventDefault();
				window.open(parsed.href, '_blank', 'noopener,noreferrer');
			}
		} catch {
			// fuselage-check:allow empty-catch -- malformed URL falls through to default browser link handling
		}
	}

	const t = ui_text();
	$effect(() => {
		if (toasts.length > 0) watchKeyboard();
	});

	/** Horizontal (or downward when non-scrollable) swipe-to-dismiss gesture for touch and pointer users. */
	function swipeToDismiss(id: number, horizontalOnly: boolean): Attachment<HTMLElement> {
		return (el) => {
			const velocityX = create_velocity_tracker();
			const velocityY = create_velocity_tracker();
			let axis: 'x' | 'y' | null = null;
			let lastDx = 0;
			let lastDy = 0;

			const reset = () => {
				el.style.transition = '';
				el.style.transform = '';
				el.style.opacity = '';
			};

			const drag = bind_drag({
				threshold: 6,
				...(horizontalOnly ? { axis: 'x' as const, touch_action: 'pan-y' } : {}),
				on_start: (e) => {
					if (e.target instanceof Element && e.target.closest('button, a')) return false;
					axis = horizontalOnly ? 'x' : null;
					lastDx = 0;
					lastDy = 0;
					velocityX.reset();
					velocityY.reset();
					velocityX.add(e.clientX, e.timeStamp);
					velocityY.add(e.clientY, e.timeStamp);
					pause(id);
					return true;
				},
				on_move: ({ dx, dy, x, y, event }) => {
					if (axis === null) {
						if (Math.abs(dx) >= Math.abs(dy)) axis = 'x';
						else if (dy > 0) axis = 'y';
						else return;
					}
					el.style.transition = 'none';
					if (axis === 'x') {
						lastDx = dx;
						velocityX.add(x, event.timeStamp);
						const width = Math.max(el.offsetWidth, 240);
						const progress = Math.min(1, Math.abs(dx) / width);
						el.style.transform = `translate3d(${Math.round(dx)}px, 0, 0)`;
						el.style.opacity = String(Math.max(0.15, 1 - progress * 0.85));
					} else {
						const clampedY = Math.max(0, dy);
						lastDy = clampedY;
						velocityY.add(y, event.timeStamp);
						const height = Math.max(el.offsetHeight, 56);
						const progress = Math.min(1, clampedY / (height * 1.5));
						el.style.transform = `translate3d(0, ${Math.round(clampedY)}px, 0)`;
						el.style.opacity = String(Math.max(0.15, 1 - progress * 0.85));
					}
				},
				on_end: (_e, canceled) => {
					if (canceled || axis === null) {
						reset();
						resume(id);
						return;
					}
					const width = Math.max(el.offsetWidth, 240);
					const vx = velocityX.velocity();
					const vy = velocityY.velocity();
					const dismissX = axis === 'x' && (Math.abs(lastDx) > width * 0.35 || Math.abs(vx) > 0.45);
					const dismissY = axis === 'y' && (lastDy > 44 || vy > 0.45);
					if (dismissX || dismissY) {
						dismiss(id);
						return;
					}
					reset();
					resume(id);
				}
			});

			return drag(el);
		};
	}
	const ICON: { readonly [k in ToastTone]: string | null } = {
		default: null,
		success: 'lucide:circle-check',
		info: 'lucide:info',
		warning: 'lucide:triangle-alert',
		error: 'lucide:circle-x'
	};
	const TONE: { readonly [k in ToastTone]: string } = {
		default: 'border-border bg-popover text-popover-foreground',
		success: 'border-success/30 bg-popover text-success',
		info: 'border-info/30 bg-popover text-info',
		warning: 'border-tone-warning-border bg-popover text-tone-warning-text',
		error: 'border-destructive/30 bg-popover text-destructive'
	};
</script>

<section
	aria-label={t('notifications')}
	class="pointer-events-none fixed inset-x-0 bottom-[var(--keyboard-inset,0px)] z-[60] flex flex-col items-center gap-2 px-4 pb-[calc(0.75rem+var(--safe-bottom,env(safe-area-inset-bottom,0px)))] sm:inset-x-auto sm:right-0 sm:items-end sm:pr-6 sm:pb-[calc(1.5rem+var(--safe-bottom,0px))]"
	data-toaster
>
	<ol
		class="flex w-full max-w-sm flex-col gap-2 sm:max-w-md"
		aria-live="polite"
		onpointerenter={() => pause()}
		onpointerleave={() => resume()}
		onfocusin={() => pause()}
		onfocusout={() => resume()}
	>
		{#each toasts as item (item.id)}
			{@const icon = ICON[item.tone]}
			<li
				role={item.tone === 'error' ? 'alert' : 'status'}
				data-toast={item.tone}
				{@attach swipeToDismiss(item.id, Boolean(item.description))}
				class={cn(
					'toast pointer-events-auto flex w-full items-start gap-2.5 rounded-md border px-3.5 py-3 text-sm shadow-deep',
					!item.description && 'touch-none',
					TONE[item.tone]
				)}
			>
				{#if icon}<Icon {icon} class="mt-0.5 size-4 shrink-0" aria-hidden="true" />{/if}
				<div class="min-w-0 flex-1">
					<p class="max-h-32 overflow-y-auto font-medium break-words">{item.text}</p>
					<!-- a report keeps its lines, renders Markdown cleanly, and scrolls inside the toast -->
					{#if item.description}
						<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
						<div onclick={onDescriptionClick}>
							<ReadonlyMarkdown
								value={item.description}
								breaks
								class={TOAST_MD_CLASS}
								data-toast-description
							/>
						</div>
					{/if}
					{#if item.action}
						<button
							type="button"
							onclick={() => {
								item.action?.on_click();
								dismiss(item.id);
							}}
							class="text-foreground mt-1.5 inline-flex max-w-full items-center rounded-sm border border-border-control bg-surface-card px-2 py-0.5 text-xs font-medium hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
						>
							<span class="truncate">{item.action.label}</span>
						</button>
					{/if}
				</div>
				<button
					type="button"
					aria-label={t('close')}
					onclick={() => dismiss(item.id)}
					class="hit-expand text-muted-foreground hover:text-foreground active:bg-accent focus-visible:ring-ring/40 -mr-1 grid size-6 shrink-0 place-items-center rounded-sm [--hit-target:0px] focus-visible:ring-2 focus-visible:outline-none"
				>
					<Icon icon="lucide:x" class="size-3.5" aria-hidden="true" />
				</button>
			</li>
		{/each}
	</ol>
</section>

<style>
	/* Move toasts to the top whenever a sheet footer/record footer is open so notifications never
	   cover bottom actions — and on phones whenever ANY sheet, navigation drawer, or bottom dialog
	   is open so toasts never cover drawer links or sheet controls. */
	:global(body:has([data-sheet-top] :is([data-record-foot], [data-sheet-footer]))) [data-toaster] {
		--toast-enter-y: -6px;
		top: max(0.5rem, env(safe-area-inset-top, 0px));
		bottom: auto;
		padding-bottom: 0;
	}
	:global(body:has([data-sheet-top] :is([data-record-foot], [data-sheet-footer])))
		[data-toaster]
		.toast {
		transform-origin: top center;
	}
	@media (max-width: 47.999rem) {
		:global(body:has(:is([data-sheet-top], [data-slot='dialog-content']))) [data-toaster] {
			--toast-enter-y: -6px;
			top: max(0.5rem, env(safe-area-inset-top, 0px));
			bottom: auto;
			padding-bottom: 0;
		}
		:global(body:has(:is([data-sheet-top], [data-slot='dialog-content']))) [data-toaster] .toast {
			transform-origin: top center;
		}
	}
	.toast {
		transform-origin: bottom center;
		opacity: 1;
		transform: translate3d(0, 0, 0) scale(1);
		transition:
			opacity var(--motion-base, 180ms) var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
			transform var(--motion-base, 180ms) var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1));
	}
	@starting-style {
		.toast {
			opacity: 0;
			transform: translate3d(0, var(--toast-enter-y, 6px), 0) scale(0.97);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.toast {
			transition: none;
		}
	}
</style>
