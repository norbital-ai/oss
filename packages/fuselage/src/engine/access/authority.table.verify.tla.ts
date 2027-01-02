// Direct-import formal verification of production `authority.kernel.ts`, its answers one by one.
// Each question is put to the kernel beside the whole answer written here, so what a policy must give is held as firmly
// as what it must not: an empty answer fails where a grant is due. Then every caller at every page of every kind of app.
import {
	admitStateMove,
	appAdmits,
	appPageAdmits,
	canGrantModelWrites,
	computeNarrowerQueries,
	evalPolicyMatch,
	intersectWriteColumns,
	lendNarrowerReadArms,
	mergePolicyLimits,
	mergeStateMoveGrants,
	resolvePolicyExtends,
	resolveSyncOwnedLocalColumns,
	selectOwnQueries,
	type ColumnAllowlist,
	type SurfaceAppSpec
} from './authority.kernel.ts';

type ArmOf = { readonly policy: string; readonly lent?: true };
type ReadArms = Readonly<Record<string, Readonly<Record<string, readonly ArmOf[]>>>>;
type Answer = readonly [given: string, due: string];
type Question =
	| 'narrower queries'
	| 'lending of one query'
	| 'lending of two queries'
	| 'lending beside a direct grant'
	| 'lending of nothing'
	| 'write columns'
	| 'write columns, none listed by the policy'
	| 'write columns, none listed by the model'
	| 'model writes'
	| 'moves of two policies'
	| 'moves of every edge'
	| 'moves of no grant'
	| 'limits'
	| 'local columns of a synced model'
	| 'own queries'
	| 'inherited policies'
	| 'inherited policies, unknown names'
	| 'match';
type AppKind =
	| 'member app'
	| 'administrators app'
	| 'public app'
	| 'public and external app'
	| 'kiosk'
	| 'public kiosk';
type Page = 'home' | 'team only' | 'administrators only' | 'missing';
type Caller = 'nobody' | 'rep' | 'clerk' | 'visitor' | 'partner' | 'tablet' | 'administrator';

const fields = (...names: readonly string[]): ReadonlySet<string> => new Set(names);
const SHOWS: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>> = new Map([
	[
		'default',
		new Map([
			['order', fields('status', 'region', 'amount')],
			['order.lines', fields('qty', 'price')]
		])
	],
	['summary', new Map([['order', fields('status', 'region', 'id')]])],
	// the same as `summary` but for a column every row has
	['brief', new Map([['order', fields('status', 'region')]])],
	[
		'quantities',
		new Map([
			['order', fields('status')],
			['order.lines', fields('qty')]
		])
	],
	// its first path is within `default`, its second is not
	[
		'costs',
		new Map([
			['order', fields('status')],
			['order.lines', fields('qty', 'cost')]
		])
	],
	// a path `default` does not show
	[
		'notes',
		new Map([
			['order', fields('status')],
			['order.notes', fields('text')]
		])
	]
]);
const NARROWER: ReadonlyMap<string, readonly string[]> = new Map([
	['default', ['summary', 'quantities']],
	['card', ['summary']]
]);
const DIRECT: ReadArms = {
	default: {
		order: [{ policy: 'rep' }, { policy: 'lead' }],
		'order.lines': [{ policy: 'rep' }]
	}
};
const CARD: ReadArms = { card: { order: [{ policy: 'clerk' }] } };

const lend = (read: ReadArms): string => {
	const all = lendNarrowerReadArms(read, NARROWER, (query) =>
		query === 'quantities' ? ['order', 'order.lines'] : ['order']
	);
	return Object.entries(all)
		.flatMap(([query, paths]) =>
			Object.entries(paths).map(
				([path, arms]) =>
					`${query} ${path}: ${arms.map((arm) => arm.policy + (arm.lent ? ' (lent)' : '')).join(', ')}`
			)
		)
		.join('; ');
};
const columns = (list: ColumnAllowlist): string =>
	Object.entries(list)
		.map(([path, names]) => `${path}: ${names.join(', ')}`)
		.join('; ');
const MODEL_COLUMNS: ColumnAllowlist = { order: ['note', 'status'], 'order.lines': ['qty'] };

const STATES = ['status', 'stage'];
const moves = (
	...policies: readonly ('all' | Readonly<Record<string, readonly string[]>> | undefined)[]
): string => {
	let held: Record<string, 'all' | readonly string[]> = {};
	for (const policy of policies) held = mergeStateMoveGrants(held, policy, STATES);
	return Object.entries(held)
		.map(([field, edges]) => `${field}: ${edges === 'all' ? 'all' : edges.join(', ')}`)
		.join('; ');
};

