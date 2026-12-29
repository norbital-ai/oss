import { expect, it } from '@effect/vitest';
import { Schema } from 'effect';
import {
	clearSavedTour,
	hasSavedTour,
	initialChecks,
	loadSavedTour,
	matchedStreamTargets,
	overview,
	preflight,
	saveTourState,
	TourMove,
	TourSessions,
	tourTargets,
	verifiedOutline,
	type TourTarget
} from '../src/shell/tour.ts';
import { use_framework_zh } from '../src/shell/i18n.ts';
import * as shellZh from '../src/shell/i18n-zh.ts';
import * as uiZh from '@norbital-ai/ui/i18n-zh';

// a Chinese shell has its framework copy loaded before a tour runs
use_framework_zh(shellZh, uiZh);

const choices = [
	{ id: 'more', label: 'More' },
	{ id: 'envoys', label: 'Envoys', parent: 'more', path: '/settings/integrations', panel: 'envoys' }
] satisfies TourTarget[];
const proposed = [{ id: 'envoys', caption: 'Review the available envoys.' }];

it('validates the entire outline, including later references and closed-menu prerequisites', () => {
	expect(
		preflight([...proposed, { id: 'missing', caption: 'A missing control' }], choices)
	).toBeNull();
	expect(preflight(proposed, choices.slice(1))).toBeNull();
	expect(preflight(proposed, choices.concat(choices.slice(1)))).toBeNull();
	expect(preflight([{ ...proposed[0], operation: 'click' }], choices)).toBeNull();
	expect(preflight([{ ...proposed[0], selector: '#new-envoy' }], choices)).toBeNull();
	const steps = preflight(proposed, choices) ?? [];
	expect(steps.map((s) => s.id)).toEqual(['more', 'envoys']);
	expect(initialChecks(steps, choices, '/')).toEqual([{ id: 'more', sidebar: true }]);
});

it('plans "show me around" from the catalogue alone: each top-level sidebar item, then each page', () => {
	const targets: TourTarget[] = [
		{ id: 'nav:time', label: 'Time', groups: [] },
		{ id: 'page:/app/time', label: 'Time / Work', path: '/app/time', parent: 'nav:time' },
		{
			id: 'page:/app/time#import',
			label: 'Import spreadsheet',
			path: '/app/time',
			parent: 'page:/app/time'
		},
		{ id: 'nav:hr', label: 'HR', groups: [] },
		{ id: 'nav:hr/dashboard', label: 'Dashboard', groups: ['hr'], parent: 'nav:hr' },
		{
			id: 'page:/app/hr/dashboard',
			label: 'HR / Dashboard',
			path: '/app/hr/dashboard',
			parent: 'nav:hr/dashboard'
		},
		{ id: 'more', label: 'More' }
	];
	const steps = overview(targets);
	// a nested page brings the sidebar item that reveals it; a page's own controls are not the overview's
	expect(steps.map((step) => step.id)).toEqual([
		'nav:time',
		'nav:hr',
		'page:/app/time',
		'nav:hr/dashboard',
		'page:/app/hr/dashboard'
	]);
	expect(steps[0]?.caption).toBe('Time, in the sidebar.');
	expect(steps.at(-1)?.caption).toBe('The HR / Dashboard page.');
	expect(overview(targets, 'zh-CN')[0]?.caption).toBe('侧边栏中的“Time”。');
	// as many as one outline walks, and nothing to walk is no overview
	const many = Array.from({ length: 30 }, (_, i): TourTarget => ({
		id: `nav:a${i}`,
		label: `A${i}`,
		groups: []
	}));
	expect(overview(many)).toHaveLength(12);
	expect(overview([])).toEqual([]);
});

