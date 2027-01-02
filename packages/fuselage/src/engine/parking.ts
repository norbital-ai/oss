import { Deferred, Effect } from 'effect';
import { enter, type Gate, leave, OPEN, park } from './parking.kernel.ts';

/** Work that stops at a boundary for a planned close: `park` holds new work out and answers once none is inside. */
export const makeParking = () => {
	const shut = Deferred.makeUnsafe<void>();
	let gate: Gate = OPEN;
	const move = (next: Gate) => {
		gate = next;
		if (gate.tag === 'shut') Deferred.doneUnsafe(shut, Effect.void);
	};
	return {
		get parked() {
			return gate.tag !== 'open';
		},
		/** Whether `id` is inside: nothing is once the gate was asked to shut. */
		enter: (id: string) => {
			move(enter(gate, id));
			return gate.tag === 'open';
		},
		leave: (id: string) => move(leave(gate, id)),
		park: Effect.suspend(() => {
			move(park(gate));
			return Deferred.await(shut);
		})
	};
};
