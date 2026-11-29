<script lang="ts">
	import { tick, onDestroy } from 'svelte';
	import { run } from '@norbital-ai/ui/effect';
	import { Button, Icon } from '@norbital-ai/ui';
	import type { ShellApi } from './api-types.ts';
	import type { TourPlan, TourTarget } from './tour.ts';
	import { resolveLandmark, uncovered } from './tour-dom.ts';

	let {
		api,
		locale,
		t,
		path,
		present,
		home = false
	}: {
		api: ShellApi;
		locale: string;
		t: (key: string) => string;
		path: string;
		present: (target: TourTarget | null, finish?: boolean) => void;
		/** The workspace's home: the launcher stands in the middle, where a newcomer starts. */
		home?: boolean;
	} = $props();
	const cn = $derived(locale.startsWith('zh'));
	const tab = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
		byte.toString(16).padStart(2, '0')
	).join('');
	let replanning = false;
	let open = $state(false),
		busy = $state(false),
		goal = $state('');
	let plan = $state<typeof TourPlan.Type | null>(null);
	let revision = 0,
		serial = 0,
		index = $state(-1);
	let error = $state(''),
		expectedPath: string | null = null;
	let target = $state<HTMLElement | null>(null),
		rect = $state<DOMRect | null>(null);
	let overlay = $state<HTMLElement>(),
		launcher = $state<HTMLButtonElement | null>(null),
		endButton = $state<HTMLButtonElement>();
	let frame = 0,
		down: HTMLElement | null = null,
		backdropDown = false,
		dismissOnClick = false;
	const pathname = () => path.split(/[?#]/)[0] ?? '/';
	let recheckTimer: number | undefined;
	const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
	const unavailable = () =>
		cn
			? '此步骤已无法验证。请重新规划路线。'
			: 'This step could not be verified. Plan again from here.';
	function clear() {
		cancelAnimationFrame(frame);
		clearTimeout(recheckTimer);
		target = null;
		rect = null;
		down = null;
		backdropDown = false;
		dismissOnClick = false;
	}
	function discard(outcome?: 'unavailable' | 'recovered' | 'finished') {
		const session = plan?.session;
		if (session)
			void run(api.tourMove({
				session, tab, revision, path: pathname(), direction: 'end', ...(outcome ? { outcome } : {})
			})).catch(() => {});
		plan = null;
		index = -1;
		revision = 0;
	}
	function stop(restore = true, finish = false) {
		const destination = finish ? target : null;
		serial++;
		clear();
		discard(finish ? (replanning ? 'recovered' : 'finished') : undefined);
		replanning = false;
		present(null, finish);
		open = false;
		busy = false;
		expectedPath = null;
		if (restore) {
			void tick().then(() => {
				if (open) return;
				if (destination?.isConnected) destination.focus({ preventScroll: true });
				if (document.activeElement !== destination || !destination) launcher?.focus();
			});
		}
	}
	function paused(message = unavailable()) {
		serial++;
		clear();
		discard('unavailable');
		replanning = true;
		present(null);
		expectedPath = null;
		busy = false;
		error = message;
	}
	$effect(() => {
		const current = path;
		if (open && expectedPath !== null && current !== expectedPath) paused();
	});
	onDestroy(() => {
		if (open) stop(false);
	});
	function watchTarget(id: string, element: HTMLElement) {
		const measure = () => {
			if (resolveLandmark(id) !== element || !uncovered(element)) {
				paused();
				return;
			}
			const r = element.getBoundingClientRect();
			if (
				!rect ||
				r.x !== rect.x ||
				r.y !== rect.y ||
				r.width !== rect.width ||
				r.height !== rect.height
			)
				rect = r;
			frame = requestAnimationFrame(measure);
		};
		const mine = serial;
		const check = async () => {
			if (mine !== serial || !plan) return;
			try {
				const answer = await run(
					api.tourMove({
						session: plan.session,
						tab,
						revision,
						path: pathname(),
						direction: 'check'
					})
				);
				if (mine !== serial) return;
				if (answer.target?.id !== id) {
					paused();
					return;
				}
				recheckTimer = window.setTimeout(check, 15000);
			} catch (cause) {
				if (mine === serial) {
					if (billingPause(cause)) stop();
					else paused();
				}
			}
		};
		target = element;
		recheckTimer = window.setTimeout(check, 15000);
		measure();
	}
	function billingPause(cause: unknown) {
		return typeof cause === 'object' && cause !== null && 'status' in cause && cause.status === 402;
	}
	async function prepare() {
		const mine = ++serial;
		clear();
		discard();
		present(null);
		open = true;
		busy = true;
		error = '';
		expectedPath = path;
		await tick();
		overlay?.showPopover?.();
		endButton?.focus();
		const request =
			goal.trim() ||
			(cn
				? '带我熟悉工作区，并找到第一个有用的操作。'
				: 'Show me what is in my workspace and one useful first action.');
		try {
			const response = await run(api.tourPlan({ tab, locale, page: pathname(), goal: request }));
			if (mine !== serial) {
				void run(
					api.tourMove({
						session: response.session,
						tab,
						revision: 0,
						path: pathname(),
						direction: 'end'
					})
				).catch(() => {});
				return;
			}
			plan = response;
			// Desktop chrome is already mounted. Hidden future menus and routes are checked after their reveal.
			if (
				response.checks.some(
					(check) =>
						(!check.sidebar || matchMedia('(min-width:48rem)').matches) &&
						!resolveLandmark(check.id)
				)
			) {
				paused();
				return;
			}
		} catch (cause) {
			if (mine === serial && billingPause(cause)) { stop(); return; }
			if (mine === serial)
				error = cn
					? '找不到可用的路线。请尝试其他目标。'
					: 'Norbius could not prepare an available route. Try another goal.';
		} finally {
			if (mine === serial) busy = false;
		}
	}
	/** Norbius hands the tab a person's goal: the same walkthrough the launcher opens, planned and checked here. */
	export function begin(request: string) {
		goal = request;
		void prepare();
	}
	async function move(direction: 'back' | 'next') {
		if (busy || !plan) return;
		const mine = ++serial,
			session = plan.session;
		busy = true;
		clear();
		try {
			const result = await run(
				api.tourMove({ session, tab, revision, path: pathname(), direction })
			);
			if (mine !== serial) return;
			const dest = result.target;
			if (!dest || path !== expectedPath || plan?.steps[result.index]?.id !== dest.id) {
				paused();
				return;
			}
			revision = result.revision;
			expectedPath = dest.path ?? path;
			present(dest);
			await tick();
			const deadline = performance.now() + 3000;
			let el: HTMLElement | null = null;
			do {
				await nextFrame();
				if (mine !== serial) return;
				el = resolveLandmark(dest.id);
				el?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
				if (el && uncovered(el)) break;
				el = null;
			} while (performance.now() < deadline);
			if (!el || path !== expectedPath) {
				// A tenant can mark visible setup instructions for an empty page. Text stays in this tab.
				const prerequisite = path === expectedPath && dest.path === pathname()
					? Array.from(document.querySelectorAll<HTMLElement>('[data-tour-prerequisite]'))
						.find((note) => note.checkVisibility() && note.getClientRects().length)?.innerText.trim().slice(0, 400)
					: undefined;
				paused(prerequisite || (
					cn
						? '此控件尚未就绪。请先完成页面上的必要选择，然后重新规划。'
						: 'This control is unavailable here. Finish any required selections on the page, then plan again.'
				));
				return;
			}
			const ack = await run(
				api.tourMove({ session, tab, revision, path: pathname(), direction: 'ack' })
			);
			if (mine !== serial) return;
			if (ack.target?.id !== dest.id || ack.index !== result.index || path !== expectedPath) {
				paused();
				return;
			}
			revision = ack.revision;
			index = ack.index;
			watchTarget(dest.id, el);
			endButton?.focus({ preventScroll: true });
		} catch (cause) {
			if (mine === serial) {
				if (billingPause(cause)) stop();
				else paused();
			}
		} finally {
			if (mine === serial) busy = false;
		}
	}
	function inCutout(e: PointerEvent) {
		if (!rect || !target || !uncovered(target)) return false;
		const r = target.getBoundingClientRect();
		return (
			e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
		);
	}
	function pick(e: PointerEvent) {
		const same = down && down === target && inCutout(e);
		down = null;
		if (same && plan && index < plan.steps.length - 1) void move('next');
		else dismissOnClick = backdropDown && !inCutout(e);
	}
	function keyboard(e: KeyboardEvent) {
		if (!open) return;
		if (e.key === 'Escape') {
			e.preventDefault();
			e.stopImmediatePropagation();
			stop();
		}
		if (overlay && !overlay.contains(document.activeElement) && e.key !== 'Tab') {
			e.preventDefault();
			e.stopImmediatePropagation();
			endButton?.focus();
			return;
		}
		if (e.key === 'Tab' && overlay) {
			const inputs = Array.from(
				overlay.querySelectorAll<HTMLElement>('button:enabled,input:enabled')
			);
			const edge = e.shiftKey ? inputs[0] : inputs.at(-1);
			if (!overlay.contains(document.activeElement) || document.activeElement === edge) {
				e.preventDefault();
				(e.shiftKey ? inputs.at(-1) : inputs[0])?.focus();
			}
		}
	}
</script>

<svelte:document
	onvisibilitychange={() => {
		if (open && document.hidden) stop(false);
	}}
/>
<svelte:window onkeydowncapture={keyboard} />
<div class="flex shrink-0 px-3 {home ? 'justify-center pt-6' : 'justify-end pt-1'}">
	<Button
		bind:ref={launcher}
		variant={home ? 'default' : 'ghost'}
		size={home ? 'lg' : 'default'}
		class={home ? 'rounded-full shadow-sm' : 'text-primary'}
		onclick={() => {
			goal = '';
			void prepare();
		}}
		data-tour-launcher
	>
		<Icon name="lucide:compass" class="size-4" />{cn ? '带我逛逛' : 'Show me around'}
	</Button>
</div>
{#if open}
	<div
		popover="manual"
		bind:this={overlay}
		data-tour-overlay
		class="tour-overlay"
		role="dialog"
		aria-modal="true"
		aria-label={cn ? 'Norbius 导览' : 'Norbius walkthrough'}
	>
		<div
			aria-hidden="true"
			class="shield"
			class:dim={!rect}
			onpointerdown={(e) => {
				down = inCutout(e) ? target : null;
				backdropDown = !down;
				dismissOnClick = false;
			}}
			onpointercancel={() => {
				down = null;
				backdropDown = false;
				dismissOnClick = false;
			}}
			onpointerup={pick}
			onclick={(e) => {
				e.stopPropagation();
				e.preventDefault();
				if (dismissOnClick) stop();
			}}
		></div>
		{#if rect}
			<div
				class="spot"
				style:left={rect.left + 'px'}
				style:top={rect.top + 'px'}
				style:width={rect.width + 'px'}
				style:height={rect.height + 'px'}
			></div>
		{/if}
		<section
			class="panel rounded-lg border bg-background p-4 text-foreground shadow-lg"
			class:above={rect && rect.y + rect.height / 2 > innerHeight / 2}
		>
			<div class="flex items-center justify-between gap-4">
				<strong>Norbius</strong>
				<button
					bind:this={endButton}
					class="rounded px-2 py-1 text-sm focus-visible:ring-2"
					onclick={() => stop()}>{cn ? '结束' : 'End'}</button
				>
			</div>
			<div aria-live="polite" class="my-2 text-sm">
				{#if busy}{cn ? '正在验证路线…' : 'Checking the route…'}
				{:else if error}{error}
				{:else if plan && index >= 0}{index + 1} / {plan.steps.length} · {t(
						plan.steps[index]?.caption ?? ''
					)}
				{:else if plan}{#if plan.alternative}<p class="mb-2">{cn
						? '当前无法为这个目标提供导览。你可以改为查看以下页面。'
						: 'A guide to that goal is unavailable here. You can explore this page instead.'}</p>{/if}<p class="mb-2 text-xs text-muted-foreground">
						{cn
							? '每一步都会在目标页面重新检查。'
							: 'Each control is checked again when you reach it.'}
					</p>
					<ol class="max-h-40 list-decimal overflow-y-auto pl-5">
						{#each plan.steps as step}<li>{t(step.caption)}</li>{/each}
					</ol>{/if}
			</div>
			{#if plan && index === plan.steps.length - 1 && !busy}<p
					class="mb-2 text-xs text-muted-foreground"
				>
					{cn
						? '结束导览后，你可以自行操作此控件。'
						: 'Finish the tour to use this control yourself.'}
				</p>{/if}
			{#if index < 0}
				<form
					class="flex gap-2"
					onsubmit={(e) => {
						e.preventDefault();
						void prepare();
					}}
				>
					<input
						class="min-w-0 flex-1 rounded border px-2 text-sm"
						aria-label={cn ? '导览目标' : 'Tour goal'}
						placeholder={cn ? '你想做什么？' : 'What would you like to do?'}
						bind:value={goal}
						maxlength={600}
					/>
					<Button type="submit" variant="outline" disabled={!goal.trim() && busy}
						>{cn ? '规划' : 'Plan'}</Button
					>
				</form>
			{/if}
			{#if plan}
				<div class="mt-3 flex justify-end gap-2">
					{#if index > 0}<Button variant="outline" disabled={busy} onclick={() => void move('back')}
							>{cn ? '上一步' : 'Back'}</Button
						>{/if}
					{#if index < plan.steps.length - 1}
						<Button disabled={busy} onclick={() => void move('next')}
							>{index < 0 && plan.alternative
								? (cn ? '带我查看：' : 'Show me ') + t(plan.alternative)
								: index < 0 ? (cn ? '开始' : 'Start') : cn ? '下一步' : 'Next'}</Button
						>
					{:else}<Button disabled={busy} onclick={() => stop(true, true)}>{cn ? '完成' : 'Finish'}</Button
						>{/if}
				</div>
			{/if}
		</section>
	</div>
{/if}

<style>
	.tour-overlay {
		position: fixed;
		inset: 0;
		padding: 0;
		margin: 0;
		border: 0;
		width: 100%;
		height: 100%;
		max-width: none;
		max-height: none;
		background: transparent;
		overflow: hidden;
	}
	.shield {
		position: absolute;
		inset: 0;
		touch-action: none;
	}
	.dim {
		background: rgb(0 0 0 / 0.55);
	}
	.spot {
		position: absolute;
		pointer-events: none;
		border-radius: 0.35rem;
		outline: 2px solid white;
		box-shadow: 0 0 0 200vmax rgb(0 0 0 / 0.62);
	}
	.panel {
		position: absolute;
		inset-inline-end: max(0.75rem, env(safe-area-inset-right));
		bottom: max(0.75rem, env(safe-area-inset-bottom));
		width: min(23rem, calc(100% - 1.5rem));
		max-height: 48dvh;
		overflow: auto;
	}
	.panel.above {
		bottom: auto;
		top: max(0.75rem, env(safe-area-inset-top));
	}
</style>