it('describes shell menu links from the actual control, even when the model invents a submenu', () => {
	const menu = [
		{ id: 'more', label: 'More' },
		{ id: 'link:organization', label: 'Organization', menu: 'more', parent: 'more' }
	] satisfies TourTarget[];
	const reply = [{ id: 'link:organization', caption: 'Expand the Organization submenu.' }];
	expect(preflight(reply, menu)?.at(-1)?.caption).toBe('This link opens Organization.');
	expect(preflight(reply, menu, 'zh-CN')?.at(-1)?.caption).toBe('此链接打开“组织”。');
});

it('finishes a menu reveal on the link named in the goal and the caption', () => {
	const menu = [
		{ id: 'more', label: 'More' },
		{ id: 'link:organization', label: 'Organization', menu: 'more', parent: 'more' },
		{ id: 'link:integrations', label: 'Integrations', menu: 'more', parent: 'more' }
	] satisfies TourTarget[];
	const reply = [{ id: 'more', caption: 'Open More to reveal the Organization link.' }];
	const goal = 'Show me the Organization link in More and leave it open.';
	expect(preflight(reply, menu, 'en', goal)?.map((s) => s.id)).toEqual([
		'more',
		'link:organization'
	]);
	expect(preflight(reply, menu.slice(0, 1), 'en', goal)).toEqual(reply);
	expect(preflight(reply, menu, 'en', 'Show me More')).toEqual(reply);
	const bothLabels = 'More has Organization and Integrations.';
	const both = [{ id: 'more', caption: bothLabels }];
	expect(preflight(both, menu, 'en', bothLabels)).toEqual(both);
});

it('rejects revoked acknowledgements, old revisions, expired sessions and unknown operations', () => {
	const tours = new TourSessions();
	tours.start('session', 'member', 'tab', preflight(proposed, choices) ?? [], 10, '/');
	const m = { session: 'session', tab: 'tab', path: '/', revision: 0, direction: 'next' } as const;
	expect(tours.move('member', m, choices, 11)?.target?.id).toBe('more');
	expect(tours.move('member', { ...m, revision: 1, direction: 'ack' }, [], 12)).toBeNull();
	expect(tours.move('member', m, choices, 13)).toBeNull();
	expect(
		tours.move('member', { ...m, revision: 1, direction: 'ack' }, choices, 1_000_000)
	).toBeNull();
	expect(Schema.is(TourMove)({ ...m, direction: 'submit' })).toBe(false);
});

