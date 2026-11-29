import { expect, it } from '@effect/vitest';
import { Schema } from 'effect';
import {
	alternativeDestination,
	verifiedOutline,
	initialChecks,
	preflight,
	TourMove,
	TourSessions,
	tourTargets,
	type TourTarget
} from '../src/shell/tour.ts';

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

it('describes shell menu links from the actual control, even when the model invents a submenu', () => {
	const menu = [
		{ id: 'more', label: 'More' },
		{ id: 'link:organization', label: 'Organization', menu: 'more', parent: 'more' }
	] satisfies TourTarget[];
	const reply = [{ id: 'link:organization', caption: 'Expand the Organization submenu.' }];
	expect(preflight(reply, menu)?.at(-1)?.caption).toBe('This link opens Organization.');
	expect(preflight(reply, menu, 'zh-CN')?.at(-1)?.caption).toBe('此链接打开「组织」。');
});

it('finishes a menu reveal on the link named in the goal and the caption', () => {
	const menu = [
		{ id: 'more', label: 'More' },
		{ id: 'link:organization', label: 'Organization', menu: 'more', parent: 'more' },
		{ id: 'link:integrations', label: 'Integrations', menu: 'more', parent: 'more' }
	] satisfies TourTarget[];
	const reply = [{ id: 'more', caption: 'Open More to reveal the Organization link.' }];
	const goal = 'Show me the Organization link in More and leave it open.';
	expect(preflight(reply, menu, 'en', goal)?.map((s) => s.id)).toEqual(['more', 'link:organization']);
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
	const hrNav: typeof access.nav = [{
		kind: 'group', name: 'hr_controller', title: 'HR Controller', icon: 'users', href: '/app/hr_controller',
		children: [{
			kind: 'app', name: 'hr_controller/dashboard', title: 'app.dashboard', description: '', icon: 'chart',
			href: '/app/hr_controller/dashboard',
			pages: [{ name: 'dashboard', title: 'page.dashboard', href: '/app/hr_controller/dashboard' }]
		}]
	}];
	const dashboard = tourTargets({ ...access, nav: hrNav }, false, (key) =>
		key === 'app.dashboard' || key === 'page.dashboard' ? 'Dashboard' : key
	);
	const outline = verifiedOutline([], dashboard, 'en', 'Show me workspace metrics', '/');
	expect(outline?.alternative).toBe('HR Controller / Dashboard');
	expect(outline?.steps.map((step) => step.id)).toEqual([
		'nav:hr_controller', 'nav:hr_controller/dashboard', 'page:/app/hr_controller/dashboard'
	]);
	expect(alternativeDestination(tourTargets(access), '/')?.label).toBe('Time / Work');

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
});

it('suggests only an available page, without requiring a selected record or a write', () => {
	const targets = [
		{ id: 'page:/app/hr/work#import', label: 'Import', path: '/app/hr/work' },
		{ id: 'page:/app/hr/work', label: 'Work', path: '/app/hr/work' },
		{ id: 'page:/app/hr/people', label: 'People', path: '/app/hr/people' }
	];
	expect(alternativeDestination(targets, '/app/hr/work')?.label).toBe('People');
	expect(alternativeDestination(targets.slice(0, 1), '/')).toBeUndefined();
});

it('recognizes an explicitly requested unavailable shell control even when the model suggests an eligible dashboard', () => {
	const dashboard = { id: 'page:/app/hr_controller/dashboard', label: 'HR dashboard', path: '/app/hr_controller/dashboard' };
	const suggested = [{ id: dashboard.id, caption: 'Here are your workforce metrics.' }];
	const ask = (goal: string, proposal: unknown = suggested) => verifiedOutline(proposal, [dashboard], 'en', goal, '/');
	const denied = 'Show me the administrator workspace metrics in Command center.';
	expect(ask(denied)).toEqual({ alternative: dashboard.label, steps: [{ id: dashboard.id, caption: dashboard.label }] });
	expect(ask('查看工作区指标')?.alternative).toBe(dashboard.label);
	expect(ask('Show attendance metrics on the HR dashboard')).toEqual({ steps: suggested });
	expect(ask(denied, [...suggested, { id: 'missing', caption: 'Invalid target' }])).toBeNull();
	expect(ask(denied, [])?.alternative).toBe(dashboard.label);
});
