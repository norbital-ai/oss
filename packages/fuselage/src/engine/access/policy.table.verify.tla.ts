// Direct-import formal verification of production `policy.kernel.ts`, its answers one by one.
// One workspace with four policies, every one of them held: each question of what its holder reads and writes is held
// against the answer written here, so a kernel that grants nothing fails as one that grants too much does. Then the
// join of up to two verdicts, held against the order in which one wins.
import {
	grantedArms,
	readPredicates,
	resolveVerdictJoin,
	writable_columns,
	writePredicates,
	type ArmOutcome
} from './policy.kernel.ts';
import type { Authority } from '../contracts.ts';
import type { Pred } from '@norbital-ai/store';

type Rows =
	| 'rows of the clerk'
	| 'cards of the clerk'
	| 'cards of the packer'
	| 'summary lent to the packer'
	| 'all rows'
	| 'lines of the clerk'
	| 'all lines';
type Query = 'default' | 'card' | 'summary' | 'not granted' | 'any';
type Path = 'order' | 'order.lines' | 'order.notes' | 'ghost' | 'ghost.lines';
type Verb = 'update' | 'delete' | 'erase';
/** One policy's verdict. The flows are numbered by weight, `1` the least restrictive. */
type Verdict =
	| 'fault'
	| 'other fault'
	| 'allow'
	| 'flow 1, no team'
	| 'flow 2'
	| 'flow 3, no team'
	| 'flow 4'
	| 'refuse'
	| 'other refusal';

const of = (rows: Rows): Pred => ({
	t: 'cmp',
	field: 'set',
	op: 'eq',
	arg: { _tag: 'Lit', value: rows }
});

/** The clerk works on its own orders, the packer reads cards alone, the viewer reads all and writes nothing. */
const GRANTS: Authority['models'] = {
	order: {
		read: {
			default: {
				order: [
					{ policy: 'clerk', where: of('rows of the clerk') },
					{ policy: 'viewer', where: of('all rows') }
				],
				'order.lines': [
					{ policy: 'clerk', where: of('lines of the clerk') },
					{ policy: 'viewer', where: of('all lines') }
				]
			},
			card: {
				order: [
					{ policy: 'clerk', where: of('cards of the clerk') },
					{ policy: 'packer', where: of('cards of the packer') }
				]
			},
			summary: {
				order: [{ policy: 'packer', where: of('summary lent to the packer'), lent: true }]
			}
		},
		create: [
			{ policy: 'clerk', columns: { order: ['note'], 'order.lines': ['qty'] }, check: false }
		],
		update: [
			{ policy: 'clerk', columns: { order: ['note', 'status'] }, check: false },
			{ policy: 'packer', columns: { order: ['status', 'weight'] }, check: false },
			{ policy: 'filler', columns: { 'order.lines': ['qty'] }, check: false }
		],
		delete: [{ policy: 'packer', check: false }],
		erase: [{ policy: 'viewer' }],
		moves: {}
	}
};

const ORDER_ROWS = {
	default: 'rows of the clerk, all rows',
	card: 'cards of the clerk, cards of the packer',
	summary: 'summary lent to the packer',
	'not granted': '',
	any: 'rows of the clerk, all rows, cards of the clerk, cards of the packer, summary lent to the packer'
};
const LINE_ROWS = {
	default: 'lines of the clerk, all lines',
	card: '',
	summary: '',
	'not granted': '',
	any: 'lines of the clerk, all lines'
};
const NO_ROWS = { default: '', card: '', summary: '', 'not granted': '', any: '' };
/** The rows each query reads at each path. */
const READS: Readonly<Record<Path, Readonly<Record<Query, string>>>> = {
	order: ORDER_ROWS,
	'order.lines': LINE_ROWS,
	'order.notes': NO_ROWS,
	ghost: NO_ROWS,
	'ghost.lines': NO_ROWS
};
/**
 * The rows each verb reaches: a policy's own `default` query where it reads one, else its own other queries, never one
 * lent to it and never another policy's.
 */
const WRITES: Readonly<Record<Verb, string>> = {
	update: 'rows of the clerk, cards of the packer',
	delete: 'cards of the packer',
	erase: 'all rows'
};
const COLUMNS = { create: 'note', update: 'note, status, weight' };

/** Which verdict wins where the held teams are known, and where nobody asked which they are. */
const HELD_FIRST: readonly Verdict[] = ['flow 2', 'flow 4', 'flow 1, no team', 'flow 3, no team'];
const LIGHTEST_FIRST: readonly Verdict[] = [
	'flow 1, no team',
	'flow 2',
	'flow 3, no team',
	'flow 4'
];

let path: Path = 'order';
let query: Query = 'default';
let verb: Verb = 'update';
let admin = false;
let verdicts: readonly Verdict[] = [];
let heldKnown = false;