it('filters tenant controls and metrics using the member’s actual grants', () => {
	const access: Parameters<typeof tourTargets>[0] = {
		actor: {
			kind: 'member',
			id: 'u',
			admin: false,
			email: null,
			phone: null,
			external: false,
			teams: [],
			team_path: [],
			party: null
		},
		workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
		preview: null,
		visitor: null,
		admin: false,
		surfaces: { agent: true, runs: true, studio: false, settings: false, inbox: true },
		nav: [
			{
				kind: 'app',
				icon: 'clock',
				name: 'time',
				title: 'Time',
				description: 'Time tracking',
				href: '/app/time',
				pages: [
					{
						name: 'time',
						title: 'Work',
						href: '/app/time',
						landmarks: {
							import: {
								label: 'Import spreadsheet',
								model: 'entry',
								access: 'upsert',
								toolbar: 'roster'
							}
						}
					}
				]
			}
		],
		catalog: { entry: { label: [], fields: {} } }
	};
	const hrNav: typeof access.nav = [
		{
			kind: 'group',
			name: 'hr_controller',
			title: 'HR Controller',
			icon: 'users',
			href: '/app/hr_controller',
			children: [
				{
					kind: 'app',
					name: 'hr_controller/dashboard',
					title: 'app.dashboard',
					description: '',
					icon: 'chart',
					href: '/app/hr_controller/dashboard',
					pages: [
						{ name: 'dashboard', title: 'page.dashboard', href: '/app/hr_controller/dashboard' }
					]
				}
			]
		}
	];
	const dashboard = tourTargets({ ...access, nav: hrNav }, false, (key) =>
		key === 'app.dashboard' || key === 'page.dashboard' ? 'Dashboard' : key
	);
	const outline = verifiedOutline(
		{
			outcome: 'route',
			steps: [{ id: 'page:/app/hr_controller/dashboard', caption: 'Open the dashboard.' }]
		},
		dashboard,
		'en',
		'Show me the HR dashboard'
	);
	expect(outline?.outcome === 'route' ? outline.steps.map((step) => step.id) : []).toEqual([
		'nav:hr_controller',
		'nav:hr_controller/dashboard',
		'page:/app/hr_controller/dashboard'
	]);
	expect(dashboard.find((t) => t.id === 'page:/app/hr_controller/dashboard')?.label).toBe(
		'HR Controller / Dashboard'
	);
	expect(tourTargets(access).find((t) => t.id === 'page:/app/time')?.label).toBe('Time / Work');

	const ids = (b: typeof access) => tourTargets(b).map((t) => t.id);
	expect(ids(access)).toContain('page:/app/time');
	expect(ids(access)).not.toContain('page:/app/time#import');
	expect(ids(access)).not.toContain('metrics');
	expect(ids(access)).not.toContain('envoys');
	expect(
		ids({ ...access, admin: true, surfaces: { ...access.surfaces, settings: true, studio: true } })
	).toContain('metrics');
	expect(
		ids({
			...access,
			catalog: {
				entry: { label: [], fields: {}, create: { columns: [] }, update: { columns: [] } }
			}
		})
	).toContain('page:/app/time#import');
	// the view's own actions-menu landmark is the step that opens the menu, however the page orders them
	const declared: typeof access.nav = [
		{
			kind: 'app',
			icon: 'clock',
			name: 'time',
			title: 'Time',
			description: 'Time tracking',
			href: '/app/time',
			pages: [
				{
					name: 'time',
					title: 'Work',
					href: '/app/time',
					landmarks: {
						import: {
							label: 'Import spreadsheet',
							model: 'entry',
							access: 'read',
							toolbar: 'roster'
						},
						'roster:actions': { label: 'Roster actions', model: 'entry', access: 'read' }
					}
				}
			]
		}
	];
	const menu = tourTargets({ ...access, nav: declared }).filter((t) =>
		t.id.startsWith('page:/app/time#')
	);
	expect(menu.map(({ id, label, parent }) => ({ id, label, parent }))).toEqual([
		{ id: 'page:/app/time#roster:actions', label: 'Roster actions', parent: 'page:/app/time' },
		{
			id: 'page:/app/time#import',
			label: 'Import spreadsheet',
			parent: 'page:/app/time#roster:actions'
		}
	]);
});