const POLICIES = {
	rep: { audience: 'member' },
	lead: { audience: 'member', extends: ['rep', 'viewer'] },
	viewer: { audience: 'member' },
	head: { audience: 'member', extends: ['lead', 'viewer', 'gone'] },
	robot: { audience: 'system' },
	filer: { audience: 'system', extends: ['robot', 'lead'] },
	climber: { audience: 'member', extends: ['robot'] },
	partner: { audience: 'external', extends: ['rep'] }
} satisfies Parameters<typeof resolvePolicyExtends>[1];
const inherited = (...held: readonly string[]): string =>
	resolvePolicyExtends(held, POLICIES).join(', ');

const BUCKETS = { desk: ['rep', 'clerk'], board: ['admin', 'lead'] };
const match = (admin: boolean, ...policies: readonly string[]): string =>
	evalPolicyMatch(policies, admin, BUCKETS);

const answers = (question: Question): readonly Answer[] => {
	switch (question) {
		case 'narrower queries':
			return [
				[
					[...computeNarrowerQueries(SHOWS, new Set(['id', 'revision']))]
						.map(([query, narrower]) => `${query}: ${narrower.join(', ')}`)
						.join('; '),
					'default: summary, brief, quantities; summary: brief; brief: summary; quantities: ; costs: quantities; notes: '
				]
			];
		case 'lending of one query':
			return [
				[
					lend(DIRECT),
					'default order: rep, lead; default order.lines: rep; summary order: rep (lent), lead (lent); ' +
						'quantities order: rep (lent), lead (lent); quantities order.lines: rep (lent)'
				],
				[lend(CARD), 'card order: clerk; summary order: clerk (lent)']
			];
		case 'lending of two queries':
			return [
				[
					lend({ ...DIRECT, ...CARD }),
					'default order: rep, lead; default order.lines: rep; card order: clerk; ' +
						'summary order: rep (lent), lead (lent), clerk (lent); ' +
						'quantities order: rep (lent), lead (lent); quantities order.lines: rep (lent)'
				]
			];
		case 'lending beside a direct grant':
			return [
				[
					lend({ ...CARD, summary: { order: [{ policy: 'viewer' }] } }),
					'card order: clerk; summary order: viewer'
				]
			];
		case 'lending of nothing':
			return [[lend({}), '']];
		case 'write columns':
			return [
				[
					columns(
						intersectWriteColumns(MODEL_COLUMNS, {
							order: ['status', 'secret', 'note', 'status'],
							'order.lines': ['cost'],
							'order.notes': ['text']
						})
					),
					'order: status, note'
				],
				[columns(intersectWriteColumns(MODEL_COLUMNS, {})), '']
			];
		case 'write columns, none listed by the policy':
			return [
				[
					columns(intersectWriteColumns(MODEL_COLUMNS, undefined)),
					'order: note, status; order.lines: qty'
				]
			];
		case 'write columns, none listed by the model':
			return [[columns(intersectWriteColumns({}, { order: ['note'] })), 'order: note']];
		case 'model writes': {
			const writes = (model: string, bypass: boolean, identity: boolean) =>
				String(canGrantModelWrites(model, ['sys_team'], bypass, identity));
			return [
				[writes('order', false, false), 'true'],
				[writes('order', true, false), 'true'],
				[writes('sys_team', false, false), 'false'],
				[writes('sys_team', true, false), 'true'],
				[writes('sys_user', false, true), 'true'],
				[writes('sys_user', true, true), 'false']
			];
		}
		case 'moves of two policies':
			return [
				[
					moves({ status: ['a->b', 'b->c'] }, { status: ['b->c', 'c->d'], stage: ['x->y'] }),
					'status: a->b, b->c, c->d; stage: x->y'
				]
			];
		case 'moves of every edge':
			return [
				[moves('all'), 'status: all; stage: all'],
				[moves('all', { status: ['a->b'] }), 'status: all; stage: all'],
				[moves({ status: ['a->b'] }, 'all'), 'status: all; stage: all'],
				[String(admitStateMove({ status: 'all' }, 'status', 'a', 'b', false)), 'true'],
				[String(admitStateMove({ status: 'all' }, 'stage', 'a', 'b', false)), 'false']
			];
		case 'moves of no grant':
			return [
				[moves(undefined), ''],
				[moves({ status: ['a->b'] }, undefined), 'status: a->b'],
				[String(admitStateMove(undefined, 'status', 'a', 'b', false)), 'false'],
				[String(admitStateMove(undefined, 'status', 'a', 'a', false)), 'true'],
				[String(admitStateMove(undefined, 'status', 'a', 'b', true)), 'true'],
				[String(admitStateMove({ status: ['a->b'] }, 'status', 'b', 'a', false)), 'false']
			];
		case 'limits': {
			const limits = (...declared: readonly string[]) =>
				mergePolicyLimits(
					declared.map((rate) => ({ key: 'act', rate })),
					[
						{ key: 'act', rate: 'default' },
						{ key: 'read', rate: 'default' }
					]
				)
					.map(({ key, rate }) => `${key} ${rate}`)
					.join(', ');
			return [
				[limits(), 'act default, read default'],
				[limits('10/min'), 'act 10/min, read default'],
				[limits('10/min', '90/h'), 'act 10/min, act 90/h, read default']
			];
		}
		case 'local columns of a synced model': {
			const local = (create?: readonly string[], update?: readonly string[]) =>
				resolveSyncOwnedLocalColumns(create, update).join(', ');
			return [
				[local(['name', 'region'], ['region', 'note', 'owner']), 'note, owner'],
				[local(undefined, ['note']), 'note'],
				[local(['name'], undefined), '']
			];
		}
		case 'own queries': {
			const own = (admin: boolean) =>
				selectOwnQueries(
					['default', 'card', 'board', 'summary'],
					admin,
					'default',
					(query) => query === 'board' || query === 'card'
				).join(', ');
			return [
				[own(false), 'card, board'],
				[own(true), 'default']
			];
		}
		case 'inherited policies':
			return [
				[inherited('lead'), 'lead, rep, viewer'],
				[inherited('head'), 'head, lead, rep, viewer'],
				[inherited('viewer', 'lead', 'viewer'), 'viewer, lead, rep'],
				// a system policy takes a member's grants, never the reverse, and no other audience crosses
				[inherited('filer'), 'filer, robot, lead, rep, viewer'],
				[inherited('climber'), 'climber'],
				[inherited('partner'), 'partner']
			];
		case 'inherited policies, unknown names':
			// the last two are names every object answers to
			return [
				[inherited('gone', 'rep', 'constructor', 'toString'), 'rep'],
				[inherited(), '']
			];
		case 'match':
			return [
				[match(false, 'clerk'), 'desk'],
				[match(false, 'lead'), 'board'],
				[match(true), 'board'],
				[match(true, 'rep'), 'board'],
				// `admin` names who the caller is, never a policy they hold
				[match(false, 'admin'), 'revoked'],
				[match(false, 'viewer'), 'revoked'],
				[match(false), 'revoked'],
				[evalPolicyMatch(['rep'], true, { desk: ['rep'] }), 'revoked']
			];
	}
};

