import { expect, it, vi } from '@effect/vitest';
import { Deferred, Effect, Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { page } from 'vitest/browser';
import { flushSync, mount, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import NavigationTour from './support/tour-navigation.svelte';
import type { SyncStatus } from '../src/page/fuselage.ts';
import {
	TourSessions,
	type TourPlan,
	type TourPlanStep,
	type TourTarget
} from '../src/shell/tour.ts';
import Tour from '../src/shell/Tour.svelte';
import { primaryTabAnchor, resolveLandmark, tourAnchor } from '../src/shell/tour-dom.ts';
import { shell_api } from '../src/shell/runtime.ts';
import type { TourMove } from '../src/shell/tour.ts';
import { ShellError } from '../src/shell/api-types.ts';
import './support/shell.css';

it('keeps the primary tab targeted when its page mounts nested metrics tabs', () => {
	const root = document.createElement('div');
	root.innerHTML = `
		<div role="tablist" data-tabs-variant="default"><button role="tab" aria-selected="true">Metrics</button></div>
		<section role="tabpanel"><div role="tablist" data-tabs-variant="underline">
			<button role="tab" aria-selected="true">Runtime</button>
		</div></section>`;
	document.body.append(root);
	const unregister = primaryTabAnchor('command-center')(root);
	try {
		expect(resolveLandmark('command-center')?.textContent).toBe('Metrics');
		root.querySelector('[aria-selected]')?.setAttribute('aria-selected', 'false');
		expect(resolveLandmark('command-center')).toBeNull();
	} finally {
		unregister?.();
		root.remove();
	}
});

it('points at what a hidden landmark folded into, and at the landmark itself wherever it shows', () => {
	const root = document.createElement('div');
	root.innerHTML = `
		<button id="scope">Scope</button>
		<div hidden data-folded-into="scope">
			<button id="details">Details</button>
			<div hidden data-folded-into="details"><div data-picker>Picker</div></div>
		</div>
		<div hidden><div data-own>Hidden by the page</div></div>`;
	document.body.append(root);
	const find = (selector: string) => {
		const found = root.querySelector<HTMLElement>(selector);
		if (found === null) throw new Error(selector);
		return found;
	};
	const ends = [tourAnchor('picker')(find('[data-picker]')), tourAnchor('own')(find('[data-own]'))];
	try {
		// a fold in a fold: the outer control is the one on screen
		expect(resolveLandmark('picker')?.id).toBe('scope');
		expect(resolveLandmark('own')).toBeNull();
		const second = document.createElement('div');
		second.textContent = 'Picker';
		root.append(second);
		ends.push(tourAnchor('picker')(second));
		expect(resolveLandmark('picker')).toBe(second);
		second.hidden = true;
		expect(resolveLandmark('picker')?.id).toBe('scope');
		for (const fold of root.querySelectorAll<HTMLElement>('[data-folded-into]'))
			fold.hidden = false;
		expect(resolveLandmark('picker')).toBe(find('[data-picker]'));
	} finally {
		for (const end of ends) end?.();
		root.remove();
	}
});

type Plan =
	| { outcome: 'route' }
	| { outcome: 'workaround'; note: string }
	| { outcome: 'missing' | 'gibberish'; message: string };
async function setup(
	mounted: boolean,
	plan: Plan = { outcome: 'route' },
	member: {
		admin?: boolean;
		on_build?: (goal: string) => void;
		on_feedback?: (draft: string) => void;
	} = {}
) {
	await page.viewport(1100, 780);
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const container = document.createElement('div');
	const button = document.createElement('button');
	button.textContent = 'Open menu';
	button.style.cssText = 'position:fixed;left:100px;top:80px;width:120px;height:48px';
	document.body.replaceChildren(container, button);
	const write = vi.fn(),
		present = vi.fn();
	button.onclick = write;
	const remove = mounted ? tourAnchor('more')(button) : undefined;
	const api = shell_api(async () => Response.json(null));
	const moves: string[] = [];
	const link = new SvelteMap<string, SyncStatus>([['status', 'live']]);
	let revoked = false;
	const view = mount(Tour, {
		target: container,
		props: {
			locale: 'en',
			path: '/',
			get sync() {
				return link.get('status') ?? 'idle';
			},
			t: (k: string) => k,
			present,
			admin: member.admin ?? false,
			on_build: member.on_build ?? null,
			on_feedback: member.on_feedback ?? null,
			api: {
				...api,
				tourPlan: () =>
					Effect.succeed(
						plan.outcome !== 'route' && plan.outcome !== 'workaround'
							? plan
							: {
									...plan,
									session: 'test',
									checks: [{ id: 'more', sidebar: true }],
									steps: [
										{ id: 'more', caption: 'Open More' },
										{ id: 'link:organization', caption: 'Organization' }
									]
								}
					),
				tourMove: (m: typeof TourMove.Type) => {
					moves.push(m.direction);
					if ((m.direction === 'next' && m.revision === 2) || (m.direction === 'check' && revoked))
						return Effect.fail(
							new ShellError({ status: 403, code: 'forbidden', message: 'Access changed' })
						);
					return Effect.succeed({
						index: 0,
						revision: m.direction === 'check' ? m.revision : m.revision + 1,
						target: { id: 'more', label: 'More' }
					});
				}
			}
		}
	});
	return {
		write,
		present,
		moves,
		sync: (status: SyncStatus) => flushSync(() => link.set('status', status)),
		revoke: () => {
			revoked = true;
		},
		start: () => view.start(),
		ask: async (goal: string) => {
			view.start();
			await page.getByRole('textbox', { name: 'What would you like to do?' }).fill(goal);
			await page.getByRole('button', { name: 'Plan' }).click();
		},
		cleanup: async () => {
			await unmount(view);
			remove?.();
			container.remove();
			button.remove();
			await dispose();
		}
	};
}

it('rejects an unmounted shell trigger before offering Start', async () => {
	const f = await setup(false);
	try {
		await f.ask('Show me the organization settings');
		await expect
			.element(page.getByText('This step could not be verified.', { exact: false }))
			.toBeVisible();
		expect(document.querySelector('[data-tour-overlay] .spot')).toBeNull();
		expect(f.moves).not.toContain('next');
		await expect.element(page.getByRole('button', { name: 'Start' })).not.toBeInTheDocument();
	} finally {
		await f.cleanup();
	}
});

it('pauses on a denied Next and never activates the highlighted control', async () => {
	const f = await setup(true);
	try {
		await f.ask('Show me the organization settings');
		await page.getByRole('button', { name: 'Start' }).click();
		await expect.element(page.getByText('Step 1 of 2')).toBeVisible();
		await page.getByRole('button', { name: 'Next' }).click();
		await expect
			.element(page.getByText('This step could not be verified.', { exact: false }))
			.toBeVisible();
		expect(f.write).not.toHaveBeenCalled();
		expect(f.present.mock.calls.filter(([t]) => t).map(([t]) => t.id)).toEqual(['more']);
		expect(document.querySelector('[data-tour-overlay] .spot')).toBeNull();
	} finally {
		await f.cleanup();
	}
});

it('revalidates the displayed step when the live connection returns and the tab becomes visible', async () => {
	const f = await setup(true);
	try {
		await f.ask('Show me the organization settings');
		await page.getByRole('button', { name: 'Start' }).click();
		await expect.element(page.getByText('Step 1 of 2')).toBeVisible();
		expect(f.moves).toEqual(['next', 'ack']);
		f.sync('connecting');
		expect(f.moves).toEqual(['next', 'ack']);
		f.sync('live');
		await expect.poll(() => f.moves).toEqual(['next', 'ack', 'check']);
		f.revoke();
		document.dispatchEvent(new Event('visibilitychange'));
		await expect
			.element(page.getByText('This step could not be verified.', { exact: false }))
			.toBeVisible();
		expect(f.moves).toEqual(['next', 'ack', 'check', 'check', 'end']);
		expect(document.querySelector('[data-tour-overlay] .spot')).toBeNull();
	} finally {
		await f.cleanup();
	}
});

it.each([390, 1100])(
	'reveals the real Organization menu item in a %i pixel viewport',
	async (width) => {
		await page.viewport(width, 780);
		const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
		const host = document.createElement('div');
		document.body.replaceChildren(host);
		const visited = vi.fn();
		const targets: TourTarget[] = [
			{ id: 'more', label: 'More' },
			{ id: 'link:organization', label: 'Organization', menu: 'more' }
		];
		const api = {
			...shell_api(async () => Response.json(null)),
			tourPlan: () =>
				Effect.succeed({
					outcome: 'route' as const,
					session: 'menu',
					checks: [{ id: 'more', sidebar: true }],
					steps: targets.map((t) => ({ id: t.id, caption: t.label }))
				}),
			tourMove: (m: typeof TourMove.Type) => {
				const index = m.direction === 'back' || m.revision < 2 ? 0 : 1;
				return Effect.succeed({ index, revision: m.revision + 1, target: targets[index] ?? null });
			}
		};
		const view = mount(NavigationTour, { target: host, props: { api, visited } });
		try {
			// the launcher is bound once the mount has flushed
			flushSync();
			view.start();
			await page.getByRole('button', { name: 'Just show me around' }).click();
			await page.getByRole('button', { name: 'Start' }).click();
			await page.getByRole('button', { name: 'Next' }).click();
			await expect.element(page.getByText('Step 2 of 2')).toBeVisible();
			await expect.element(page.getByRole('link', { name: 'Organization' })).toBeVisible();
			expect(visited).not.toHaveBeenCalled();
			await page.getByRole('button', { name: 'Finish' }).click();
			await expect
				.element(page.getByRole('dialog', { name: 'Norbius walkthrough' }))
				.not.toBeInTheDocument();
			await expect.element(page.getByRole('link', { name: 'Organization' })).toBeVisible();
			expect(visited).not.toHaveBeenCalled();
		} finally {
			await unmount(view);
			host.remove();
			await dispose();
		}
	}
);

it('opens at the question and, once planned, shows the route instead of asking again', async () => {
	const f = await setup(true);
	try {
		f.start();
		await expect
			.element(page.getByRole('textbox', { name: 'What would you like to do?' }))
			.toBeVisible();
		await expect.element(page.getByRole('button', { name: 'Start' })).not.toBeInTheDocument();
		await f.ask('Show me the organization settings');
		await expect.element(page.getByText('Goal: Show me the organization settings')).toBeVisible();
		await expect.element(page.getByRole('list', { name: 'Route' })).toBeVisible();
		await expect.element(page.getByRole('textbox')).not.toBeInTheDocument();
		await page.getByRole('button', { name: 'Ask something else' }).click();
		await expect
			.element(page.getByRole('textbox', { name: 'What would you like to do?' }))
			.toHaveValue('');
	} finally {
		await f.cleanup();
	}
});

it('says plainly that there is no direct way only for workaround outcomes, never direct routes', async () => {
	const direct = await setup(true, { outcome: 'route' });
	try {
		await direct.ask('Show me around');
		await expect.element(page.getByRole('button', { name: 'Start' })).toBeVisible();
		expect(document.querySelector('[data-tour-note]')).toBeNull();
	} finally {
		await direct.cleanup();
	}
	const f = await setup(true, {
		outcome: 'workaround',
		note: 'Open More and use Organization instead.'
	});
	try {
		await f.ask('Rename the workspace from the dashboard');
		await expect.element(page.getByText('There’s no direct way to do this here.')).toBeVisible();
		await expect.element(page.getByText('Open More and use Organization instead.')).toBeVisible();
		expect(f.moves).not.toContain('next');
		await page.getByRole('button', { name: 'Start' }).click();
		await expect.element(page.getByText('Step 1 of 2')).toBeVisible();
	} finally {
		await f.cleanup();
	}
});

it('hands a missing capability to an administrator to build and to a member as feedback', async () => {
	const built: string[] = [],
		asked: string[] = [];
	const admin = await setup(
		true,
		{ outcome: 'missing', message: 'There is no inventory yet.' },
		{
			admin: true,
			on_build: (goal) => built.push(goal),
			on_feedback: (draft) => asked.push(draft)
		}
	);
	try {
		await admin.ask('Track stock levels');
		await expect.element(page.getByText('This workspace can’t do that yet.')).toBeVisible();
		await page.getByRole('button', { name: 'Build it with Norbius' }).click();
		expect(built).toEqual(['Track stock levels']);
		await expect
			.element(page.getByRole('dialog', { name: 'Norbius walkthrough' }))
			.not.toBeInTheDocument();
	} finally {
		await admin.cleanup();
	}
	const member = await setup(
		true,
		{ outcome: 'missing', message: 'There is no inventory yet.' },
		{
			on_build: (goal) => built.push(goal),
			on_feedback: (draft) => asked.push(draft)
		}
	);
	try {
		await member.ask('Track stock levels');
		await expect
			.element(page.getByRole('button', { name: 'Build it with Norbius' }))
			.not.toBeInTheDocument();
		await page.getByRole('button', { name: 'Ask your administrator' }).click();
		expect(asked).toEqual(['Track stock levels']);
	} finally {
		await member.cleanup();
	}
});

it('offers nothing but its reason for gibberish', async () => {
	const f = await setup(
		true,
		{ outcome: 'gibberish', message: 'That is not a request.' },
		{
			admin: true,
			on_build: () => {},
			on_feedback: () => {}
		}
	);
	try {
		await f.ask('asdf qwer zxcv');
		await expect.element(page.getByText('Norbius can’t help with that.')).toBeVisible();
		await expect.element(page.getByText('That is not a request.')).toBeVisible();
		await expect.element(page.getByRole('button', { name: 'Start' })).not.toBeInTheDocument();
		await expect
			.element(page.getByRole('button', { name: 'Build it with Norbius' }))
			.not.toBeInTheDocument();
		await expect
			.element(page.getByRole('button', { name: 'Send feedback' }))
			.not.toBeInTheDocument();
		expect(f.moves).toEqual([]);
	} finally {
		await f.cleanup();
	}
});

it('Norbius starts the same walkthrough with the person’s goal and plans it at once', async () => {
	await page.viewport(1100, 780);
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const container = document.body.appendChild(document.createElement('div'));
	const goals: string[] = [];
	const api = shell_api(async () => Response.json(null));
	const view = mount(Tour, {
		target: container,
		props: {
			locale: 'en',
			path: '/',
			t: (k: string) => k,
			present: () => {},
			admin: false,
			on_build: null,
			on_feedback: null,
			api: {
				...api,
				tourPlan: (input: { readonly goal: string }) => {
					goals.push(input.goal);
					return Effect.succeed({
						outcome: 'route' as const,
						session: 'agent',
						checks: [],
						steps: [{ id: 'more', caption: 'Open More' }]
					});
				}
			}
		}
	});
	try {
		view.start('Where do I enter trials?');
		await expect.element(page.getByRole('button', { name: 'Start' })).toBeVisible();
		await expect.element(page.getByText('Goal: Where do I enter trials?')).toBeVisible();
		expect(goals).toEqual(['Where do I enter trials?']);
		await expect.element(page.getByRole('textbox')).not.toBeInTheDocument();
	} finally {
		await unmount(view);
		container.remove();
		await dispose();
	}
});

it('streams live planning steps while Norbius prepares a route and collapses them once ready', async () => {
	await page.viewport(1100, 780);
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const container = document.body.appendChild(document.createElement('div'));
	const deferred = Deferred.makeUnsafe<typeof TourPlan.Type>();
	let emitStep: ((step: TourPlanStep) => void) | undefined;
	const api = shell_api(async () => Response.json(null));
	const view = mount(Tour, {
		target: container,
		props: {
			locale: 'en',
			path: '/',
			t: (k: string) => k,
			present: () => {},
			admin: false,
			on_build: null,
			on_feedback: null,
			api: {
				...api,
				tourPlan: (_input: unknown, onStep?: (step: TourPlanStep) => void) => {
					emitStep = onStep;
					return Deferred.await(deferred);
				}
			}
		}
	});
	try {
		view.start();
		await page.getByRole('textbox').fill('Where do I edit pricing floors?');
		await page.getByRole('button', { name: 'Plan' }).click();
		await expect.element(page.getByText('Planning a route…')).toBeVisible();
		const panelBox = () => {
			const rect = document.querySelector('[data-tour-overlay] .panel')?.getBoundingClientRect();
			return rect
				? { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
				: null;
		};
		const initialBox = panelBox();
		expect(initialBox).not.toBeNull();
		emitStep?.({ id: 'surface', label: 'Checked 12 reachable destinations', status: 'done' });
		emitStep?.({
			id: 'draft',
			label: 'Drafting walkthrough steps…',
			detail: 'Pricing floors',
			status: 'running'
		});
		await expect.element(page.getByText('Checked 12 reachable destinations')).toBeVisible();
		await expect.element(page.getByText('Pricing floors')).toBeVisible();
		expect(panelBox()).toEqual(initialBox);
		// collapsing hides the detailed list while keeping the active status button visible
		await page.getByRole('button', { name: 'Drafting walkthrough steps…' }).click();
		expect(document.querySelector('[data-tour-plan-steps]')).toBeNull();
		expect(panelBox()).toEqual(initialBox);
		Deferred.doneUnsafe(
			deferred,
			Effect.succeed({
				outcome: 'route',
				session: 'streamed',
				checks: [],
				steps: [{ id: 'more', caption: 'Open More' }]
			})
		);
		await expect.element(page.getByRole('button', { name: 'Start' })).toBeVisible();
		expect(document.querySelector('[data-tour-plan-steps]')).toBeNull();
		expect(panelBox()).toEqual(initialBox);
	} finally {
		await unmount(view);
		container.remove();
		await dispose();
	}
});

it('repeats from the original page, restores previous pages on Back, and stays at the destination on Finish', async () => {
	await page.viewport(1100, 780);
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const container = document.createElement('div');
	const moreBtn = document.createElement('button');
	moreBtn.textContent = 'More';
	moreBtn.style.cssText = 'position:fixed;left:40px;top:80px;width:90px;height:40px';
	const settingsHeading = document.createElement('h1');
	settingsHeading.textContent = 'Integrations';
	settingsHeading.style.cssText = 'position:fixed;left:200px;top:80px;width:160px;height:40px';
	document.body.replaceChildren(container, moreBtn, settingsHeading);
	const removeMore = tourAnchor('more')(moreBtn);
	const removeEnvoys = tourAnchor('envoys')(settingsHeading);
	const targets: TourTarget[] = [
		{ id: 'more', label: 'More' },
		{
			id: 'envoys',
			label: 'Envoys',
			parent: 'more',
			path: '/settings/integrations',
			panel: 'envoys'
		}
	];
	const sessions = new TourSessions();
	const routeState = new SvelteMap<string, string>([['path', '/app/dashboard?tab=sales']]);
	let planCalls = 0;
	const api = shell_api(async () => Response.json(null));
	const view = mount(Tour, {
		target: container,
		props: {
			locale: 'en',
			get path() {
				return routeState.get('path') ?? '/';
			},
			t: (k: string) => k,
			present: (target: TourTarget | null, finish = false, navigateTo?: string) => {
				if (finish) return;
				const dest = target?.path ?? navigateTo;
				if (dest) flushSync(() => routeState.set('path', dest));
			},
			admin: true,
			on_build: null,
			on_feedback: null,
			api: {
				...api,
				tourPlan: (input: { readonly tab: string; readonly page: string }) => {
					planCalls++;
					const steps = [
						{ id: 'more', caption: 'Open More' },
						{ id: 'envoys', caption: 'Manage Envoys' }
					];
					sessions.start('rep', 'member', input.tab, steps, Date.now(), input.page);
					return Effect.succeed({
						outcome: 'route' as const,
						session: 'rep',
						checks: [{ id: 'more', sidebar: true }],
						steps
					});
				},
				tourMove: (m: typeof TourMove.Type) => {
					const position = sessions.move('member', m, targets, Date.now());
					return position
						? Effect.succeed(position)
						: Effect.fail(new ShellError({ status: 403, code: 'forbidden', message: 'Denied' }));
				}
			}
		}
	});
	try {
		view.start();
		await page.getByRole('textbox').fill('Show me envoys');
		await page.getByRole('button', { name: 'Plan' }).click();
		await expect.element(page.getByRole('button', { name: 'Start' })).toBeVisible();
		const panelBox = () => {
			const rect = document.querySelector('[data-tour-overlay] .panel')?.getBoundingClientRect();
			return rect
				? { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
				: null;
		};
		const previewBox = panelBox();
		expect(previewBox).not.toBeNull();
		await page.getByRole('button', { name: 'Start' }).click();
		await expect.element(page.getByText('Step 1 of 2')).toBeVisible();
		expect(routeState.get('path')).toBe('/app/dashboard?tab=sales');
		expect(panelBox()).toEqual(previewBox);
		await page.getByRole('button', { name: 'Next' }).click();
		await expect.element(page.getByText('Step 2 of 2')).toBeVisible();
		expect(routeState.get('path')).toBe('/settings/integrations');
		expect(panelBox()).toEqual(previewBox);
		// Back returns to the starting page including query params
		await page.getByRole('button', { name: 'Back' }).click();
		await expect.element(page.getByText('Step 1 of 2')).toBeVisible();
		expect(routeState.get('path')).toBe('/app/dashboard?tab=sales');
		expect(panelBox()).toEqual(previewBox);
		// Forward to last step, then Repeat replays from Step 1 back on the starting page without replanning
		await page.getByRole('button', { name: 'Next' }).click();
		await expect.element(page.getByText('Step 2 of 2')).toBeVisible();
		await page.getByRole('button', { name: 'Repeat' }).click();
		await expect.element(page.getByText('Step 1 of 2')).toBeVisible();
		expect(routeState.get('path')).toBe('/app/dashboard?tab=sales');
		expect(panelBox()).toEqual(previewBox);
		expect(planCalls).toBe(1);
		// Walk to the end and Finish: stays on /settings/integrations
		await page.getByRole('button', { name: 'Next' }).click();
		await expect.element(page.getByText('Step 2 of 2')).toBeVisible();
		await page.getByRole('button', { name: 'Finish' }).click();
		await expect
			.element(page.getByRole('dialog', { name: 'Norbius walkthrough' }))
			.not.toBeInTheDocument();
		expect(routeState.get('path')).toBe('/settings/integrations');
	} finally {
		await unmount(view);
		removeMore?.();
		removeEnvoys?.();
		container.remove();
		moreBtn.remove();
		settingsHeading.remove();
		await dispose();
	}
});

it('stays at bottom-right for non-colliding bottom-left targets and auto-avoids 2D collisions', async () => {
	await page.viewport(1200, 800);
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const container = document.body.appendChild(document.createElement('div'));
	const makeEl = (id: string, style: string) => {
		const el = document.body.appendChild(document.createElement('button'));
		el.textContent = id;
		el.style.cssText = `position:fixed;${style}`;
		const remove = tourAnchor(id)(el);
		return {
			el,
			cleanup: () => {
				remove?.();
				el.remove();
			}
		};
	};
	const bottomLeft = makeEl('bl', 'left:16px;bottom:16px;width:120px;height:40px;');
	const bottomRight = makeEl('br', 'right:24px;bottom:24px;width:160px;height:60px;');
	const fullRight = makeEl('fr', 'right:210px;top:24px;bottom:24px;width:180px;');
	const targets: readonly TourTarget[] = [
		{ id: 'bl', label: 'Bottom left' },
		{ id: 'br', label: 'Bottom right' },
		{ id: 'fr', label: 'Full right' }
	];
	const steps = targets.map((t) => ({ id: t.id, caption: t.label }));
	let index = -1;
	let revision = 0;
	const api = shell_api(async () => Response.json(null));
	const view = mount(Tour, {
		target: container,
		props: {
			locale: 'en',
			path: '/',
			t: (k: string) => k,
			present: () => {},
			admin: false,
			on_build: null,
			on_feedback: null,
			api: {
				...api,
				tourPlan: () =>
					Effect.succeed({ outcome: 'route' as const, session: 'col', checks: [], steps }),
				tourMove: (input: { readonly direction: string }) => {
					if (input.direction === 'next') index++;
					if (input.direction === 'end')
						return Effect.succeed({ index: -1, revision, target: null });
					revision++;
					return Effect.succeed({ index, revision, target: targets[index] ?? null });
				}
			}
		}
	});
	const panel = () => document.querySelector<HTMLElement>('[data-tour-overlay] .panel');
	const panelRect = () => {
		const el = panel();
		expect(el).not.toBeNull();
		return el ? el.getBoundingClientRect() : new DOMRect();
	};
	const overlaps = (a: DOMRect, b: DOMRect) =>
		a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
	try {
		view.start('test');
		await page.getByRole('button', { name: 'Start' }).click();
		// Step 1: bottom-left target does not collide with bottom-right card — card stays at bottom-end
		await expect.element(page.getByText('Step 1 of 3')).toBeVisible();
		expect(panel()?.dataset.tourCorner).toBe('bottom-end');
		expect(overlaps(panelRect(), bottomLeft.el.getBoundingClientRect())).toBe(false);
		// Step 2: bottom-right target collides with bottom-end — card moves to top-end
		await page.getByRole('button', { name: 'Next' }).click();
		await expect.element(page.getByText('Step 2 of 3')).toBeVisible();
		expect(panel()?.dataset.tourCorner).toBe('top-end');
		expect(overlaps(panelRect(), bottomRight.el.getBoundingClientRect())).toBe(false);
		// Step 3: full-height right target collides with both right corners — card moves to bottom-start
		await page.getByRole('button', { name: 'Next' }).click();
		await expect.element(page.getByText('Step 3 of 3')).toBeVisible();
		expect(panel()?.dataset.tourCorner).toBe('bottom-start');
		expect(overlaps(panelRect(), fullRight.el.getBoundingClientRect())).toBe(false);
	} finally {
		await unmount(view);
		bottomLeft.cleanup();
		bottomRight.cleanup();
		fullRight.cleanup();
		container.remove();
		await dispose();
	}
});

it('minimizes without ending, preserves state across unmount/reload, and clears only on End', async () => {
	await page.viewport(1100, 780);
	const storageKey = 'fuselage.tour.test:persist';
	localStorage.removeItem(storageKey);
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const container = document.createElement('div');
	const moreBtn = document.createElement('button');
	moreBtn.textContent = 'More';
	moreBtn.style.cssText = 'position:fixed;left:40px;top:80px;width:90px;height:40px';
	const orgBtn = document.createElement('button');
	orgBtn.textContent = 'Organization';
	orgBtn.style.cssText = 'position:fixed;left:180px;top:80px;width:120px;height:40px';
	document.body.replaceChildren(container, moreBtn, orgBtn);
	const removeMore = tourAnchor('more')(moreBtn);
	const removeOrg = tourAnchor('org')(orgBtn);
	const targets: TourTarget[] = [
		{ id: 'more', label: 'More' },
		{ id: 'org', label: 'Organization' }
	];
	const sessions = new TourSessions();
	const moves: string[] = [];
	const api = {
		...shell_api(async () => Response.json(null)),
		tourPlan: (input: { readonly tab: string; readonly page: string }) => {
			const steps = [
				{ id: 'more', caption: 'Open More' },
				{ id: 'org', caption: 'Open Organization' }
			];
			sessions.start('persist', 'member', input.tab, steps, Date.now(), input.page);
			return Effect.succeed({
				outcome: 'route' as const,
				session: 'persist',
				checks: [{ id: 'more', sidebar: true }],
				steps
			});
		},
		tourMove: (m: typeof TourMove.Type) => {
			moves.push(m.direction);
			const position = sessions.move('member', m, targets, Date.now());
			return position
				? Effect.succeed(position)
				: Effect.fail(new ShellError({ status: 403, code: 'forbidden', message: 'Denied' }));
		}
	};
	const mountTour = () =>
		mount(Tour, {
			target: container,
			props: {
				locale: 'en',
				path: '/',
				t: (k: string) => k,
				present: () => {},
				admin: false,
				on_build: null,
				on_feedback: null,
				storageKey,
				api
			}
		});
	let view = mountTour();
	try {
		view.start();
		await page
			.getByRole('textbox', { name: 'What would you like to do?' })
			.fill('Show me organization');
		await page.getByRole('button', { name: 'Plan' }).click();
		await page.getByRole('button', { name: 'Start' }).click();
		await expect.element(page.getByText('Step 1 of 2')).toBeVisible();
		// Minimize collapses overlay into non-blocking pill without ending session
		await page.getByRole('button', { name: 'Minimize' }).click();
		await expect
			.element(page.getByRole('dialog', { name: 'Norbius walkthrough' }))
			.not.toBeInTheDocument();
		await expect
			.element(page.getByRole('region', { name: 'Minimized Norbius walkthrough' }))
			.toBeVisible();
		expect(moves).not.toContain('end');
		// Clicking launcher (start()) restores the minimized tour instead of wiping it
		view.start();
		await expect.element(page.getByRole('dialog', { name: 'Norbius walkthrough' })).toBeVisible();
		await expect.element(page.getByRole('button', { name: 'Next' })).toBeEnabled();
		// Simulate accidental tab close (unmount without clicking End) and reopen in a fresh component
		await unmount(view);
		expect(moves).not.toContain('end');
		expect(localStorage.getItem(storageKey)).not.toBeNull();
		view = mountTour();
		await expect.element(page.getByRole('dialog', { name: 'Norbius walkthrough' })).toBeVisible();
		await expect.element(page.getByText('Step 1 of 2')).toBeVisible();
		await expect.element(page.getByRole('button', { name: 'Next' })).toBeEnabled();
		// Advancing still works seamlessly on the restored server session
		await page.getByRole('button', { name: 'Next' }).click();
		await expect.element(page.getByText('Step 2 of 2')).toBeVisible();
		// Clicking End terminates the session and clears persisted state
		await page.getByRole('button', { name: 'End' }).click();
		await expect
			.element(page.getByRole('dialog', { name: 'Norbius walkthrough' }))
			.not.toBeInTheDocument();
		expect(localStorage.getItem(storageKey)).toBeNull();
		expect(moves).toContain('end');
	} finally {
		await unmount(view);
		localStorage.removeItem(storageKey);
		removeMore?.();
		removeOrg?.();
		container.remove();
		moreBtn.remove();
		orgBtn.remove();
		await dispose();
	}
});

it('auto-scrolls the steps list as Next and Back advance through a long tour', async () => {
	await page.viewport(1100, 780);
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const container = document.createElement('div');
	const targetBtn = document.createElement('button');
	targetBtn.textContent = 'Target';
	targetBtn.style.cssText = 'position:fixed;left:40px;top:80px;width:90px;height:40px';
	document.body.replaceChildren(container, targetBtn);
	const stepCount = 10;
	const cleanups = Array.from({ length: stepCount }, (_, i) => tourAnchor(`s${i}`)(targetBtn));
	const targets: TourTarget[] = Array.from({ length: stepCount }, (_, i) => ({
		id: `s${i}`,
		label: `Step ${i + 1}`
	}));
	const steps = targets.map((t, i) => ({
		id: t.id,
		caption: `Walkthrough step ${i + 1} with enough descriptive guidance to wrap onto two lines.`
	}));
	let index = -1;
	let revision = 0;
	const api = shell_api(async () => Response.json(null));
	const view = mount(Tour, {
		target: container,
		props: {
			locale: 'en',
			path: '/',
			t: (k: string) => k,
			present: () => {},
			admin: false,
			on_build: null,
			on_feedback: null,
			api: {
				...api,
				tourPlan: () =>
					Effect.succeed({ outcome: 'route' as const, session: 'scroll', checks: [], steps }),
				tourMove: (input: { readonly direction: string }) => {
					if (input.direction === 'next') index++;
					else if (input.direction === 'back') index--;
					else if (input.direction === 'end')
						return Effect.succeed({ index: -1, revision, target: null });
					revision++;
					return Effect.succeed({ index, revision, target: targets[index] ?? null });
				}
			}
		}
	});
	try {
		view.start('Show me everything');
		await page.getByRole('button', { name: 'Start' }).click();
		await expect.element(page.getByText('Step 1 of 10')).toBeVisible();
		const scroller = () => document.querySelector<HTMLElement>('[data-tour-steps]');
		expect(scroller()?.scrollHeight ?? 0).toBeGreaterThan(scroller()?.clientHeight ?? 0);
		for (let step = 2; step <= 8; step++) {
			await page.getByRole('button', { name: 'Next' }).click();
			await expect.element(page.getByText(`Step ${step} of 10`)).toBeVisible();
		}
		await expect.poll(() => scroller()?.scrollTop ?? 0).toBeGreaterThan(0);
		await expect
			.poll(() => {
				const el = scroller();
				const active = el?.querySelector<HTMLElement>(
					'[data-timeline-entry][data-status="active"]'
				);
				if (!el || !active) return false;
				const c = el.getBoundingClientRect();
				const a = active.getBoundingClientRect();
				return a.top >= c.top - 2 && a.bottom <= c.bottom + 2;
			})
			.toBe(true);
	} finally {
		await unmount(view);
		for (const remove of cleanups) remove?.();
		container.remove();
		targetBtn.remove();
		await dispose();
	}
});

/** One target button, one step on it, and the Tour that walks it. */
async function walk(props: { planner?: boolean; on_open?: () => void } = {}) {
	await page.viewport(1100, 780);
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const container = document.body.appendChild(document.createElement('div'));
	const tall = document.body.appendChild(document.createElement('div'));
	tall.style.cssText = 'height:3000px';
	const button = document.body.appendChild(document.createElement('button'));
	button.textContent = 'Target';
	button.style.cssText = 'position:absolute;left:50%;top:1200px;width:140px;height:40px';
	const remove = tourAnchor('target')(button);
	const goals: string[] = [];
	let revision = 0;
	const view = mount(Tour, {
		target: container,
		props: {
			locale: 'en',
			path: '/',
			t: (k: string) => k,
			present: () => {},
			admin: false,
			on_build: null,
			on_feedback: null,
			...props,
			api: {
				...shell_api(async () => Response.json(null)),
				tourPlan: (input: { readonly goal: string }) => {
					goals.push(input.goal);
					return Effect.succeed({
						outcome: 'route' as const,
						session: 'walk',
						checks: [],
						steps: [{ id: 'target', caption: 'Target, in the sidebar.' }]
					});
				},
				tourMove: (move: typeof TourMove.Type) => {
					if (move.direction === 'end')
						return Effect.succeed({ index: -1, revision, target: null });
					revision++;
					return Effect.succeed({ index: 0, revision, target: { id: 'target', label: 'Target' } });
				}
			}
		}
	});
	return {
		view,
		button,
		goals,
		cleanup: async () => {
			await unmount(view);
			remove?.();
			button.remove();
			tall.remove();
			container.remove();
			window.scrollTo(0, 0);
			await dispose();
		}
	};
}
const frames = (n: number) =>
	new Promise<void>((resolve) => {
		const next = (left: number) =>
			left === 0 ? resolve() : requestAnimationFrame(() => next(left - 1));
		next(n);
	});

it('keeps the highlight exactly on its target through a scroll and a resize, never trailing it', async () => {
	const w = await walk();
	const spot = () => document.querySelector<HTMLElement>('[data-tour-overlay] .spot');
	// the spot is the target's box grown by 2 px a side
	const offset = () => {
		const at = spot()?.getBoundingClientRect(),
			of = w.button.getBoundingClientRect();
		return at === undefined
			? null
			: Math.max(
					Math.abs(at.left - (of.left - 2)),
					Math.abs(at.top - (of.top - 2)),
					Math.abs(at.width - (of.width + 4)),
					Math.abs(at.height - (of.height + 4))
				);
	};
	try {
		w.view.start('Find the target');
		await page.getByRole('button', { name: 'Start' }).click();
		await expect.element(page.getByText('Step 1 of 1')).toBeVisible();
		await expect.poll(offset).toBeLessThanOrEqual(1);
		// a target scrolled to the viewport's centre, clear of any sticky bar
		const centre = w.button.getBoundingClientRect();
		expect(Math.abs(centre.top + centre.height / 2 - 390)).toBeLessThanOrEqual(2);
		window.scrollBy(0, 120);
		await frames(3);
		expect(offset()).toBeLessThanOrEqual(1);
		await page.viewport(820, 700);
		await frames(3);
		expect(offset()).toBeLessThanOrEqual(1);
		await expect.element(page.getByText('Step 1 of 1')).toBeVisible();
	} finally {
		await w.cleanup();
	}
});

it('without a planner the launcher walks the overview at once, its goal empty', async () => {
	const w = await walk({ planner: false });
	try {
		w.view.start();
		await expect.element(page.getByRole('button', { name: 'Start' })).toBeVisible();
		expect(w.goals).toEqual(['']);
		await expect.element(page.getByRole('textbox')).not.toBeInTheDocument();
		await expect
			.element(page.getByRole('button', { name: 'Ask something else' }))
			.not.toBeInTheDocument();
		await expect.element(page.getByText('Goal:', { exact: false })).not.toBeInTheDocument();
	} finally {
		await w.cleanup();
	}
});

it('the launcher closes the Norbius sheet that would cover the step’s target', async () => {
	const sheet = document.createElement('div');
	sheet.style.cssText = 'position:fixed;inset:0;z-index:50;background:white';
	const closed = vi.fn(() => sheet.remove());
	const w = await walk({ on_open: closed });
	document.body.append(sheet);
	try {
		w.view.start();
		expect(closed).toHaveBeenCalledTimes(1);
		expect(sheet.isConnected).toBe(false);
		await page.getByRole('button', { name: 'Just show me around' }).click();
		expect(w.goals).toEqual(['']);
		await page.getByRole('button', { name: 'Start' }).click();
		await expect.element(page.getByText('Step 1 of 1')).toBeVisible();
		expect(document.querySelector('[data-tour-overlay] .spot')).not.toBeNull();
	} finally {
		sheet.remove();
		await w.cleanup();
	}
});