it('admits each of the four outcomes only in its own strict shape and rejects contradictory payloads', () => {
	const dashboard = {
		id: 'page:/app/hr_controller/dashboard',
		label: 'HR dashboard',
		path: '/app/hr_controller/dashboard'
	};
	const step = { id: dashboard.id, caption: 'Here are your workforce metrics.' };
	const ask = (goal: string, reply: unknown) => verifiedOutline(reply, [dashboard], 'en', goal);
	const route = { outcome: 'route', steps: [step] };
	// a direct route carries steps only — never a note or message
	expect(ask('Show attendance metrics on the HR dashboard', route)).toEqual({
		outcome: 'route',
		steps: [step]
	});
	expect(ask('Show me around', { ...route, note: 'There is no direct way.' })).toBeNull();
	expect(ask('Show me around', { ...route, message: 'Here is a summary.' })).toBeNull();
	expect(
		ask('x', { ...route, steps: [step, { id: 'missing', caption: 'Invalid target' }] })
	).toBeNull();
	expect(ask('x', { ...route, steps: [] })).toBeNull();
	// a workaround requires a non-empty note and valid steps
	expect(
		ask('Export payroll to my bank', {
			outcome: 'workaround',
			note: ' No bank file here; open the HR dashboard instead. ',
			steps: [step]
		})
	).toEqual({
		outcome: 'workaround',
		note: 'No bank file here; open the HR dashboard instead.',
		steps: [step]
	});
	expect(ask('Export payroll', { outcome: 'workaround', note: '   ', steps: [step] })).toBeNull();
	expect(
		ask('Export payroll', { outcome: 'workaround', note: 'Use dashboard.', steps: [] })
	).toBeNull();
	expect(
		ask('Export payroll', { outcome: 'workaround', message: 'Wrong key', steps: [step] })
	).toBeNull();
	// missing and gibberish carry message alone and reject steps
	expect(
		ask('Track inventory', { outcome: 'missing', message: 'No inventory records yet.' })
	).toEqual({
		outcome: 'missing',
		message: 'No inventory records yet.'
	});
	expect(
		ask('Track inventory', {
			outcome: 'missing',
			message: 'No inventory records yet.',
			steps: [step]
		})
	).toBeNull();
	expect(ask('Track inventory', { outcome: 'missing', message: '   ' })).toBeNull();
	expect(ask('asdf qwer', { outcome: 'gibberish', message: 'That is not a request.' })).toEqual({
		outcome: 'gibberish',
		message: 'That is not a request.'
	});
	expect(
		ask('asdf qwer', { outcome: 'gibberish', message: 'Not a request.', steps: [] })
	).toBeNull();
	// a named shell control this member cannot reach is missing, whatever the model proposed
	const denied = 'Show me the administrator workspace metrics in Command center.';
	expect(ask(denied, route)).toEqual({ outcome: 'missing', message: '' });
	expect(ask('查看工作区指标', route)?.outcome).toBe('missing');
	// anything else is refused
	expect(ask('x', { outcome: 'alternative', message: '', steps: [step] })).toBeNull();
	expect(ask('x', { steps: [step] })).toBeNull();
	expect(ask('x', null)).toBeNull();
});

it('persists, reloads, expires, and clears saved tour state safely', () => {
	const store = new Map<string, string>();
	const original = globalThis.localStorage;
	Object.defineProperty(globalThis, 'localStorage', {
		configurable: true,
		value: {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => void store.set(k, v),
			removeItem: (k: string) => void store.delete(k)
		}
	});
	try {
		const key = 'fuselage.tour.state:fleet:u1';
		const state = {
			version: 1 as const,
			tab: 'tab-1',
			goal: 'Show me around',
			asked: 'Show me around',
			revision: 2,
			originPath: '/app/live',
			expiresAt: 2000,
			phase: {
				kind: 'stepping' as const,
				surface: 'minimized' as const,
				plan: {
					outcome: 'route' as const,
					session: 's1',
					steps: [{ id: 'more', caption: 'Open More' }],
					checks: []
				},
				index: 0,
				expectedPath: '/app/live',
				replanning: false
			}
		};
		saveTourState(key, state);
		expect(hasSavedTour(key, 1000)).toBe(true);
		expect(loadSavedTour(key, 1000)).toEqual(state);
		// Expired state is rejected and cleared
		expect(loadSavedTour(key, 2000)).toBeNull();
		expect(store.has(key)).toBe(false);
		// Corrupted JSON is rejected and cleared
		store.set(key, '{bad json');
		expect(loadSavedTour(key, 1000)).toBeNull();
		expect(store.has(key)).toBe(false);
		// Explicit clear removes saved state
		saveTourState(key, state);
		clearSavedTour(key);
		expect(hasSavedTour(key, 1000)).toBe(false);
	} finally {
		Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: original });
	}
});

it('extracts only verified unique destination labels from a streaming JSON reply', () => {
	const catalogue: TourTarget[] = [
		{ id: 'more', label: 'More' },
		{ id: 'link:organization', label: 'Organization', menu: 'more', parent: 'more' },
		{ id: 'page:/app/pricing', label: 'Pricing floors', path: '/app/pricing' }
	];
	const partial =
		'{"outcome":"route","message":"","steps":[{"id":"more","caption":"Open"},{"id":"invented"},{"id":"link:organization"},{"id":"more"},{"id":"page:/app/pricing';
	expect(matchedStreamTargets(partial, catalogue, 'en')).toEqual(['More', 'Organization']);
	expect(matchedStreamTargets(partial, catalogue, 'zh-CN')).toEqual(['更多', '组织']);
});

