// Direct-import formal verification of production `graph.kernel.ts`: whole graphs beside their whole answers.
// The answers are read off the drawn graphs, not taken from the kernel: which states are lost, which trap a record, and
// which trigger loops exist, each loop once and by the nodes on the way to it.
import {
	findPolicyTrappedStates,
	findUnguardedTriggerCycles,
	findUnreachableStates,
	type PolicyMoveGrant,
	type StateGraph,
	type TriggerEdge
} from './graph.kernel.ts';

type Shape = 'chain' | 'islands' | 'loop_back' | 'single' | 'unnamed';

/** A state machine, its lost states, and who holds which moves with the states that leaves trapped. */
type StateCase = Readonly<{
	graph: StateGraph;
	unreachable: readonly string[];
	grants: readonly (readonly [readonly PolicyMoveGrant[], readonly string[]])[];
}>;

const STATES: Readonly<Record<Shape, StateCase>> = {
	chain: {
		graph: {
			initial: 'draft',
			transitions: { draft: ['open'], open: ['done', 'void'], done: [], void: [] }
		},
		unreachable: [],
		grants: [
			[[], []],
			[[{ moves: 'all' }], []],
			[[{ moves: [] }], ['draft', 'open']],
			[[{ moves: ['draft->open'] }], ['open']],
			[[{ moves: ['open->void'] }], ['draft']],
			[[{ moves: ['draft->open', 'open->done'] }], []],
			// two policies together let a record through, and one that grants nothing takes nothing away
			[[{ moves: ['draft->open'] }, { moves: [] }, { moves: ['open->done'] }], []],
			[[{ moves: [] }, { moves: 'all' }], []],
			// a move names where it starts: neither its target nor a text without an arrow lets a state out
			[[{ moves: ['open->draft'] }], ['draft']],
			[[{ moves: ['drafts', 'openx'] }], ['draft', 'open']]
		]
	},
	islands: {
		graph: {
			initial: 'a',
			transitions: { lost: ['a'], a: ['b'], b: [], x: ['y'], y: ['x'] }
		},
		// a state that leads in is not led to, and two that lead to each other are still lost
		unreachable: ['lost', 'x', 'y'],
		grants: [[[{ moves: ['a->b', 'x->y'] }], ['lost', 'y']]]
	},
	loop_back: {
		graph: { initial: 'b', transitions: { a: ['b'], b: ['c'], c: ['b', 'c', 'a'] } },
		unreachable: [],
		grants: [[[{ moves: ['c->a'] }], ['a', 'b']]]
	},
	single: {
		graph: { initial: 'only', transitions: { only: [] } },
		unreachable: [],
		grants: [[[{ moves: [] }], []]]
	},
	unnamed: {
		graph: { initial: '', transitions: { '': ['open'], open: [] } },
		unreachable: [],
		// a move that names no state to start from lets none out
		grants: [[[{ moves: ['->open'] }], ['']]]
	}
};

type Loop =
	| 'none'
	| 'line'
	| 'diamond'
	| 'self'
	| 'pair'
	| 'after_a_lead_in'
	| 'two_ways_in'
	| 'late_start'
	| 'two_loops'
	| 'guard_breaks_it'
	| 'guard_beside_it';

const on = (from: string, to: string, via = 't'): TriggerEdge => ({
	from,
	to,
	via,
	guarded: false
});
const guarded = (from: string, to: string): TriggerEdge => ({ from, to, via: 'g', guarded: true });

/** Trigger edges, and the nodes each loop is told by: the way walked, then the node it comes back to. */
const LOOPS: Readonly<Record<Loop, readonly [readonly TriggerEdge[], readonly string[]]>> = {
	none: [[], []],
	line: [[on('n1', 'n2'), on('n2', 'n3')], []],
	// two ways to one node are no loop
	diamond: [[on('n1', 'n2'), on('n1', 'n3'), on('n2', 'n4'), on('n3', 'n4'), on('n4', 'n5')], []],
	self: [[on('n1', 'n1')], ['n1 n1']],
	pair: [[on('n1', 'n2', 'forward'), on('n2', 'n1', 'back')], ['n1 n2 n1']],
	after_a_lead_in: [[on('n1', 'n2'), on('n2', 'n3'), on('n3', 'n2')], ['n1 n2 n3 n2']],
	// a loop two ways lead to is one loop
	two_ways_in: [
		[on('n1', 'n2'), on('n1', 'n3'), on('n2', 'n4'), on('n3', 'n4'), on('n4', 'n4')],
		['n1 n2 n4 n4']
	],
	// the loop is found from a node that nothing before it leads to
	late_start: [[on('n1', 'n2'), on('n3', 'n4'), on('n4', 'n3')], ['n3 n4 n3']],
	two_loops: [
		[on('n1', 'n2'), on('n2', 'n1'), on('n1', 'n3'), on('n3', 'n3'), on('n3', 'n1')],
		['n1 n2 n1', 'n1 n3 n3', 'n1 n3 n1']
	],
	guard_breaks_it: [[on('n1', 'n2'), guarded('n2', 'n1'), guarded('n1', 'n1')], []],
	// a guarded trigger does not excuse the unguarded one beside it
	guard_beside_it: [[guarded('n1', 'n2'), on('n1', 'n2'), on('n2', 'n1')], ['n1 n2 n1']]
};

let shape: Shape = 'single';
let loop: Loop = 'none';

const sameNames = (a: readonly string[], b: readonly string[]): boolean =>
	JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

export const drawStates = (next: Shape) => {
	shape = next;
};

export const drawTriggers = (next: Loop) => {
	loop = next;
};

/** Every lost state is named, and no state a record can come to. */
export const exactlyTheLostStatesAreNamed = () =>
	sameNames(findUnreachableStates(STATES[shape].graph), STATES[shape].unreachable);

/** Every state a record could enter and nobody could move it out of is named, and no other. */
export const exactlyTheTrapsAreNamed = () =>
	STATES[shape].grants.every(([grants, trapped]) =>
		sameNames(findPolicyTrappedStates(STATES[shape].graph, grants), trapped)
	);

/** Each loop is told once, by the nodes walked to it and the node it comes back to. */
export const eachLoopIsToldOnceByItsNodes = () => {
	const [edges, expected] = LOOPS[loop];
	const told = findUnguardedTriggerCycles(edges).map((text) =>
		(text.match(/n\d/g) ?? []).join(' ')
	);
	return sameNames(told, expected);
};

/** A loop's text names the automation that closes it. */
export const aLoopNamesTheAutomationThatClosesIt = () => {
	if (loop !== 'pair') return true;
	const [text = ''] = findUnguardedTriggerCycles(LOOPS[loop][0]);
	return text.indexOf('forward') > 0 && text.indexOf('back') > text.indexOf('forward');
};