const PAGES: SurfaceAppSpec['pages'] = {
	'administrators only': { policies: 'admin' },
	'team only': { policies: ['rep'] },
	home: {}
};
const APPS: Readonly<Record<AppKind, SurfaceAppSpec>> = {
	'member app': { policies: ['rep', 'clerk'], pages: PAGES },
	'administrators app': { policies: 'admin', pages: { home: {} } },
	'public app': { audience: { public: ['visitor'] }, pages: { home: {} } },
	'public and external app': {
		audience: { public: ['visitor'], external: ['partner'] },
		pages: { home: {} }
	},
	kiosk: { shell: 'kiosk', policies: ['tablet'], launchers: ['clerk'], pages: { home: {} } },
	'public kiosk': { shell: 'kiosk', audience: { public: ['visitor'] }, pages: { home: {} } }
};
/** Who each app's `home` admits besides an administrator, whom every page admits. */
const HOME: Readonly<Record<AppKind, readonly Caller[]>> = {
	'member app': ['rep', 'clerk'],
	'administrators app': [],
	'public app': ['visitor'],
	'public and external app': ['visitor', 'partner'],
	kiosk: ['tablet', 'clerk'],
	'public kiosk': ['visitor']
};

let question: Question = 'narrower queries';
let app: AppKind = 'member app';
let page: Page = 'home';
let caller: Caller = 'nobody';

export function ask(next: Question) {
	question = next;
	app = 'member app';
	page = 'home';
	caller = 'nobody';
}

export function open(next: AppKind, at: Page, by: Caller) {
	app = next;
	page = at;
	caller = by;
	question = 'narrower queries';
}

export function everyAnswerIsTheOneDue() {
	return answers(question).every(([given, due]) => given === due);
}

/** A page's own policies decide before its app's. */
export function aPageAdmitsExactlyItsCallers() {
	const admin = caller === 'administrator';
	const held = new Set(caller === 'nobody' || admin ? [] : [caller]);
	const exists = page === 'home' || (app === 'member app' && page !== 'missing');
	const named: readonly Caller[] =
		page === 'home' ? HOME[app] : page === 'team only' ? ['rep'] : [];
	return (
		appPageAdmits(APPS[app], page, held, admin) === (exists && (admin || named.includes(caller)))
	);
}

/** An app is open to whoever one of its pages admits; one with no page is open to nobody. */
export function anAppOpensToWhomAPageAdmits() {
	const admin = caller === 'administrator';
	const held = new Set(caller === 'nobody' || admin ? [] : [caller]);
	const { 'team only': teamOnly, 'administrators only': administratorsOnly } = PAGES;
	return (
		appAdmits(APPS[app], held, admin) === (admin || HOME[app].includes(caller)) &&
		appAdmits({ ...APPS[app], pages: {} }, held, admin) === false &&
		(teamOnly === undefined ||
			administratorsOnly === undefined ||
			appAdmits({ ...APPS['member app'], pages: { administratorsOnly, teamOnly } }, held, admin) ===
				(admin || caller === 'rep'))
	);
}