it('restores previous page paths on back and returns to the origin page on repeat under fresh grants', () => {
	const tours = new TourSessions();
	const steps = preflight(proposed, choices) ?? [];
	tours.start('session', 'member', 'tab', steps, 10, '/app/dashboard');
	// repeat before starting is refused
	expect(
		tours.move(
			'member',
			{ session: 'session', tab: 'tab', path: '/app/dashboard', revision: 0, direction: 'repeat' },
			choices,
			11
		)
	).toBeNull();
	// step 0: stays on origin page
	const s0 = tours.move(
		'member',
		{ session: 'session', tab: 'tab', path: '/app/dashboard', revision: 0, direction: 'next' },
		choices,
		12
	);
	expect(s0).toEqual({ index: 0, revision: 1, target: choices[0] });
	expect(
		tours.move(
			'member',
			{ session: 'session', tab: 'tab', path: '/app/dashboard', revision: 1, direction: 'ack' },
			choices,
			13
		)?.revision
	).toBe(2);
	// step 1: navigates to /settings/integrations
	const s1 = tours.move(
		'member',
		{ session: 'session', tab: 'tab', path: '/app/dashboard', revision: 2, direction: 'next' },
		choices,
		14
	);
	expect(s1).toEqual({
		index: 1,
		revision: 3,
		path: '/settings/integrations',
		target: choices[1]
	});
	expect(
		tours.move(
			'member',
			{
				session: 'session',
				tab: 'tab',
				path: '/settings/integrations',
				revision: 3,
				direction: 'ack'
			},
			choices,
			15
		)?.revision
	).toBe(4);
	// back to step 0: restores /app/dashboard
	const back = tours.move(
		'member',
		{
			session: 'session',
			tab: 'tab',
			path: '/settings/integrations',
			revision: 4,
			direction: 'back'
		},
		choices,
		16
	);
	expect(back).toEqual({
		index: 0,
		revision: 5,
		path: '/app/dashboard',
		target: choices[0]
	});
	expect(
		tours.move(
			'member',
			{ session: 'session', tab: 'tab', path: '/app/dashboard', revision: 5, direction: 'ack' },
			choices,
			17
		)?.revision
	).toBe(6);
	// forward to step 1 again, then repeat back to step 0 on /app/dashboard
	expect(
		tours.move(
			'member',
			{ session: 'session', tab: 'tab', path: '/app/dashboard', revision: 6, direction: 'next' },
			choices,
			18
		)?.revision
	).toBe(7);
	expect(
		tours.move(
			'member',
			{
				session: 'session',
				tab: 'tab',
				path: '/settings/integrations',
				revision: 7,
				direction: 'ack'
			},
			choices,
			19
		)?.revision
	).toBe(8);
	// revoked catalogue refuses repeat
	expect(
		tours.move(
			'member',
			{
				session: 'session',
				tab: 'tab',
				path: '/settings/integrations',
				revision: 8,
				direction: 'repeat'
			},
			[],
			20
		)
	).toBeNull();
	const repeated = tours.move(
		'member',
		{
			session: 'session',
			tab: 'tab',
			path: '/settings/integrations',
			revision: 8,
			direction: 'repeat'
		},
		choices,
		21
	);
	expect(repeated).toEqual({
		index: 0,
		revision: 9,
		path: '/app/dashboard',
		target: choices[0]
	});
	expect(
		tours.move(
			'member',
			{ session: 'session', tab: 'tab', path: '/app/dashboard', revision: 9, direction: 'ack' },
			choices,
			22
		)?.revision
	).toBe(10);
});
