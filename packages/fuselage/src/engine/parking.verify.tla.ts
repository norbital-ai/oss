// Direct-import formal verification of production `parking.kernel.ts`: one gate, as `makeParking` keeps it.
// Three pieces of work come and go in any order, one of which sees the gate open, does something else first and comes to
// it later, when it may have been asked to shut; the close is asked once or again, and whoever asked waits for the gate to
// shut.
// Proves:
// 1. Work passes an open gate, and none passes once it was asked to shut, whatever it saw before.
// 2. The close is answered exactly when nobody is inside: at once over an empty gate, else as the last one leaves. Once
//    answered it stays so.
// 3. The gate never opens again.
import { enter, leave, OPEN, park, type Gate } from './parking.kernel.ts';

type Name = 'a' | 'b' | 'late';
const NAMES: readonly Name[] = ['a', 'b', 'late'];

let gate: Gate = OPEN;
/** Who is inside, by what each did. */
let inside: Readonly<Record<Name, boolean>> = { a: false, b: false, late: false };
/** The late one saw the gate open, and has not passed it yet. */
let sawItOpen = false;
let asked = false;
/** The close was answered: nobody was inside at some moment since it was asked. */
let answered = false;
let passedLate = false;

const holds = (of: Gate, name: Name): boolean => of.tag !== 'shut' && of.inside.has(name);
const nobody = (): boolean => NAMES.every((name) => !inside[name]);
const settle = () => {
	if (asked && nobody()) answered = true;
};

/** Whoever is not inside an open gate behind it was turned away, and does not start. */
const pass = (name: Name) => {
	gate = enter(gate, name);
	if (!holds(gate, name)) return;
	inside = { ...inside, [name]: true };
	if (asked) passedLate = true;
};
export function come(name: 'a' | 'b') {
	if (!inside[name]) pass(name);
}
export function seesItOpen() {
	if (gate.tag === 'open' && !inside.late) sawItOpen = true;
}
export function comesToItLate() {
	if (!sawItOpen) return;
	sawItOpen = false;
	pass('late');
}
/** Leaving is told of work that is not inside too: a turn leaves before each step. */
export function go(name: Name) {
	gate = leave(gate, name);
	inside = { ...inside, [name]: false };
	settle();
}
export function close() {
	gate = park(gate);
	asked = true;
	settle();
}

export function aGateIsOpenUntilItIsAskedToShut() {
	return (gate.tag === 'open') === !asked;
}
export function nobodyPassesOnceItWasAskedToShut() {
	return !passedLate;
}
export function everyonePassesAnOpenGate() {
	return (
		asked ||
		NAMES.every((name) => enter(gate, name).tag === 'open' && holds(enter(gate, name), name))
	);
}
export function theCloseIsAnsweredOnceNobodyIsInside() {
	return (gate.tag === 'shut') === answered;
}
/** Who the gate counts is who is there. */
export function theGateKnowsWhoIsInside() {
	return NAMES.every((name) => holds(gate, name) === inside[name]);
}
/** Work that comes to a shut gate changes nothing of it. */
export function aShutGateStaysShut() {
	return (
		gate.tag !== 'shut' ||
		[enter(gate, 'a'), leave(gate, 'a'), park(gate)].every(({ tag }) => tag === 'shut')
	);
}
