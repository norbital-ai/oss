<script lang="ts">
	import { flushSync, onDestroy, type Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import {
		bind_findable,
		disclosure_slide,
		motion_duration,
		watch
	} from '../../behaviors/index.js';
	import { DISCLOSURE_DURATION, DISCLOSURE_EASING } from '../../behaviors/motion.js';
	import { cn } from '../utils.js';
	import { get_accordion_item } from './context.js';

	let {
		class: className,
		children,
		reveal = 'unmount',
		...restProps
	}: HTMLAttributes<HTMLDivElement> & {
		/**
		 * `'unmount'` (default): removes closed body from DOM and slides open on expand.
		 * `'hidden-until-found'`: keeps closed body mounted with `hidden="until-found"` for Ctrl/Cmd+F reveal.
		 */
		reveal?: 'unmount' | 'hidden-until-found';
		/** Collapsible body content. */
		children?: Snippet;
	} = $props();

	const item = get_accordion_item();
	const open = $derived(item?.open ?? false);

	type MotionState =
		| { readonly phase: 'settled' }
		| { readonly phase: 'opening'; readonly cancel: () => void }
		| { readonly phase: 'closing'; readonly cancel: () => void };

	let body = $state<HTMLElement | null>(null);
	let motionState = $state<MotionState>({ phase: 'settled' });

	const cancelMotion = () => {
		if (motionState.phase !== 'settled') {
			const cancel = motionState.cancel;
			motionState = { phase: 'settled' };
			cancel();
		}
	};
	onDestroy(cancelMotion);

	function startSlide(target: HTMLElement, phase: 'opening' | 'closing') {
		cancelMotion();
		const duration = motion_duration(DISCLOSURE_DURATION);
		if (duration <= 0 || typeof target.animate !== 'function' || document.hidden) return;
		const opening = phase === 'opening';
		const full = opening ? target.scrollHeight : target.offsetHeight;
		if (full <= 0) return;
		target.dataset['disclosureMoving'] = '';
		const ends = [
			{ height: '0px', opacity: 0, overflow: 'clip' },
			{ height: `${full}px`, opacity: 1, overflow: 'clip' }
		];
		const animation = target.animate(opening ? ends : [...ends].reverse(), {
			duration,
			easing: DISCLOSURE_EASING
		});
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = () => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			delete target.dataset['disclosureMoving'];
			animation.cancel();
			if (motionState.phase === phase && motionState.cancel === finish) {
				motionState = { phase: 'settled' };
			}
		};
		motionState = { phase, cancel: finish };
		void animation.finished.then(finish, finish);
		timer = setTimeout(finish, duration + 40);
	}

	watch(
		() => open,
		(isOpen) => {
			if (reveal !== 'hidden-until-found') return;
			const target = body;
			if (target === null) return;
			if (isOpen) {
				target.removeAttribute('hidden');
				startSlide(target, 'opening');
			} else if (!target.hidden) {
				startSlide(target, 'closing');
			}
		},
		{ lazy: true }
	);
</script>

{#if reveal === 'hidden-until-found'}
	<div
		bind:this={body}
		id={item?.content_id}
		role="region"
		aria-labelledby={item?.trigger_id}
		data-slot="accordion-content"
		data-state={open ? 'open' : 'closed'}
		class={cn('overflow-clip text-sm', className)}
		{@attach bind_findable({
			open: () => open || motionState.phase === 'closing',
			findable: () => true,
			on_reveal: () => {
				if (!open) {
					cancelMotion();
					item?.toggle();
					flushSync();
				}
			}
		})}
		{...restProps}
	>
		<div class="pt-0 pb-4">
			{@render children?.()}
		</div>
	</div>
{:else if open}
	<div
		id={item?.content_id}
		role="region"
		aria-labelledby={item?.trigger_id}
		data-slot="accordion-content"
		data-state="open"
		class={cn('overflow-clip text-sm', className)}
		transition:disclosure_slide
		{...restProps}
	>
		<div class="pt-0 pb-4">
			{@render children?.()}
		</div>
	</div>
{/if}