const authority = (): Authority => ({
	key: 'k',
	actor: {
		kind: 'member',
		id: 'u1',
		email: null,
		phone: null,
		external: false,
		party: null,
		teams: [],
		team_path: [],
		admin
	},
	admin,
	policies: ['clerk', 'packer', 'viewer', 'filler'],
	models: GRANTS,
	automations: [],
	capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] },
	limits: [],
	teamTree: []
});

const rowsOf = (predicates: readonly Pred[] | undefined): string =>
	predicates === undefined
		? 'unscoped'
		: predicates
				.map((pred) => (pred.t === 'cmp' && pred.arg._tag === 'Lit' ? String(pred.arg.value) : '?'))
				.join(', ');

const outcomeOf = (verdict: Verdict): ArmOutcome<Verdict, Verdict> => {
	switch (verdict) {
		case 'fault':
		case 'other fault':
			return { kind: 'fault', refusal: verdict };
		case 'allow':
			return { kind: 'allow' };
		case 'refuse':
		case 'other refusal':
			return { kind: 'refuse', refusal: verdict };
		default:
			return { kind: 'approve', flow: verdict };
	}
};

export function ask(at: Path, by: Query, to: Verb, asAdmin: boolean) {
	path = at;
	query = by;
	verb = to;
	admin = asAdmin;
	verdicts = [];
	heldKnown = false;
}

/** One more verdict, two at most: a winner of every pair is the winner of any number. */
export function judge(next: Verdict, known: boolean) {
	if (verdicts.length === 2 || (verdicts.length > 0 && known !== heldKnown)) return;
	path = 'order';
	query = 'default';
	verb = 'update';
	admin = false;
	verdicts = [...verdicts, next];
	heldKnown = known;
}

export function aReadReachesExactlyTheRowsItsGrantsName() {
	const auth = authority();
	const rows = rowsOf(
		query === 'any' ? readPredicates(auth, path) : readPredicates(auth, path, query)
	);
	return rows === (admin ? 'unscoped' : READS[path][query]);
}

/** A query one policy grants is granted, and so is one only lent; a query without an arm is not. */
export function aQueryIsGrantedExactlyWhenAPolicyNamesIt() {
	const auth = authority();
	const model = path.startsWith('ghost') ? 'ghost' : 'order';
	const arms = query === 'any' ? grantedArms(auth, model) : grantedArms(auth, model, query, path);
	const expected = query === 'any' ? READS[model].default : READS[path][query];
	return expected === ''
		? arms === undefined
		: arms !== undefined && rowsOf(arms.map((arm) => arm.where)) === expected;
}

export function aWriteReachesExactlyTheRowsItsPolicyReads() {
	const auth = authority();
	return (
		rowsOf(writePredicates(auth, 'order', verb)) === (admin ? 'unscoped' : WRITES[verb]) &&
		rowsOf(writePredicates(auth, 'ghost', verb)) === (admin ? 'unscoped' : '')
	);
}

/** The union over the granting policies, of the model's own columns: a child's are its own path's. */
export function aWriteSetsExactlyTheColumnsItsPoliciesName() {
	const auth = authority();
	const columns = (model: string, by: 'create' | 'update') => {
		const all = writable_columns(auth, model, by);
		return all === 'all' ? all : [...all].join(', ');
	};
	return (
		columns('order', 'create') === (admin ? 'all' : COLUMNS.create) &&
		columns('order', 'update') === (admin ? 'all' : COLUMNS.update) &&
		columns('ghost', 'update') === (admin ? 'all' : '')
	);
}

/** A fault, else an allow, else the lightest flow (one a team can decide before one none can), else the first refusal. */
export function theStrongestVerdictWins() {
	const joined = resolveVerdictJoin<Verdict, Verdict | 'not granted'>(verdicts.map(outcomeOf), {
		compareFlows: (a, b) => LIGHTEST_FIRST.indexOf(a) - LIGHTEST_FIRST.indexOf(b),
		isHeld: heldKnown ? (flow) => !flow.endsWith('no team') : undefined,
		ungranted: () => 'not granted'
	});
	const fault = verdicts.find((verdict) => verdict === 'fault' || verdict === 'other fault');
	if (fault !== undefined) return joined.kind === 'refuse' && joined.refusal === fault;
	if (verdicts.includes('allow')) return joined.kind === 'allow';
	const flow = (heldKnown ? HELD_FIRST : LIGHTEST_FIRST).find((one) => verdicts.includes(one));
	if (flow !== undefined) return joined.kind === 'approve' && joined.flow === flow;
	return joined.kind === 'refuse' && joined.refusal === (verdicts[0] ?? 'not granted');
}
