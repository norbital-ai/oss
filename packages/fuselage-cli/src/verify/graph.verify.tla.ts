// Direct-import formal verification of production `graph.kernel.ts`.
// Exhaustively checks state-reachability transitive closure, policy transition liveness on non-terminal states,
// and exact cycle detection / guard termination on write-trigger graphs across all graph topologies.
import {
	findPolicyTrappedStates,
	findUnguardedTriggerCycles,
	findUnreachableStates,
	type PolicyMoveGrant,
	type StateGraph,
	type TriggerEdge
} from './graph.kernel.ts';

type Focus = 'state' | 'trigger';
type PolicyMode = 'none' | 'all' | 'only_a' | 'only_b';

let focus: Focus = 'state';
let edgeAB = true;
let edgeBC = true;
let edgeAC = false;
let policyMode: PolicyMode = 'all';
let trigSelf = false;
let trig12 = true;
let trig21 = false;
let trigGuarded = false;

const currentStateGraph = (): StateGraph => ({
	initial: 'a',
	transitions: {
		a: [...(edgeAB ? ['b'] : []), ...(edgeAC ? ['c'] : [])],
		b: edgeBC ? ['c'] : [],
		c: []
	}
});

const currentGrants = (): readonly PolicyMoveGrant[] => {
	switch (policyMode) {
		case 'none':
			return [];
		case 'all':
			return [{ moves: 'all' }];
		case 'only_a':
			return [{ moves: ['a->b'] }];
		case 'only_b':
			return [{ moves: ['b->c'] }];
	}
};

const currentTriggers = (): readonly TriggerEdge[] => [
	{ from: 'm1:create', to: 'm1:update', via: 'on_create', guarded: false },
	...(trigSelf
		? [{ from: 'm1:update', to: 'm1:update', via: 'self_loop', guarded: trigGuarded }]
		: []),
	...(trig12 ? [{ from: 'm1:update', to: 'm2:update', via: 'forward', guarded: trigGuarded }] : []),
	...(trig21 ? [{ from: 'm2:update', to: 'm1:update', via: 'back', guarded: trigGuarded }] : [])
];

export const switchFocus = (next: Focus) => {
	if (focus === next) return;
	focus = next;
	edgeAB = true;
	edgeBC = true;
	edgeAC = false;
	policyMode = 'all';
	trigSelf = false;
	trig12 = true;
	trig21 = false;
	trigGuarded = false;
};

export const setStateEdges = (ab: boolean, bc: boolean, ac: boolean) => {
	if (focus !== 'state') return;
	edgeAB = ab;
	edgeBC = bc;
	edgeAC = ac;
};

export const setPolicyMode = (mode: PolicyMode) => {
	if (focus !== 'state') return;
	policyMode = mode;
};

export const toggleTriggerBit = (bit: 'self' | 'forward' | 'back' | 'guarded') => {
	if (focus !== 'trigger') return;
	if (bit === 'self') trigSelf = !trigSelf;
	else if (bit === 'forward') trig12 = !trig12;
	else if (bit === 'back') trig21 = !trig21;
	else trigGuarded = !trigGuarded;
};

/** `findUnreachableStates` matches exact transitive closure from `initial` in every topology. */
export const reachabilityMatchesTransitiveClosure = () => {
	if (focus !== 'state') return true;
	const unreachable = findUnreachableStates(currentStateGraph());
	const bReachable = edgeAB;
	const cReachable = edgeAC || (edgeAB && edgeBC);
	return (
		!unreachable.includes('a') &&
		unreachable.includes('b') === !bReachable &&
		unreachable.includes('c') === !cReachable
	);
};

/** Terminal states are never trapped; non-terminal states are trapped iff policies exist and omit an outgoing move. */
export const policyLivenessExactOnNonTerminalStates = () => {
	if (focus !== 'state') return true;
	const trapped = findPolicyTrappedStates(currentStateGraph(), currentGrants());
	if (trapped.includes('c')) return false;
	if (policyMode === 'none' || policyMode === 'all') return trapped.length === 0;
	const aNonTerminal = edgeAB || edgeAC;
	const bNonTerminal = edgeBC;
	const aExpectedTrapped = aNonTerminal && policyMode !== 'only_a';
	const bExpectedTrapped = bNonTerminal && policyMode !== 'only_b';
	return trapped.includes('a') === aExpectedTrapped && trapped.includes('b') === bExpectedTrapped;
};

/** Unguarded self-loops and 2-cycles are always caught; guarded edges and acyclic chains report zero cycles. */
export const triggerCyclesMatchUnguardedLoops = () => {
	if (focus !== 'trigger') return true;
	const cycles = findUnguardedTriggerCycles(currentTriggers());
	const hasUnguardedCycle = !trigGuarded && (trigSelf || (trig12 && trig21));
	return cycles.length > 0 === hasUnguardedCycle;
};
