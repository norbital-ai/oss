<script lang="ts">
	import { Cause, Clock, Effect } from 'effect';
	import { tick, onDestroy, onMount } from 'svelte';
	import type { Attachment } from 'svelte/attachments';
	import { fork } from '@norbital-ai/ui/effect';
	import {
		create_disclosure,
		create_dismiss,
		create_focus_trap,
		disclosure_slide,
		watch
	} from '@norbital-ai/ui/behaviors';
	import { Button, Icon, Timeline, type TimelineEntry } from '@norbital-ai/ui';
	import type { SyncStatus } from '../page/fuselage.ts';
	import type { ShellApi } from './api-types.ts';
	import {
		TOUR_SESSION_TTL_MS,
		clearSavedTour,
		loadSavedTour,
		saveTourState,
		type SavedTourState,
		type TourPlan,
		type TourPlanStep,
		type TourSurface,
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
		on_open,
		planner = true,
		admin,
		on_build,
		on_feedback,
		storageKey
	}: {
		api: ShellApi;
		locale: string;
		t: (key: string) => string;
		path: string;
		sync?: SyncStatus;
		present: (target: TourTarget | null, finish?: boolean, navigateTo?: string) => void;
		/** The walkthrough opens: the shell closes what would cover its targets (the Norbius sheet). */
		on_open?: () => void;
		/** Whether Norbius plans a goal; without it the launcher walks the overview ("show me around") at once. */
		planner?: boolean;
		/** Whether the member administers the workspace: a missing capability is theirs to build, else to ask for. */
		admin: boolean;
		/** Hands a goal no route reaches to Norbius as a build request; absent where the member cannot build. */
		on_build: ((goal: string) => void) | null;
		/** Opens Feedback for the workspace's administrators with the goal as its draft; absent where the host takes none. */
		on_feedback: ((draft: string) => void) | null;
		/** Member-scoped localStorage key for preserving tour state across accidental tab close/reload until End. */
		storageKey?: string | undefined;
	} = $props();
	const cn = $derived(locale.toLowerCase().startsWith('zh'));
	const randomTab = () =>
		Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
			byte.toString(16).padStart(2, '0')
		).join('');
	let tab = randomTab();
	type RoutePlan = Extract<typeof TourPlan.Type, { readonly outcome: 'route' | 'workaround' }>;
	type RejectedPlan = Extract<typeof TourPlan.Type, { readonly outcome: 'missing' | 'gibberish' }>;
	type TourPhase =
		| { readonly kind: 'idle' }
		| { readonly kind: 'prompting'; readonly surface: TourSurface; readonly expectedPath: string }
		| {
				readonly kind: 'planning';
				readonly surface: TourSurface;
				readonly expectedPath: string;
				readonly replanning: boolean;
		  }
		| { readonly kind: 'failed'; readonly surface: TourSurface; readonly message: string }
		| {
				readonly kind: 'rejected';
				readonly surface: TourSurface;
				readonly plan: RejectedPlan;
				readonly expectedPath: string;
		  }
		| {
				readonly kind: 'route-outline';
				readonly surface: TourSurface;
				readonly plan: RoutePlan;
				readonly expectedPath: string;
				readonly replanning: boolean;
				readonly moving: boolean;
		  }
		| {
				readonly kind: 'stepping';
				readonly surface: TourSurface;
				readonly plan: RoutePlan;
				readonly index: number;
				readonly rect: DOMRect | null;
				readonly expectedPath: string;
				readonly replanning: boolean;
				readonly moving: boolean;
		  };
	let phase = $state.raw<TourPhase>({ kind: 'idle' });
	const open = $derived(phase.kind !== 'idle' && phase.surface === 'open');
	const minimized = $derived(phase.kind !== 'idle' && phase.surface === 'minimized');
	const busy = $derived(
		phase.kind === 'planning' ||
			((phase.kind === 'route-outline' || phase.kind === 'stepping') && phase.moving)
	);
	const rect = $derived(phase.kind === 'stepping' && phase.surface === 'open' ? phase.rect : null);
	const expectedPath = $derived(
		phase.kind === 'idle' || phase.kind === 'failed' ? null : phase.expectedPath
	);
	const isMoving = $derived(
		(phase.kind === 'route-outline' || phase.kind === 'stepping') && phase.moving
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
	let stepsScrollEl = $state.raw<HTMLElement | undefined>(undefined);
	let overlay: HTMLElement | undefined,
		launcher: HTMLElement | null = null,
		endButton = $state.raw<HTMLButtonElement | undefined>(undefined);
	function overlapArea(
		a: {
			readonly left: number;
			readonly top: number;
			readonly right: number;
			readonly bottom: number;
		},
		b: {
			readonly left: number;
			readonly top: number;
			readonly right: number;
			readonly bottom: number;
		}
	): number {
		const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
		const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
		return x * y;
	}
	function choosePanelCorner(r: DOMRect): PanelCorner {
		const measured = panelEl?.getBoundingClientRect();
		const panelW = measured && measured.width > 0 ? measured.width : Math.min(368, innerWidth - 24);
		const panelH =
			measured && measured.height > 0 ? measured.height : Math.min(296, innerHeight * 0.48);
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
		const x = r.left + r.width / 2,
			y = r.top + r.height / 2;
		// every corner overlaps: one that leaves the target's centre clear, then the least overlap
		let best: PanelCorner = 'bottom-end';
		let bestArea = Infinity,
			bestCovers = true;
		for (const corner of CORNERS) {
			const box = boxFor(corner);
			const area = overlapArea(box, padded);
			if (area === 0) return corner;
			const covers = x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
			if ((bestCovers && !covers) || (covers === bestCovers && area < bestArea)) {
				best = corner;
				bestArea = area;
				bestCovers = covers;
			}
		}
		return best;
	}
	/** The panel takes its corner once per step and again on a resize, never per frame (it would flip as a target moves). */
	let placePanel = true;
	let frame = 0,
		down: HTMLElement | null = null,
		backdropDown = false,
		dismissOnClick = false;
	const pathnameOf = (value: string) => value.split(/[?#]/)[0] ?? '/';
	const pathname = () => pathnameOf(path);
	let recheck: (() => void) | null = null;
	const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
	/** The page is still answering its reads: a read skeleton (`aria-busy`) shows, or the live link is connecting. */
	const loading = () =>
		sync === 'connecting' ||
		document.querySelector('[aria-busy="true"]:not([data-tour-overlay] *)') !== null;
	/**
	 * The step's landmark, scrolled to the viewport's centre (clear of sticky bars) and uncovered: sought for 3 s, and up
	 * to 10 s while the page's reads still load. `null` when it never shows or a newer move took over.
	 */
	const landmark = (id: string, mine: number, here: () => boolean) =>
		Effect.gen(function* () {
			const started = performance.now();
			while (true) {
				yield* Effect.promise(nextFrame);
				if (mine !== serial) return null;
				const el = here() ? resolveLandmark(id) : null;
				el?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
				if (el && uncovered(el)) return el;
				const waited = performance.now() - started;
				if (waited >= 10_000 || (waited >= 3_000 && !loading())) return null;
			}
		});
	const unavailable = () =>
		cn
			? '此步骤已无法验证。请重新规划路线。'
			: 'This step could not be verified. Plan again from here.';
	function persist() {
		if (!storageKey) return;
		if (phase.kind === 'idle') {
			clearSavedTour(storageKey);
			return;
		}
		if (phase.kind === 'prompting' && goal.trim() === '') {
			clearSavedTour(storageKey);
			return;
		}
		if ((phase.kind === 'route-outline' || phase.kind === 'stepping') && phase.moving) return;
		const fallbackExpiry = Date.now() + TOUR_SESSION_TTL_MS;
		let savedPhase: SavedTourState['phase'];
		let savedGoal = goal;
		let savedRevision = revision;
		let savedExpiry = expires > Date.now() ? expires : fallbackExpiry;
		switch (phase.kind) {
			case 'prompting':
				savedPhase = {
					kind: 'prompting',
					surface: phase.surface,
					expectedPath: phase.expectedPath
				};
				savedRevision = 0;
				savedExpiry = fallbackExpiry;
				break;
			case 'planning':
				// An interrupted SSE plan restores to the prompt with the member's goal intact.
				savedPhase = {
					kind: 'prompting',
					surface: phase.surface,
					expectedPath: phase.expectedPath
				};
				savedGoal = asked || goal;
				savedRevision = 0;
				savedExpiry = fallbackExpiry;
				break;
			case 'failed':
				savedPhase = { kind: 'failed', surface: phase.surface, message: phase.message };
				savedRevision = 0;
				savedExpiry = fallbackExpiry;
				break;
			case 'rejected':
				savedPhase = {
					kind: 'rejected',
					surface: phase.surface,
					plan: phase.plan,
					expectedPath: phase.expectedPath
				};
				savedRevision = 0;
				savedExpiry = fallbackExpiry;
				break;
			case 'route-outline':
				savedPhase = {
					kind: 'route-outline',
					surface: phase.surface,
					plan: phase.plan,
					expectedPath: phase.expectedPath,
					replanning: phase.replanning
				};
				break;
			case 'stepping':
				savedPhase = {
					kind: 'stepping',
					surface: phase.surface,
					plan: phase.plan,
					index: phase.index,
					expectedPath: phase.expectedPath,
					replanning: phase.replanning
				};
				break;
		}
		saveTourState(storageKey, {
			version: 1,
			tab,
			goal: savedGoal,
			asked,
			revision: savedRevision,
			originPath: originPath || path,
			expiresAt: savedExpiry,
			phase: savedPhase
		});
	}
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
	function stop(restoreFocus = true, finish = false) {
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
		goal = '';
		asked = '';
		expires = 0;
		if (storageKey) clearSavedTour(storageKey);
		if (restoreFocus) {
			void tick().then(() => {
				if (open) return;
				if (destination?.isConnected) destination.focus({ preventScroll: true });
				if (document.activeElement !== destination || !destination) launcher?.focus();
			});
		}
	}
	function minimize(restoreFocus = true) {
		if (phase.kind === 'idle' || phase.surface === 'minimized') return;
		if (phase.kind === 'prompting' && goal.trim() === '') {
			stop(restoreFocus);
			return;
		}
		if (phase.kind === 'stepping') {
			clear();
			present(null, true);
		}
		panelCorner = 'bottom-end';
		phase = { ...phase, surface: 'minimized' };
		persist();
		if (restoreFocus) {
			void tick().then(() => {
				if (!open) launcher?.focus();
			});
		}
	}
	function resumeStep() {
		if (phase.kind !== 'stepping') return;
		const mine = ++serial,
			route = phase.plan,
			stepIndex = phase.index,
			targetPath = phase.expectedPath,
			wasReplanning = phase.replanning,
			session = route.session;
		if (Date.now() >= expires) {
			paused();
			return;
		}
		phase = { ...phase, surface: 'open', rect: null, moving: true };
		clear();
		fork(
			Effect.gen(function* () {
				const answer = yield* api.tourMove({
					session,
					tab,
					revision,
					path: pathnameOf(targetPath),
					direction: 'check'
				});
				if (mine !== serial) return;
				const dest = answer.target;
				if (
					!dest ||
					phase.kind !== 'stepping' ||
					phase.plan !== route ||
					answer.index !== stepIndex ||
					route.steps[stepIndex]?.id !== dest.id
				) {
					paused();
					return;
				}
				present(dest, false, targetPath !== path ? targetPath : undefined);
				yield* Effect.promise(() => tick());
				const el = yield* landmark(dest.id, mine, () => path === targetPath);
				if (mine !== serial) return;
				if (!el || path !== targetPath) {
					paused();
					return;
				}
				const nextSurface = phase.kind === 'stepping' ? phase.surface : 'open';
				phase = {
					kind: 'stepping',
					surface: nextSurface,
					plan: route,
					index: stepIndex,
					rect: null,
					expectedPath: targetPath,
					replanning: wasReplanning,
					moving: false
				};
				persist();
				if (nextSurface === 'open') {
					watchTarget(dest.id, el);
					endButton?.focus({ preventScroll: true });
				}
			}).pipe(
				Effect.catch((cause) =>
					Effect.sync(() => {
						if (mine === serial) {
							if (billingPause(cause)) stop();
							else {
								console.warn('[tour] step restore failed', cause);
								paused();
							}
						}
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						if (mine === serial && phase.kind === 'stepping' && phase.moving) {
							phase = { ...phase, moving: false };
							persist();
						}
					})
				)
			)
		);
	}
	function restore() {
		if (phase.kind === 'idle' || phase.surface === 'open') return;
		on_open?.();
		if ((phase.kind === 'route-outline' || phase.kind === 'stepping') && Date.now() >= expires) {
			phase = { ...phase, surface: 'open' };
			paused();
			return;
		}
		phase = { ...phase, surface: 'open' };
		persist();
		if (phase.kind === 'stepping') {
			resumeStep();
			return;
		}
		if (phase.kind === 'route-outline' && path !== phase.expectedPath) {
			present(null, false, phase.expectedPath);
		}
		void tick().then(() => {
			if (!open) return;
			if (phase.kind === 'prompting') document.getElementById('tour-goal')?.focus();
			else endButton?.focus({ preventScroll: true });
		});
	}
	function paused(message = unavailable()) {
		const surface: TourSurface = phase.kind === 'idle' ? 'open' : phase.surface;
		serial++;
		clear();
		discard('unavailable');
		present(null);
		panelCorner = 'bottom-end';
		phase = { kind: 'failed', surface, message };
		persist();
	}
	watch(
		() => path,
		(current) => {
			if (open && expectedPath !== null && current !== expectedPath && !isMoving) paused();
			else if (open) recheck?.();
		},
		{ lazy: true }
	);
	// Changes to the member's grants close the live link, whose next hello admits the new authority.
	watch(
		() => sync,
		(state) => {
			if (state === 'live' && open) recheck?.();
		},
		{ lazy: true }
	);
	function scrollActiveStep() {
		const container = stepsScrollEl;
		if (!container) return;
		const activeItem = container.querySelector<HTMLElement>(
			'[data-timeline-entry][data-status="active"]'
		);
		if (!activeItem) return;
		const containerRect = container.getBoundingClientRect();
		const itemRect = activeItem.getBoundingClientRect();
		const itemTop = itemRect.top - containerRect.top + container.scrollTop;
		const targetTop = Math.max(0, itemTop - (container.clientHeight - itemRect.height) / 2);
		const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
		container.scrollTo({ top: targetTop, behavior: reduced ? 'instant' : 'smooth' });
	}
	watch(
		[() => open, () => (phase.kind === 'stepping' ? phase.index : -1)],
		([isOpen, stepIndex]) => {
			if (!isOpen || stepIndex < 0) return;
			void tick().then(() => scrollActiveStep());
		}
	);
	onMount(() => {
		if (!storageKey || phase.kind !== 'idle') return;
		const saved = loadSavedTour(storageKey);
		if (!saved) return;
		tab = saved.tab;
		goal = saved.goal;
		asked = saved.asked;
		revision = saved.revision;
		originPath = saved.originPath;
		expires = saved.expiresAt;
		switch (saved.phase.kind) {
			case 'prompting':
			case 'failed':
			case 'rejected':
				phase = saved.phase;
				break;
			case 'route-outline':
				phase = { ...saved.phase, moving: false };
				if (saved.phase.surface === 'open' && path !== saved.phase.expectedPath) {
					present(null, false, saved.phase.expectedPath);
				}
				break;
			case 'stepping':
				phase = { ...saved.phase, rect: null, moving: false };
				if (saved.phase.surface === 'open') resumeStep();
				break;
		}
	});
	onDestroy(() => {
		// Unmounting (e.g. tab close or reload) must preserve state unless the member explicitly clicks End.
		serial++;
		clear();
	});
	function watchTarget(id: string, element: HTMLElement) {
		/** Since when the target has been gone, covered or off-screen: a moment of it (a toast, a live row shift) is no pause. */
		let lost: number | null = null;
		placePanel = true;
		const measure = () => {
			if (phase.kind !== 'stepping' || phase.surface !== 'open') return;
			if (Date.now() >= expires) {
				paused();
				return;
			}
			// a landmark the page mounted again is the same step's target
			const current = resolveLandmark(id);
			if (current !== null && current !== element) target = element = current;
			if (current === null || !uncovered(element)) {
				const now = performance.now();
				if (lost === null) {
					lost = now;
					current?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
				} else if (now - lost >= 500) {
					paused();
					return;
				}
			} else lost = null;
			if (element.isConnected) {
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
					spotRadius =
						Number.isFinite(parsed) && parsed > 0 ? `${Math.round(parsed + 2)}px` : '0.5rem';
				}
				if (placePanel) {
					placePanel = false;
					const nextCorner = choosePanelCorner(r);
					if (nextCorner !== panelCorner) panelCorner = nextCorner;
				}
			}
			frame = requestAnimationFrame(measure);
		};
		const mine = serial;
		let checking = false;
		let pending = false;
		const check = () => {
			if (mine !== serial || phase.kind !== 'stepping' || phase.surface !== 'open') return;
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
		phase = { kind: 'planning', surface: 'open', expectedPath: path, replanning };
		planSteps = [];
		planStepsDisclosure.show();
		asked = goal.trim();
		persist();
		fork(
			Effect.gen(function* () {
				yield* Effect.promise(() => tick());
				if (mine !== serial) return;
				if (open) endButton?.focus();
				asked = goal.trim();
				// no goal is the overview, which the host plans from the member's reachable targets with no model
				const response = yield* api.tourPlan(
					{ tab, locale, page: pathname(), goal: asked },
					(step) => {
						if (mine === serial) upsertPlanStep(step);
					}
				);
				if (mine !== serial) {
					if (response.outcome === 'route' || response.outcome === 'workaround')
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
				const surface: TourSurface = phase.kind === 'planning' ? phase.surface : 'open';
				planStepsDisclosure.hide();
				expires = (yield* Clock.currentTimeMillis) + TOUR_SESSION_TTL_MS;
				// Desktop chrome is already mounted. Hidden future menus and routes are checked after their reveal.
				if (response.outcome !== 'route' && response.outcome !== 'workaround') {
					phase = { kind: 'rejected', surface, plan: response, expectedPath: originPath };
					persist();
					return;
				}
				if (
					surface === 'open' &&
					response.checks.some(
						(check) =>
							(!check.sidebar || matchMedia('(min-width:48rem)').matches) &&
							!resolveLandmark(check.id)
					)
				) {
					phase = {
						kind: 'route-outline',
						surface,
						plan: response,
						expectedPath: originPath,
						replanning,
						moving: false
					};
					paused();
					return;
				}
				phase = {
					kind: 'route-outline',
					surface,
					plan: response,
					expectedPath: originPath,
					replanning,
					moving: false
				};
				persist();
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
									const surface: TourSurface = phase.kind === 'planning' ? phase.surface : 'open';
									phase = {
										kind: 'failed',
										surface,
										message: cn
											? '找不到可用的路线。请尝试其他目标。'
											: 'Norbius could not prepare an available route. Try another goal.'
									};
									persist();
								}
							})
				)
			)
		);
	}
	/**
	 * The shell's launcher (no goal) opens the walkthrough at its question, restoring a tour under way; without a planner it
	 * walks the overview at once. Norbius chat passes a goal (empty: "show me around") and planning starts at once.
	 */
	export function start(initialGoal?: string) {
		launcher = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		on_open?.();
		// what covered the page has closed (Norbius drops `?agent=` from the URL): plan from the settled path
		void tick().then(() => {
			if (initialGoal === undefined && phase.kind !== 'idle') {
				if (phase.surface === 'minimized') restore();
				return;
			}
			again();
			goal = (initialGoal ?? '').trim().slice(0, 600);
			if (initialGoal !== undefined || !planner) {
				prepare();
				return;
			}
			persist();
			void tick().then(() => {
				document.getElementById('tour-goal')?.focus();
			});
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
		phase = { kind: 'prompting', surface: 'open', expectedPath: path };
		planSteps = [];
		planStepsDisclosure.hide();
		goal = '';
		asked = '';
		expires = 0;
		persist();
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
				const el = yield* landmark(dest.id, mine, () => true);
				if (mine !== serial) return;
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
				const nextSurface: TourSurface =
					phase.kind === 'route-outline' || phase.kind === 'stepping' ? phase.surface : 'open';
				phase = {
					kind: 'stepping',
					surface: nextSurface,
					plan: route,
					index: ack.index,
					rect: null,
					expectedPath: nextUrl,
					replanning: wasReplanning,
					moving: false
				};
				persist();
				if (nextSurface === 'open') {
					watchTarget(dest.id, el);
					endButton?.focus({ preventScroll: true });
				}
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
						) {
							phase = { ...phase, moving: false };
							persist();
						}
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
		on_dismiss: () => minimize()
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
	const bindMinimized: Attachment<HTMLElement> = (el) => {
		el.showPopover?.();
		return () => {
			el.hidePopover?.();
		};
	};
	const minimizedSummary = $derived.by(() => {
		switch (phase.kind) {
			case 'idle':
				return '';
			case 'planning':
				return cn ? '正在规划…' : 'Planning…';
			case 'stepping':
				return cn
					? `第 ${phase.index + 1}/${phase.plan.steps.length} 步`
					: `Step ${phase.index + 1} of ${phase.plan.steps.length}`;
			case 'route-outline':
				return cn
					? `共 ${phase.plan.steps.length} 步`
					: `${phase.plan.steps.length} ${phase.plan.steps.length === 1 ? 'step' : 'steps'}`;
			case 'prompting':
				return cn ? '草稿' : 'Draft';
			case 'rejected':
			case 'failed':
				return cn ? '已暂停' : 'Paused';
		}
	});
</script>

<svelte:document
	onvisibilitychange={() => {
		if (!document.hidden && open) recheck?.();
	}}
/>
<svelte:window
	onpageshow={(event) => {
		if (event.persisted && open) recheck?.();
	}}
	onresize={() => {
		placePanel = true;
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
				if (dismissOnClick) minimize();
			}}
		></div>
		{#if rect}
			<div
				class="spot animate-[norbital-fade-in_var(--motion-fast)_var(--ease-out)] motion-reduce:animate-none"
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
			<div class="flex shrink-0 items-center justify-between gap-2">
				<strong>Norbius</strong>
				<div class="flex items-center gap-1">
					<button
						type="button"
						class="rounded px-2 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2"
						onclick={() => minimize()}
					>
						{cn ? '收起' : 'Minimize'}
					</button>
					<button
						bind:this={endButton}
						type="button"
						class="rounded px-2 py-1 text-sm focus-visible:ring-2"
						onclick={() => stop()}
					>
						{cn ? '结束' : 'End'}
					</button>
				</div>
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
								<div
									in:disclosure_slide
									id={planStepsDisclosure.content_attrs().id}
									class="mt-2 min-h-0 flex-1 overflow-y-auto pr-1"
								>
									{@render planTimeline()}
								</div>
							{/if}
						{:else}
							<p
								class="inline-flex h-5 shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
							>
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
								<span>{cn ? `步骤（${planSteps.length}）` : `Steps (${planSteps.length})`}</span>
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
						{#if planner}<Button variant="outline" onclick={again}>
								{cn ? '换个问题' : 'Ask something else'}
							</Button>{/if}
						<Button onclick={retry}>{cn ? '重新规划' : 'Plan again'}</Button>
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
							{cn ? '您想做什么？' : 'What would you like to do?'}
						</label>
						<input
							id="tour-goal"
							class="mt-2 h-8 min-w-0 rounded-md border border-input bg-background px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
							placeholder={cn ? '例如：为员工提交报销' : 'For example: record a claim for someone'}
							bind:value={goal}
							oninput={() => persist()}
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
						{#if rejected.message}<p class="mt-1 text-muted-foreground wrap-anywhere">
								{rejected.message}
							</p>{/if}
						{#if build}
							<p class="mt-2 text-muted-foreground">
								{cn
									? '作为管理员，您可以让 Norbius 在工作区中构建它。'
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
					<p
						class="mb-2 h-4 shrink-0 truncate text-xs leading-4 text-muted-foreground tabular-nums"
					>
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
					<div
						bind:this={stepsScrollEl}
						class="min-h-0 flex-1 overflow-y-auto pr-1"
						data-tour-steps
					>
						{#if routePlan.outcome === 'workaround' && stepIndex < 0}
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
								? '结束导览后，您可以自行操作此控件。'
								: 'Finish the tour to use this control yourself.'}
						{/if}
					</p>
					<div class="mt-3 flex shrink-0 justify-end gap-2">
						{#if stepIndex < 0 && planner}<Button variant="outline" disabled={busy} onclick={again}>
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
{:else if minimized}
	<div
		popover="manual"
		{@attach bindMinimized}
		data-tour-minimized
		class="tour-minimized animate-[norbital-fade-in_var(--motion-fast)_var(--ease-out)] motion-reduce:animate-none flex max-w-[calc(100vw-1.5rem)] items-center gap-1 rounded-full border border-border bg-popover p-1 pl-3 text-sm text-popover-foreground shadow-deep"
		role="region"
		aria-label={cn ? '已收起的 Norbius 导览' : 'Minimized Norbius walkthrough'}
	>
		<button
			type="button"
			class="inline-flex min-w-0 items-center gap-2 rounded-full py-1 pr-2 text-left focus-visible:ring-2"
			onclick={() => restore()}
		>
			{#if phase.kind === 'planning'}
				<Icon
					name="lucide:loader-circle"
					class="size-3.5 shrink-0 animate-spin text-muted-foreground"
				/>
			{:else}
				<Icon name="lucide:compass" class="size-3.5 shrink-0 text-primary" />
			{/if}
			<span class="shrink-0 font-medium">Norbius</span>
			<span class="truncate text-xs text-muted-foreground tabular-nums">{minimizedSummary}</span>
		</button>
		<button
			type="button"
			class="shrink-0 rounded-full px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2"
			onclick={() => stop()}
		>
			{cn ? '结束' : 'End'}
		</button>
	</div>
{/if}

<style>
	.tour-minimized {
		position: fixed;
		inset: auto;
		inset-inline-end: max(0.75rem, env(safe-area-inset-right));
		bottom: max(0.75rem, env(safe-area-inset-bottom));
		margin: 0;
	}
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
		/* it tracks its target frame by frame, never trailing it: the step's new spot fades in instead */
		box-shadow: 0 0 0 200vmax rgb(0 0 0 / 0.56);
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
