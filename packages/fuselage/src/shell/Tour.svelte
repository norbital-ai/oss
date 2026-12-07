<script lang="ts">
	import { Cause, Effect } from 'effect';
	import { tick, onDestroy } from 'svelte';
	import type { Attachment } from 'svelte/attachments';
	import { fork } from '@norbital-ai/ui/effect';
	import { create_disclosure, create_dismiss, create_focus_trap, disclosure_slide, watch } from '@norbital-ai/ui/behaviors';
	import { Button, Icon, Timeline, type TimelineEntry } from '@norbital-ai/ui';
	import type { SyncStatus } from '../page/fuselage.ts';
	import type { ShellApi } from './api-types.ts';
	import {
		TOUR_SESSION_TTL_MS,
		type TourPlan,
		type TourPlanStep,
		type TourTarget
	} from './tour.ts';
	import { resolveLandmark, uncovered } from './tour-dom.ts';

	let {
		api,
		locale,
		t,
		path,
		sync = 'idle',
		present,
		admin,
		on_build,
		on_feedback
	}: {
		api: ShellApi;
		locale: string;
		t: (key: string) => string;
		path: string;
		sync?: SyncStatus;
		present: (target: TourTarget | null, finish?: boolean, navigateTo?: string) => void;
		/** Whether the member administers the workspace: a missing capability is theirs to build, else to ask for. */
		admin: boolean;
		/** Hands a goal no route reaches to Norbius as a build request; absent where the member cannot build. */
		on_build: ((goal: string) => void) | null;
		/** Opens Feedback for the workspace's administrators with the goal as its draft; absent where the host takes none. */
		on_feedback: ((draft: string) => void) | null;
	} = $props();
	const cn = $derived(locale.startsWith('zh'));
	const tab = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
		byte.toString(16).padStart(2, '0')
	).join('');
	type RoutePlan = Extract<typeof TourPlan.Type, { readonly outcome: 'route' }>;
	type RejectedPlan = Extract<typeof TourPlan.Type, { readonly outcome: 'missing' | 'gibberish' }>;
	type TourPhase =
		| { readonly kind: 'idle' }
		| { readonly kind: 'prompting'; readonly expectedPath: string }
		| { readonly kind: 'planning'; readonly expectedPath: string; readonly replanning: boolean }
		| { readonly kind: 'failed'; readonly message: string }
		| { readonly kind: 'rejected'; readonly plan: RejectedPlan; readonly expectedPath: string }
		| {
				readonly kind: 'route-outline';
				readonly plan: RoutePlan;
				readonly expectedPath: string;
				readonly replanning: boolean;
				readonly moving: boolean;
		  }
		| {
				readonly kind: 'stepping';
				readonly plan: RoutePlan;
				readonly index: number;
				readonly rect: DOMRect | null;
				readonly expectedPath: string;
				readonly replanning: boolean;
				readonly moving: boolean;
		  };
	let phase = $state.raw<TourPhase>({ kind: 'idle' });
	const open = $derived(phase.kind !== 'idle');
	const busy = $derived(
		phase.kind === 'planning' ||
			((phase.kind === 'route-outline' || phase.kind === 'stepping') && phase.moving)
	);
	const rect = $derived(phase.kind === 'stepping' ? phase.rect : null);
	const expectedPath = $derived(
		phase.kind === 'idle' || phase.kind === 'failed' ? null : phase.expectedPath
	);
	let goal = $state(''),
		/** The goal as planned: the tunnel shows it instead of asking again. */
		asked = $state('');
	let planSteps = $state.raw<readonly TourPlanStep[]>([]);
	const planStepsDisclosure = create_disclosure();
	const currentPlanStep = $derived(
		planSteps.findLast((step) => step.status === 'running') ?? planSteps.at(-1)
	);
	const upsertPlanStep = (step: TourPlanStep) => {
		const idx = planSteps.findIndex((item) => item.id === step.id);
		planSteps =
			idx >= 0 ? planSteps.map((item, i) => (i === idx ? step : item)) : [...planSteps, step];
	};
	let revision = 0,
		serial = 0,
		expires = 0;
	let originPath = '';
	let target: HTMLElement | null = null,
		spotRadius = $state('0.5rem');
	type PanelCorner = 'bottom-end' | 'top-end' | 'bottom-start' | 'top-start';
	const CORNERS: readonly PanelCorner[] = ['bottom-end', 'top-end', 'bottom-start', 'top-start'];
	const PANEL_EDGE = 12;
	const COLLISION_PAD = 12;
	let panelCorner = $state<PanelCorner>('bottom-end');
	let panelEl = $state.raw<HTMLElement | undefined>(undefined);
	let overlay: HTMLElement | undefined,
		launcher: HTMLElement | null = null,
		endButton = $state.raw<HTMLButtonElement | undefined>(undefined);
	function overlapArea(
		a: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number },
		b: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }
	): number {
		const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
		const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
		return x * y;
	}
	function choosePanelCorner(r: DOMRect): PanelCorner {
		const measured = panelEl?.getBoundingClientRect();
		const panelW = measured && measured.width > 0 ? measured.width : Math.min(368, innerWidth - 24);
		const panelH = measured && measured.height > 0 ? measured.height : Math.min(296, innerHeight * 0.48);
		const padded = {
			left: r.left - COLLISION_PAD,
			top: r.top - COLLISION_PAD,
			right: r.right + COLLISION_PAD,
			bottom: r.bottom + COLLISION_PAD
		};
		const boxFor = (corner: PanelCorner) => {
			const left = corner.endsWith('start')
				? PANEL_EDGE
				: Math.max(PANEL_EDGE, innerWidth - PANEL_EDGE - panelW);
			const top = corner.startsWith('top')
				? PANEL_EDGE
				: Math.max(PANEL_EDGE, innerHeight - PANEL_EDGE - panelH);
			return { left, top, right: left + panelW, bottom: top + panelH };
		};
		let best: PanelCorner = 'bottom-end';
		let bestArea = Infinity;
		for (const corner of CORNERS) {
			const area = overlapArea(boxFor(corner), padded);
			if (area === 0) return corner;
			if (area < bestArea) {
				bestArea = area;
				best = corner;
			}
		}
		return best;
	}
	let frame = 0,
		down: HTMLElement | null = null,
		backdropDown = false,
		dismissOnClick = false;
	const pathname = () => path.split(/[?#]/)[0] ?? '/';
	let recheck: (() => void) | null = null;
	const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
	const unavailable = () =>
		cn
			? '此步骤已无法验证。请重新规划路线。'
			: 'This step could not be verified. Plan again from here.';
	function clear() {
		cancelAnimationFrame(frame);
		recheck = null;
		target = null;
		if (phase.kind === 'stepping' && phase.rect !== null) phase = { ...phase, rect: null };
		down = null;
		backdropDown = false;
		dismissOnClick = false;
	}
	function discard(outcome?: 'unavailable' | 'recovered' | 'finished') {
		const session =
			phase.kind === 'route-outline' || phase.kind === 'stepping' ? phase.plan.session : undefined;
		if (session)
			fork(
				api
					.tourMove({
						session,
						tab,
						revision,
						path: pathname(),
						direction: 'end',
						...(outcome ? { outcome } : {})
					})
					.pipe(
						Effect.asVoid,
						Effect.catch((cause) => Effect.logWarning('Failed to end tour session', cause))
					)
			);
		revision = 0;
	}
	function stop(restore = true, finish = false) {
		const destination = finish ? target : null;
		const wasReplanning =
			phase.kind === 'planning' || phase.kind === 'route-outline' || phase.kind === 'stepping'
				? phase.replanning
				: false;
		serial++;
		clear();
		discard(finish ? (wasReplanning ? 'recovered' : 'finished') : undefined);
		present(null, finish);
		panelCorner = 'bottom-end';
		phase = { kind: 'idle' };
		planSteps = [];
		planStepsDisclosure.hide();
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
		present(null);
		panelCorner = 'bottom-end';
		phase = { kind: 'failed', message };
	}
	watch(
		() => path,
		(current) => {
			if (open && expectedPath !== null && current !== expectedPath) paused();
			else recheck?.();
		},
		{ lazy: true }
	);
	// Changes to the member's grants close the live link, whose next hello admits the new authority.
	watch(
		() => sync,
		(state) => {
			if (state === 'live') recheck?.();
		},
		{ lazy: true }
	);
	onDestroy(() => {
		if (open) stop(false);
	});
	function watchTarget(id: string, element: HTMLElement) {
		const measure = () => {
			if (
				phase.kind !== 'stepping' ||
				performance.now() >= expires ||
				resolveLandmark(id) !== element ||
				!uncovered(element)
			) {
				if (phase.kind === 'stepping') paused();
				return;
			}
			const r = element.getBoundingClientRect();
			const prev = phase.rect;
			if (
				!prev ||
				r.x !== prev.x ||
				r.y !== prev.y ||
				r.width !== prev.width ||
				r.height !== prev.height
			) {
				phase = { ...phase, rect: r };
				const parsed = parseFloat(getComputedStyle(element).borderRadius);
				spotRadius = Number.isFinite(parsed) && parsed > 0 ? `${Math.round(parsed + 2)}px` : '0.5rem';
			}
			const nextCorner = choosePanelCorner(r);
			if (nextCorner !== panelCorner) panelCorner = nextCorner;
			frame = requestAnimationFrame(measure);
		};
		const mine = serial;
		let checking = false;
		let pending = false;
		const check = () => {
			if (mine !== serial || phase.kind !== 'stepping') return;
			const session = phase.plan.session;
			if (checking) {
				pending = true;
				return;
			}
			checking = true;
			fork(
				api
					.tourMove({
						session,
						tab,
						revision,
						path: pathname(),
						direction: 'check'
					})
					.pipe(
						Effect.tap((answer) =>
							Effect.sync(() => {
								if (mine === serial && answer.target?.id !== id) paused();
							})
						),
						Effect.asVoid,
						Effect.catch((cause) =>
							Effect.sync(() => {
								if (mine === serial) {
									if (billingPause(cause)) stop();
									else {
										console.warn('[tour] step verification check failed', cause);
										paused();
									}
								}
							})
						),
						Effect.ensuring(
							Effect.sync(() => {
								checking = false;
								if (pending && mine === serial) {
									pending = false;
									check();
								}
							})
						)
					)
			);
		};
		target = element;
		recheck = () => check();
		measure();
	}
	function billingPause(cause: unknown) {
		return typeof cause === 'object' && cause !== null && 'status' in cause && cause.status === 402;
	}
	function prepare(replanning = false) {
		const mine = ++serial;
		clear();
		discard();
		present(null);
		panelCorner = 'bottom-end';
		originPath = path;
		phase = { kind: 'planning', expectedPath: path, replanning };
		planSteps = [];
		planStepsDisclosure.show();
		fork(
			Effect.gen(function* () {
				yield* Effect.promise(() => tick());
				if (mine !== serial) return;
				endButton?.focus();
				const request =
					goal.trim() ||
					(cn
						? '带我熟悉工作区，并找到第一个有用的操作。'
						: 'Show me what is in my workspace and one useful first action.');
				asked = goal.trim();
				const response = yield* api.tourPlan(
					{ tab, locale, page: pathname(), goal: request },
					(step) => {
						if (mine === serial) upsertPlanStep(step);
					}
				);
				if (mine !== serial) {
					if (response.outcome === 'route')
						fork(
							api
								.tourMove({
									session: response.session,
									tab,
									revision: 0,
									path: pathname(),
									direction: 'end'
								})
								.pipe(
									Effect.asVoid,
									Effect.catch((cause) =>
										Effect.logWarning('Failed to discard stale tour session', cause)
									)
								)
						);
					return;
				}
				planStepsDisclosure.hide();
				expires = performance.now() + TOUR_SESSION_TTL_MS;
				// Desktop chrome is already mounted. Hidden future menus and routes are checked after their reveal.
				if (response.outcome !== 'route') {
					phase = { kind: 'rejected', plan: response, expectedPath: path };
					return;
				}
				if (
					response.checks.some(
						(check) =>
							(!check.sidebar || matchMedia('(min-width:48rem)').matches) &&
							!resolveLandmark(check.id)
					)
				) {
					phase = {
						kind: 'route-outline',
						plan: response,
						expectedPath: path,
						replanning,
						moving: false
					};
					paused();
					return;
				}
				phase = {
					kind: 'route-outline',
					plan: response,
					expectedPath: path,
					replanning,
					moving: false
				};
			}).pipe(
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.void
						: Effect.sync(() => {
								const squashed = Cause.squash(cause);
								if (mine === serial && billingPause(squashed)) {
									stop();
									return;
								}
								if (mine === serial) {
									console.warn('[tour] route planning failed', cause);
									planStepsDisclosure.hide();
									phase = {
										kind: 'failed',
										message: cn
											? '找不到可用的路线。请尝试其他目标。'
											: 'Norbius could not prepare an available route. Try another goal.'
									};
								}
							})
				)
			)
		);
	}
	/** The shell's launcher (or Norbius chat) opens the walkthrough at its question, optionally pre-filled with a goal. */
	export function start(initialGoal = '') {
		launcher = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		again();
		goal = initialGoal.trim().slice(0, 600);
		void tick().then(() => {
			document.getElementById('tour-goal')?.focus();
		});
	}
	/** Back to the first step of the tunnel: a new goal, nothing of the last plan kept. */
	function again() {
		serial++;
		clear();
		discard();
		present(null);
		panelCorner = 'bottom-end';
		originPath = path;
		phase = { kind: 'prompting', expectedPath: path };
		planSteps = [];
		planStepsDisclosure.hide();
		goal = '';
		asked = '';
	}
	/** The same goal planned again from where the member is now. */
	function retry() {
		goal = asked;
		prepare(true);
	}
	/** Ends the walkthrough and hands its goal on: to Norbius to build, or to the administrators as feedback. */
	function handoff(to: (goal: string) => void) {
		const request = asked;
		stop(false);
		to(request);
	}
	const entries = $derived<TimelineEntry[]>(
		(phase.kind === 'route-outline' || phase.kind === 'stepping' ? phase.plan.steps : []).map(
			(step, i) => ({
				key: step.id,
				title: t(step.caption),
				...(phase.kind !== 'stepping'
					? { action: 'step' as const }
					: i < phase.index
						? { icon: 'lucide:check', tone: 'success' as const }
						: i === phase.index
							? { status: 'active' as const, current: true }
							: { status: 'future' as const })
			})
		)
	);
	function move(direction: 'back' | 'next' | 'repeat') {
		if ((phase.kind !== 'route-outline' && phase.kind !== 'stepping') || phase.moving) return;
		const mine = ++serial,
			route = phase.plan,
			wasReplanning = phase.replanning,
			session = route.session;
		phase = { ...phase, moving: true };
		clear();
		fork(
			Effect.gen(function* () {
				const result = yield* api.tourMove({
					session,
					tab,
					revision,
					path: pathname(),
					direction
				});
				if (mine !== serial) return;
				const dest = result.target;
				if (
					!dest ||
					path !== expectedPath ||
					(phase.kind !== 'route-outline' && phase.kind !== 'stepping') ||
					phase.plan !== route ||
					route.steps[result.index]?.id !== dest.id
				) {
					paused();
					return;
				}
				revision = result.revision;
				const originPathname = originPath.split(/[?#]/)[0] ?? '/';
				const nextUrl =
					dest.path ??
					(result.path !== undefined
						? result.path === originPathname
							? originPath
							: result.path
						: path);
				phase = { ...phase, expectedPath: nextUrl };
				present(dest, false, nextUrl !== path ? nextUrl : undefined);
				yield* Effect.promise(() => tick());
				const deadline = performance.now() + 3000;
				let el: HTMLElement | null = null;
				do {
					yield* Effect.promise(nextFrame);
					if (mine !== serial) return;
					el = resolveLandmark(dest.id);
					el?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
					if (el && uncovered(el)) break;
					el = null;
				} while (performance.now() < deadline);
				if (!el || path !== expectedPath) {
					// A tenant can mark visible setup instructions for an empty page. Text stays in this tab.
					const prerequisite =
						path === expectedPath && dest.path === pathname()
							? Array.from(document.querySelectorAll<HTMLElement>('[data-tour-prerequisite]'))
									.find((note) => note.checkVisibility() && note.getClientRects().length)
									?.innerText.trim()
									.slice(0, 400)
							: undefined;
					paused(
						prerequisite ||
							(cn
								? '此控件尚未就绪。请先完成页面上的必要选择，然后重新规划。'
								: 'This control is unavailable here. Finish any required selections on the page, then plan again.')
					);
					return;
				}
				const ack = yield* api.tourMove({
					session,
					tab,
					revision,
					path: pathname(),
					direction: 'ack'
				});
				if (mine !== serial) return;
				if (ack.target?.id !== dest.id || ack.index !== result.index || path !== expectedPath) {
					paused();
					return;
				}
				revision = ack.revision;
				phase = {
					kind: 'stepping',
					plan: route,
					index: ack.index,
					rect: null,
					expectedPath: nextUrl,
					replanning: wasReplanning,
					moving: false
				};
				watchTarget(dest.id, el);
				endButton?.focus({ preventScroll: true });
			}).pipe(
				Effect.catch((cause) =>
					Effect.sync(() => {
						if (mine === serial) {
							if (billingPause(cause)) stop();
							else {
								console.warn('[tour] step move failed', cause);
								paused();
							}
						}
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						if (
							mine === serial &&
							(phase.kind === 'route-outline' || phase.kind === 'stepping') &&
							phase.moving
						)
							phase = { ...phase, moving: false };
					})
				)
			)
		);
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
		if (same && phase.kind === 'stepping' && phase.index < phase.plan.steps.length - 1)
			move('next');
		else dismissOnClick = backdropDown && !inCutout(e);
	}
	const dismiss = create_dismiss({
		open: () => open,
		outside: false,
		on_dismiss: () => stop()
	});
	const focusTrap = create_focus_trap({
		active: () => open,
		trap: true,
		auto_focus: false,
		restore_focus: false,
		topmost: () => dismiss.topmost
	});
	const bindOverlay: Attachment<HTMLElement> = (el) => {
		overlay = el;
		el.showPopover?.();
		const stopDismiss = dismiss.surface(el);
		const stopTrap = focusTrap.container(el);
		return () => {
			stopTrap?.();
			stopDismiss?.();
			if (overlay === el) overlay = undefined;
		};
	};
</script>

<svelte:document
	onvisibilitychange={() => {
		if (document.hidden) {
			if (open) stop(false);
		} else recheck?.();
	}}
/>
<svelte:window
	onpageshow={(event) => {
		if (event.persisted) recheck?.();
	}}
/>
{#snippet planTimeline()}
	<ol
		class="ml-1.5 flex flex-col gap-1.5 border-l border-border/70 pl-2.5 text-xs"
		data-tour-plan-steps
	>
		{#each planSteps as step (step.id)}
			<li class="flex items-start gap-1.5" data-step-status={step.status}>
				{#if step.status === 'running'}
					<Icon
						name="lucide:loader-circle"
						class="mt-0.5 size-3 shrink-0 animate-spin text-muted-foreground"
					/>
				{:else if step.status === 'error'}
					<Icon name="lucide:circle-alert" class="mt-0.5 size-3 shrink-0 text-destructive" />
				{:else}
					<Icon name="lucide:check" class="mt-0.5 size-3 shrink-0 text-primary" />
				{/if}
				<div class="min-w-0 flex-1">
					<span class={step.status === 'error' ? 'text-destructive' : 'text-foreground/90'}>
						{step.label}
					</span>
					{#if step.detail}
						<p class="text-micro mt-0.5 truncate text-muted-foreground" title={step.detail}>
							{step.detail}
						</p>
					{/if}
				</div>
			</li>
		{/each}
	</ol>
{/snippet}

{#if open}
	<div
		popover="manual"
		{@attach bindOverlay}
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
				style:left={Math.round(rect.left - 2) + 'px'}
				style:top={Math.round(rect.top - 2) + 'px'}
				style:width={Math.round(rect.width + 4) + 'px'}
				style:height={Math.round(rect.height + 4) + 'px'}
				style:border-radius={spotRadius}
			></div>
		{/if}
		<section
			bind:this={panelEl}
			class="panel animate-[norbital-fade-in_var(--motion-fast)_var(--ease-out)] motion-reduce:animate-none rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-deep"
			data-tour-corner={panelCorner}
		>
			<div class="flex shrink-0 items-center justify-between gap-4">
				<strong>Norbius</strong>
				<button
					bind:this={endButton}
					class="rounded px-2 py-1 text-sm focus-visible:ring-2"
					onclick={() => stop()}
				>
					{cn ? '结束' : 'End'}
				</button>
			</div>
			{#if asked && phase.kind !== 'prompting'}<p
					class="mt-1 h-4 shrink-0 truncate text-xs leading-4 text-muted-foreground"
					title={asked}
					data-tour-goal
				>
					{cn ? '目标：' : 'Goal: '}{asked}
				</p>{/if}
			<div aria-live="polite" class="mt-3 flex min-h-0 flex-1 flex-col text-sm">
				{#if phase.kind === 'planning'}
					<div role="status" class="flex min-h-0 flex-1 flex-col" data-tour-loading>
						{#if planSteps.length > 0}
							<button
								{...planStepsDisclosure.trigger_attrs()}
								class="inline-flex h-5 w-fit max-w-full shrink-0 cursor-pointer items-center gap-1.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
								data-tour-progress
							>
								<Icon name="lucide:loader-circle" class="size-3.5 shrink-0 animate-spin" />
								<span class="truncate">
									{currentPlanStep?.label ?? (cn ? '正在规划路线…' : 'Planning a route…')}
								</span>
								<Icon
									name="lucide:chevron-right"
									class={planStepsDisclosure.open
										? 'size-3 shrink-0 rotate-90 transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none'
										: 'size-3 shrink-0 transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none'}
								/>
							</button>
							{#if planStepsDisclosure.open}
								<div in:disclosure_slide id={planStepsDisclosure.content_attrs().id} class="mt-2 min-h-0 flex-1 overflow-y-auto pr-1">
									{@render planTimeline()}
								</div>
							{/if}
						{:else}
							<p class="inline-flex h-5 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
								<Icon name="lucide:loader-circle" class="size-3.5 shrink-0 animate-spin" />
								<span class="truncate">{cn ? '正在规划路线…' : 'Planning a route…'}</span>
							</p>
						{/if}
					</div>
				{:else if phase.kind === 'failed'}
					<div class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1">
						<p data-tour-problem>{phase.message}</p>
						{#if planSteps.length > 0}
							<button
								{...planStepsDisclosure.trigger_attrs()}
								class="inline-flex h-5 w-fit shrink-0 cursor-pointer items-center gap-1 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
								data-tour-progress
							>
								<span>{cn ? `步骤 (${planSteps.length})` : `Steps (${planSteps.length})`}</span>
								<Icon
									name="lucide:chevron-right"
									class={planStepsDisclosure.open
										? 'size-3 shrink-0 rotate-90 transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none'
										: 'size-3 shrink-0 transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none'}
								/>
							</button>
							{#if planStepsDisclosure.open}
								<div transition:disclosure_slide id={planStepsDisclosure.content_attrs().id}>
									{@render planTimeline()}
								</div>
							{/if}
						{/if}
					</div>
					<div class="mt-3 flex shrink-0 justify-end gap-2">
						<Button variant="outline" onclick={again}>
							{cn ? '换个问题' : 'Ask something else'}
						</Button>
						{#if asked}<Button onclick={retry}>{cn ? '重新规划' : 'Plan again'}</Button>{/if}
					</div>
				{:else if phase.kind === 'prompting'}
					<form
						class="flex min-h-0 flex-1 flex-col"
						onsubmit={(e) => {
							e.preventDefault();
							prepare();
						}}
					>
						<label class="font-medium" for="tour-goal">
							{cn ? '你想做什么？' : 'What would you like to do?'}
						</label>
						<input
							id="tour-goal"
							class="mt-2 h-8 min-w-0 rounded-md border border-input bg-background px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
							placeholder={cn ? '例如：为员工提交报销' : 'For example: record a claim for someone'}
							bind:value={goal}
							maxlength={600}
						/>
						<div class="mt-auto flex shrink-0 justify-end gap-2 pt-3">
							<Button
								variant="ghost"
								disabled={busy}
								onclick={() => {
									goal = '';
									prepare();
								}}
							>
								{cn ? '随便看看' : 'Just show me around'}
							</Button>
							<Button class="min-w-18" type="submit" disabled={busy || !goal.trim()}>
								{cn ? '规划' : 'Plan'}
							</Button>
						</div>
					</form>
				{:else if phase.kind === 'rejected'}
					{@const rejected = phase.plan}
					{@const build = rejected.outcome === 'missing' && admin ? on_build : null}
					{@const feedback = rejected.outcome === 'missing' && !build ? on_feedback : null}
					<div class="min-h-0 flex-1 overflow-y-auto pr-1" data-tour-outcome={rejected.outcome}>
						<p class="font-medium">
							{rejected.outcome === 'gibberish'
								? cn
									? 'Norbius 无法帮助完成这个请求。'
									: 'Norbius can’t help with that.'
								: cn
									? '此工作区尚不支持这个操作。'
									: 'This workspace can’t do that yet.'}
						</p>
						{#if rejected.message}<p class="mt-1 text-muted-foreground wrap-anywhere">{rejected.message}</p>{/if}
						{#if build}
							<p class="mt-2 text-muted-foreground">
								{cn
									? '作为管理员，你可以让 Norbius 在工作区中构建它。'
									: 'As an administrator, you can have Norbius build it into the workspace.'}
							</p>
						{:else if feedback}
							<p class="mt-2 text-muted-foreground">
								{admin
									? cn
										? '把它作为反馈发送。'
										: 'Send it as feedback.'
									: cn
										? '把它作为反馈发送给工作区管理员。'
										: 'Ask your workspace administrators for it as feedback.'}
							</p>
						{:else if rejected.outcome === 'missing' && !admin}
							<p class="mt-2 text-muted-foreground">
								{cn ? '请联系工作区管理员。' : 'Ask your workspace administrator for it.'}
							</p>
						{/if}
					</div>
					<div class="mt-3 flex shrink-0 justify-end gap-2">
						<Button variant="outline" onclick={again}>
							{cn ? '换个问题' : 'Ask something else'}
						</Button>
						{#if build}
							<Button onclick={() => handoff(build)}>
								{cn ? '让 Norbius 构建' : 'Build it with Norbius'}
							</Button>
						{:else if feedback}
							<Button onclick={() => handoff(feedback)}>
								{admin
									? cn
										? '发送反馈'
										: 'Send feedback'
									: cn
										? '告诉管理员'
										: 'Ask your administrator'}
							</Button>
						{/if}
					</div>
				{:else if phase.kind === 'route-outline' || phase.kind === 'stepping'}
					{@const routePlan = phase.plan}
					{@const stepIndex = phase.kind === 'stepping' ? phase.index : -1}
					<p class="mb-2 h-4 shrink-0 truncate text-xs leading-4 text-muted-foreground tabular-nums">
						{#if stepIndex < 0}
							{cn
								? `共 ${routePlan.steps.length} 步，每一步都会在到达时重新检查。`
								: `${routePlan.steps.length} ${routePlan.steps.length === 1 ? 'step' : 'steps'}, each checked again when you reach it.`}
						{:else}
							{cn
								? `第 ${stepIndex + 1} / ${routePlan.steps.length} 步`
								: `Step ${stepIndex + 1} of ${routePlan.steps.length}`}
						{/if}
					</p>
					<div class="min-h-0 flex-1 overflow-y-auto pr-1">
						{#if routePlan.note && stepIndex < 0}
							<div class="mb-3 border-l-2 pl-2" data-tour-note>
								<p class="font-medium">
									{cn ? '没有直接完成此目标的方法。' : 'There’s no direct way to do this here.'}
								</p>
								<p class="mt-1 text-muted-foreground wrap-anywhere">{routePlan.note}</p>
							</div>
						{/if}
						<Timeline {entries} label={cn ? '路线' : 'Route'} />
					</div>
					<p class="mt-2 h-4 shrink-0 truncate text-xs leading-4 text-muted-foreground">
						{#if stepIndex === routePlan.steps.length - 1}
							{cn
								? '结束导览后，你可以自行操作此控件。'
								: 'Finish the tour to use this control yourself.'}
						{/if}
					</p>
					<div class="mt-3 flex shrink-0 justify-end gap-2">
						{#if stepIndex < 0}<Button variant="outline" disabled={busy} onclick={again}>
								{cn ? '换个问题' : 'Ask something else'}
							</Button>{/if}
						{#if stepIndex > 0}<Button
								variant="outline"
								class="min-w-18"
								disabled={busy}
								onclick={() => move('back')}
							>
								{cn ? '上一步' : 'Back'}
							</Button>{/if}
						{#if stepIndex < routePlan.steps.length - 1}
							<Button class="min-w-18" disabled={busy} onclick={() => move('next')}>
								{stepIndex < 0 ? (cn ? '开始' : 'Start') : cn ? '下一步' : 'Next'}
							</Button>
						{:else}
							<Button
								variant="outline"
								class="min-w-18"
								disabled={busy}
								onclick={() => move('repeat')}
							>
								{cn ? '再看一遍' : 'Repeat'}
							</Button>
							<Button class="min-w-18" disabled={busy} onclick={() => stop(true, true)}>
								{cn ? '完成' : 'Finish'}
							</Button>
						{/if}
					</div>
				{/if}
			</div>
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
		border-radius: 0.5rem;
		outline: 2px solid var(--color-brand);
		box-shadow: 0 0 0 200vmax rgb(0 0 0 / 0.56);
		transition:
			left var(--motion-base) var(--ease-spring-snappy),
			top var(--motion-base) var(--ease-spring-snappy),
			width var(--motion-base) var(--ease-spring-snappy),
			height var(--motion-base) var(--ease-spring-snappy),
			border-radius var(--motion-base) var(--ease-spring-snappy);
	}
	@media (prefers-reduced-motion: reduce) {
		.spot {
			transition: none;
		}
	}
	.panel {
		position: absolute;
		inset-inline-end: max(0.75rem, env(safe-area-inset-right));
		bottom: max(0.75rem, env(safe-area-inset-bottom));
		width: min(23rem, calc(100% - 1.5rem));
		height: min(18.5rem, 48dvh);
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}
	.panel[data-tour-corner='top-end'] {
		bottom: auto;
		top: max(0.75rem, env(safe-area-inset-top));
	}
	.panel[data-tour-corner='bottom-start'] {
		inset-inline-end: auto;
		inset-inline-start: max(0.75rem, env(safe-area-inset-left));
	}
	.panel[data-tour-corner='top-start'] {
		bottom: auto;
		top: max(0.75rem, env(safe-area-inset-top));
		inset-inline-end: auto;
		inset-inline-start: max(0.75rem, env(safe-area-inset-left));
	}
</style>
